import { Inject, Injectable } from '@nestjs/common';
import type {
  ActorType,
  CheckState,
  EndReason,
  Match,
  Move,
  Prisma,
  PrismaClient,
  Side,
} from '@prisma/client';
import {
  END_REASONS,
  ErrorCode,
  type DrawOfferPayload,
  type MoveRejectionCode,
  type RatingUpdatedPayload,
  type Piece,
  type Square,
} from '@xiangqi/shared';
import { DomainException } from '../../common/domain.exception';
import { PrismaService } from '../../database/prisma.service';
import { ClockService, type ClockedMatch } from '../clock/clock.service';
import { settleRankedMatch } from './rating-settlement';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** A SubmitMove as the gateway received it. The caller supplies seat authorization. */
export interface MoveSubmission {
  moveId: string;
  actorType: ActorType;
  /** Null for AI moves. */
  guestId: string | null;
  accountId?: string;
  from: Square;
  to: Square;
}

/** How a match ended (FR-19). `winner` is null on a draw. */
export interface MatchEnd {
  winner: Side | null;
  endReason: EndReason;
}

export type SettledMatch = Match & { ratingUpdate?: RatingUpdatedPayload };

/** The reducer accepted the move: the position and clocks after it. */
export interface AcceptedMove {
  kind: 'accept';
  capture: Piece | null;
  /** Board after the move. */
  snapshot: Prisma.InputJsonValue;
  fen: string;
  stateHash: string;
  /** Check state of the side to move next. */
  checkState: CheckState;
  clocks: Prisma.InputJsonValue;
  turn: Side;
  /** Set when this move ends the match (checkmate, stalemate). */
  end?: MatchEnd;
}

/**
 * The reducer refused the move. With `end` the match is finished and stored before the
 * refusal, e.g. a move that arrives after the clock deadline: GAME_FINISHED + TIMEOUT (FR-18).
 */
export interface RejectedMove {
  kind: 'reject';
  code: MoveRejectionCode;
  end?: MatchEnd & { clocks: Prisma.InputJsonValue };
}

export type MoveDecision = AcceptedMove | RejectedMove;

export type RunningMatch = ClockedMatch & Pick<Match, 'matchId'>;

/**
 * `match` is the row after the transaction, so the caller can build the Ack or the
 * MoveRejected snapshot from it (docs/api-contract.md section 6).
 */
export type CommitResult =
  | {
      status: 'accepted';
      move: Move;
      match: Match;
      replayed: boolean;
      expiredOffer?: DrawOfferPayload;
    }
  | {
      status: 'rejected';
      code: MoveRejectionCode;
      match: Match;
      timedOut?: boolean;
      finalized?: boolean;
    };

const sameSquare = (stored: Prisma.JsonValue, square: Square) => {
  const s = stored as Partial<Square> | null;
  return s?.file === square.file && s?.rank === square.rank;
};

export function openDrawOffer(match: Match): DrawOfferPayload | undefined {
  if (match.status !== 'IN_PROGRESS' || !match.drawOfferId || !match.drawOfferedBy) return;
  return {
    matchId: match.matchId,
    offerId: match.drawOfferId,
    offeredBy: match.drawOfferedBy,
    version: match.version,
    status: 'OPEN',
  };
}

export const clearDrawOffer = { drawOfferId: null, drawOfferedBy: null } as const;

@Injectable()
export class MatchRepository {
  constructor(
    @Inject(PrismaService) private readonly db: PrismaClient,
    private readonly clock: ClockService,
  ) {}

  createAIMatch<T>(
    data: Prisma.MatchUncheckedCreateInput,
    buildResult: (tx: Prisma.TransactionClient, match: Match) => Promise<T>,
  ): Promise<T> {
    return this.db.$transaction(async (tx) => {
      const match = await tx.match.create({ data });
      return buildResult(tx, match);
    });
  }

  runningMatches(): Promise<RunningMatch[]> {
    return this.db.match.findMany({
      where: { status: 'IN_PROGRESS' },
      select: { matchId: true, status: true, turn: true, clocks: true },
    });
  }

