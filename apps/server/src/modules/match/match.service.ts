import { StructuredLogger, setVerifiedMatchId } from '../../common/structured-logger';
import { Injectable } from '@nestjs/common';
import type { Match, Prisma } from '@prisma/client';
import {
  evaluateGameEnd,
  generateLegalMoves,
  getPiece,
  isInCheck,
  parseFen,
  setPiece,
  stateHash,
  toFen,
  type Position,
} from '@xiangqi/rules';
import {
  ErrorCode,
  isOnBoard,
  type ClockState,
  type GameEndedPayload,
  type MoveAcceptedPayload,
  type MatchSnapshot,
  type TimeControl,
  type Piece,
  type Square,
  type SubmitMoveRequest,
} from '@xiangqi/shared';
import { DomainException } from '../../common/domain.exception';
import { MatchRepository, type MoveDecision, type RunningMatch } from './match.repository';
import { ClockService } from '../clock/clock.service';
import { EventEmitter } from 'node:events';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function invalid(field: string): never {
  throw new DomainException(ErrorCode.VALIDATION_FAILED, `Invalid ${field}`, undefined, { field });
}

function square(value: unknown, field: string): Square {
  if (typeof value !== 'object' || value === null || !isOnBoard(value as Square)) invalid(field);
  const { file, rank } = value as Square;
  return { file, rank };
}

@Injectable()
export class MatchService {
  readonly timeoutEvents = new EventEmitter();
  private readonly logger = new StructuredLogger(MatchService.name);

  constructor(
    private readonly repository: MatchRepository,
    private readonly clock: ClockService,
  ) {}

  /** Lock-free pre-filter; checkTimeout re-checks each candidate under the row lock. */
  async expiredMatchIds(): Promise<string[]> {
    const now = this.clock.now();
    const running = await this.repository.runningMatches();
    return running.filter((match) => this.isExpired(match, now)).map(({ matchId }) => matchId);
  }

  /** One corrupt clock row must not stall timeouts for every other match. */
  private isExpired(match: RunningMatch, now: Date): boolean {
    try {
      return this.clock.expired(match, now);
    } catch {
      this.logger.warn('CLOCK_ROW_INVALID', {
        matchId: match.matchId,
        reasonCode: 'CLOCK_ROW_INVALID',
      });
      return false;
    }
  }

  private publishTimeout(match: Match): void {
    const payload: GameEndedPayload = {
      matchId: match.matchId,
      version: match.version,
      winner: match.winner,
      endReason: 'TIMEOUT',
      clocks: this.clock.remaining(match, match.endedAt!),
      endedAt: match.endedAt!.toISOString(),
    };
    this.timeoutEvents.emit('timeout', payload);
  }

  async checkTimeout(matchId: string): Promise<void> {
    const ended = await this.repository.withLockedMatch(matchId, (tx, match) =>
      this.repository.timeoutLocked(tx, match, this.clock.now()),
    );
    if (ended) this.publishTimeout(ended);
  }

  async getSnapshot(guestId: string, matchId: unknown): Promise<MatchSnapshot> {
    if (!guestId) throw new DomainException(ErrorCode.ACCESS_DENIED);
    if (typeof matchId !== 'string' || !UUID.test(matchId)) {
      throw new DomainException(ErrorCode.NOT_FOUND);
    }
    let ended: Match | null = null;
    const snapshot = await this.repository.withLockedMatch(matchId, async (tx, match) => {
      if (match.redGuestId !== guestId && match.blackGuestId !== guestId) {
        throw new DomainException(ErrorCode.ACCESS_DENIED);
      }
      setVerifiedMatchId(match.matchId);
      const now = this.clock.now();
      ended = await this.repository.timeoutLocked(tx, match, now);
      return this.buildSnapshot(tx, ended ?? match, now);
    });
    if (ended) this.publishTimeout(ended);
    return snapshot;
  }

  private async buildSnapshot(
    tx: Prisma.TransactionClient,
    match: Match,
    now: Date,
  ): Promise<MatchSnapshot> {
    const players = await tx.guestSession.findMany({
      where: {
        guestId: {
          in: [match.redGuestId, match.blackGuestId].filter((id): id is string => id !== null),
        },
      },
      select: { guestId: true, nickname: true },
    });
    const player = (id: string | null) => {
      const found = players.find((entry) => entry.guestId === id);
      if (!found) throw new Error('Match is missing a player');
      return found;
    };
    const last = await tx.move.findFirst({
      where: { matchId: match.matchId },
      orderBy: { ply: 'desc' },
    });
    const position = match.snapshot as unknown as Position;
    const clocks = this.clock.remaining(match, now);
    return {
      matchId: match.matchId,
      mode: match.mode,
      version: match.version,
      status: match.status,
      timeControl: match.timeControl as unknown as TimeControl,
      players: { RED: player(match.redGuestId), BLACK: player(match.blackGuestId) },
      turn: match.turn,
      fen: toFen(position),
      stateHash: stateHash(position),
      checkState: last?.checkState ?? (isInCheck(position.board, position.turn) ? 'CHECK' : 'NONE'),
      lastMove: last
        ? { from: last.fromSquare as unknown as Square, to: last.toSquare as unknown as Square }
        : null,
      ply: last?.ply ?? 0,
      clocks: { redMs: clocks.redMs, blackMs: clocks.blackMs },
      serverTime: now.toISOString(),
      result:
        match.status === 'FINISHED' && match.endReason
          ? { winner: match.winner, endReason: match.endReason }
          : null,
    };
  }