  async disconnectedMatchIds(cutoff: Date): Promise<string[]> {
    const matches = await this.db.match.findMany({
      where: {
        status: 'IN_PROGRESS',
        room: {
          seats: { some: { connectionState: 'RECONNECTING', disconnectedAt: { lte: cutoff } } },
        },
      },
      select: { matchId: true },
    });
    return matches.map(({ matchId }) => matchId);
  }

  /** Caller holds the row lock. Re-reading under that lock makes stale sweeps harmless. */
  async timeoutLocked(
    tx: Prisma.TransactionClient,
    match: Match,
    now: Date,
  ): Promise<SettledMatch | null> {
    if (!this.clock.expired(match, now)) return null;
    return this.finalizeLocked(
      tx,
      match,
      { winner: match.turn === 'RED' ? 'BLACK' : 'RED', endReason: 'TIMEOUT' },
      now,
    );
  }

  /** Internal callers must validate the trigger and authorize its actor before finalizing. */
  async finalizeMatch(matchId: string, end: MatchEnd) {
    return this.withLockedMatch(matchId, async (tx, match) => {
      const now = this.clock.now();
      // An elapsed deadline takes precedence even before the next scheduler sweep.
      const ended =
        (await this.timeoutLocked(tx, match, now)) ??
        (await this.finalizeLocked(tx, match, end, now));
      return { match: ended ?? match, finalized: ended !== null };
    });
  }

  /** Caller holds the row lock; null means another end already won, with no write. */
  async finalizeLocked(
    tx: Prisma.TransactionClient,
    match: Match,
    end: MatchEnd,
    now: Date,
    moveState?: Pick<AcceptedMove, 'snapshot' | 'clocks' | 'turn'>,
    clocks?: Prisma.InputJsonValue,
  ): Promise<SettledMatch | null> {
    if (match.status !== 'IN_PROGRESS') return null;
    if (
      !(END_REASONS as readonly string[]).includes(end.endReason) ||
      (end.endReason === 'DRAW_AGREEMENT'
        ? end.winner !== null
        : end.winner !== 'RED' && end.winner !== 'BLACK')
    ) {
      throw new DomainException(ErrorCode.VALIDATION_FAILED, 'Invalid match result');
    }
    const updated = await tx.match.update({
      where: { matchId: match.matchId },
      data: {
        ...(moveState ? { snapshot: moveState.snapshot, turn: moveState.turn } : {}),
        status: 'FINISHED',
        winner: end.winner,
        endReason: end.endReason,
        ...(match.drawOfferId ? clearDrawOffer : {}),
        endedAt: now,
        clocks: moveState?.clocks ??
          clocks ?? {
            ...this.clock.remaining(match, now),
            turnStartedAt: now.toISOString(),
          },
        version: moveState ? match.version + 1 : { increment: 1 },
      },
    });
    const ratingUpdate = await settleRankedMatch(tx, updated, end.winner, now);
    return ratingUpdate ? { ...updated, ratingUpdate } : updated;
  }

  /** Runs `work` in a transaction holding the match row lock, so commits are serialized. */
  async withLockedMatch<T>(
    matchId: string,
    work: (tx: Prisma.TransactionClient, match: Match) => Promise<T>,
    lockRoom = false,
  ): Promise<T> {
    if (!UUID.test(matchId)) throw new DomainException(ErrorCode.NOT_FOUND);
    return this.db.$transaction(async (tx) => {
      // Serializes resume with disconnect, which holds only the room lock.
      if (lockRoom)
        await tx.$queryRaw`
        SELECT room_id FROM room
        WHERE room_id = (SELECT room_id FROM match WHERE match_id = ${matchId}::uuid)
        FOR UPDATE
      `;
      const locked = await tx.$queryRaw<Array<{ match_id: string }>>`
        SELECT match_id FROM "match" WHERE match_id = ${matchId}::uuid FOR UPDATE
      `;
      if (!locked.length) throw new DomainException(ErrorCode.NOT_FOUND);
      const match = await tx.match.findUniqueOrThrow({ where: { matchId } });
      return work(tx, match);
    });
  }