  /** The gateway supplies the authenticated guest, never an identity from the request body. */
  async submitMove(guestId: string, request: SubmitMoveRequest | undefined) {
    if (!guestId) throw new DomainException(ErrorCode.ACCESS_DENIED);
    if (typeof request?.matchId !== 'string' || !UUID.test(request.matchId)) {
      throw new DomainException(ErrorCode.NOT_FOUND);
    }
    if (typeof request.moveId !== 'string' || !UUID_V4.test(request.moveId)) invalid('moveId');
    if (!Number.isSafeInteger(request.version) || request.version < 0) invalid('version');
    const from = square(request.from, 'from');
    const to = square(request.to, 'to');
    let snapshot: MatchSnapshot | undefined;
    const result = await this.repository.commitMove(
      request.matchId,
      request.version,
      { moveId: request.moveId, guestId, actorType: 'HUMAN', from, to },
      (match, now) => this.decide(match, guestId, from, to, now),
      (match) => {
        if (match.redGuestId !== guestId && match.blackGuestId !== guestId) {
          throw new DomainException(ErrorCode.ACCESS_DENIED);
        }
        setVerifiedMatchId(match.matchId);
      },
      async (tx, match, now) => {
        snapshot = await this.buildSnapshot(tx, match, now);
      },
      true,
    );
    if (result.status === 'rejected') {
      if (result.timedOut) this.publishTimeout(result.match);
      throw new DomainException(result.code, undefined, undefined, {
        moveId: request.moveId,
        snapshot: snapshot!,
      });
    }

    // Rebuild retries entirely from the persisted move, even if the match has advanced.
    const { move } = result;
    const turn = parseFen(move.fen).turn;
    const clocks = move.clockAfter as unknown as ClockState;
    const payload: MoveAcceptedPayload = {
      matchId: move.matchId,
      moveId: move.moveId,
      ply: move.ply,
      version: move.version,
      actorType: move.actorType,
      side: turn === 'RED' ? 'BLACK' : 'RED',
      from: move.fromSquare as unknown as Square,
      to: move.toSquare as unknown as Square,
      capture: move.capture as unknown as Piece | null,
      turn,
      checkState: move.checkState,
      fen: move.fen,
      stateHash: move.stateHash,
      clocks: { redMs: clocks.redMs, blackMs: clocks.blackMs },
      committedAt: move.createdAt.toISOString(),
    };
    // A retry never ends the match again: GameEnded is sent once, with the first commit.
    const ended = result.replayed ? null : this.gameEnded(result.match);
    return { payload, replayed: result.replayed, ended };
  }

  /** The GameEnded payload when `match` is finished, built from the committed row. */
  private gameEnded(match: Match): GameEndedPayload | null {
    if (match.status !== 'FINISHED' || !match.endReason || !match.endedAt) return null;
    const clocks = match.clocks as unknown as ClockState;
    return {
      matchId: match.matchId,
      version: match.version,
      winner: match.winner,
      endReason: match.endReason,
      clocks: { redMs: clocks.redMs, blackMs: clocks.blackMs },
      endedAt: match.endedAt.toISOString(),
    };
  }

  private decide(match: Match, guestId: string, from: Square, to: Square, now: Date): MoveDecision {
    const side = match.redGuestId === guestId ? 'RED' : 'BLACK';
    if (match.turn !== side) return { kind: 'reject', code: ErrorCode.NOT_YOUR_TURN };
    const position = match.snapshot as unknown as Position;
    if (position.turn !== match.turn) throw new Error('Stored position turn does not match match');
    const piece = getPiece(position.board, from);
    if (
      piece?.side !== side ||
      !generateLegalMoves(position.board, from).some(
        (target) => target.file === to.file && target.rank === to.rank,
      )
    ) {
      return { kind: 'reject', code: ErrorCode.MOVE_ILLEGAL };
    }
    const next: Position = {
      board: setPiece(setPiece(position.board, from, null), to, piece),
      turn: side === 'RED' ? 'BLACK' : 'RED',
    };
    // Checkmate and stalemate both lose for the side that cannot move (BR-12, BR-13).
    const { checkState, end } = evaluateGameEnd(next);
    return {
      kind: 'accept',
      capture: getPiece(position.board, to),
      snapshot: {
        board: next.board.map((cell) => (cell ? { ...cell } : null)),
        turn: next.turn,
      },
      fen: toFen(next),
      stateHash: stateHash(next),
      checkState,
      turn: next.turn,
      clocks: { ...this.clock.afterMove(match, now) },
      ...(end ? { end } : {}),
    };
  }
}