  /**
   * Commits one move against `expectedVersion` (SRS 3.3). `decide` is the rules reducer: it
   * runs on the locked match, after the version check, and never sees a finished match.
   *
   * Refusals are returned, not thrown, so a match that `decide` finishes is stored with them.
   * A retry with a committed moveId returns that move even after the match moved on or ended.
   * `authorize` runs under the lock before any replay or rejection can disclose match state.
   */
  async commitMove(
    matchId: string,
    expectedVersion: number,
    submission: MoveSubmission,
    decide: (match: Match, now: Date) => MoveDecision,
    authorize?: (match: Match) => void,
    onRejected?: (tx: Prisma.TransactionClient, match: Match, now: Date) => Promise<void>,
    checkTimeout = false,
  ): Promise<CommitResult> {
    return this.withLockedMatch(matchId, async (tx, match) => {
      // Authorization also applies to retries and rejections, before exposing stored state.
      authorize?.(match);
      const guestId = match.mode === 'PVP_RANKED' ? null : submission.guestId;
      const accountId = match.mode === 'PVP_RANKED' ? submission.accountId : null;
      const existing = await tx.move.findUnique({
        where: { matchId_moveId: { matchId, moveId: submission.moveId } },
      });
      if (existing) {
        const same =
          existing.guestId === guestId &&
          (existing.accountId ?? null) === (accountId ?? null) &&
          sameSquare(existing.fromSquare, submission.from) &&
          sameSquare(existing.toSquare, submission.to);
        // A reused moveId for another move is a client bug, not a retry.
        if (!same) {
          throw new DomainException(
            ErrorCode.VALIDATION_FAILED,
            'moveId was already used for another move',
            undefined,
            { field: 'moveId' },
          );
        }
        return { status: 'accepted', move: existing, match, replayed: true };
      }

      const now = this.clock.now();
      // Materialize rejection details while the decision's row lock is still held.
      const reject = async (
        code: MoveRejectionCode,
        rejectedMatch: Match,
      ): Promise<CommitResult> => {
        await onRejected?.(tx, rejectedMatch, now);
        return { status: 'rejected', code, match: rejectedMatch };
      };

      if (match.status !== 'IN_PROGRESS') {
        return reject(ErrorCode.GAME_FINISHED, match);
      }
      if (checkTimeout) {
        const ended = await this.timeoutLocked(tx, match, now);
        if (ended) return { ...(await reject(ErrorCode.GAME_FINISHED, ended)), timedOut: true };
      }
      if (match.version !== expectedVersion) {
        return reject(ErrorCode.STALE_STATE, match);
      }

      const decision = decide(match, now);

      if (decision.kind === 'reject') {
        if (!decision.end) return reject(decision.code, match);
        const ended = await this.finalizeLocked(
          tx,
          match,
          decision.end,
          now,
          undefined,
          decision.end.clocks,
        );
        return { ...(await reject(decision.code, ended!)), finalized: true };
      }

      const version = match.version + 1;
      const last = await tx.move.findFirst({
        where: { matchId },
        orderBy: { ply: 'desc' },
        select: { ply: true },
      });
      const move = await tx.move.create({
        data: {
          matchId,
          ply: (last?.ply ?? 0) + 1,
          moveId: submission.moveId,
          actorType: submission.actorType,
          guestId,
          accountId,
          fromSquare: { file: submission.from.file, rank: submission.from.rank },
          toSquare: { file: submission.to.file, rank: submission.to.rank },
          capture: decision.capture ? { ...decision.capture } : undefined,
          clockAfter: decision.clocks,
          stateHash: decision.stateHash,
          version,
          fen: decision.fen,
          checkState: decision.checkState,
          createdAt: now,
        },
      });
      const offer = openDrawOffer(match);
      const updated = decision.end
        ? (await this.finalizeLocked(tx, match, decision.end, now, decision))!
        : await tx.match.update({
            where: { matchId },
            data: {
              snapshot: decision.snapshot,
              clocks: decision.clocks,
              turn: decision.turn,
              ...(offer ? clearDrawOffer : {}),
              version,
            },
          });
      return {
        status: 'accepted',
        move,
        match: updated,
        replayed: false,
        ...(offer ? { expiredOffer: { ...offer, status: 'EXPIRED', version } } : {}),
      };
    });
  }
}
