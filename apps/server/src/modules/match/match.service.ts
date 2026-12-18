import { StructuredLogger, setVerifiedMatchId } from '../../common/structured-logger';
import { Injectable } from '@nestjs/common';
import type { Match, Move, Prisma } from '@prisma/client';
import {
  createInitialPosition,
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
  AI_DIFFICULTIES,
  ErrorCode,
  isTimeControlPreset,
  RECONNECT_GRACE_MS,
  SIDE_PREFERENCES,
  TIME_CONTROL_PRESETS,
  type CreateAIMatchRequest,
  type JoinMatchRequest,
  type JoinMatchResult,
  type ConnectionStatePayload,
  isOnBoard,
  type ClockState,
  type GameEndedPayload,
  type RatingUpdatedPayload,
  type MoveAcceptedPayload,
  type MatchSnapshot,
  type TimeControl,
  type Piece,
  type Square,
  type ResignRequest,
  type DrawOfferPayload,
  type DrawOfferRequest,
  type DrawResponseRequest,
  type Side,
  type SubmitMoveRequest,
  ServerEvent,
  type ServerEventPayloads,
} from '@xiangqi/shared';
import { DomainException } from '../../common/domain.exception';
import {
  MatchRepository,
  type MoveDecision,
  type RunningMatch,
  type MatchEnd,
  type SettledMatch,
  clearDrawOffer,
  openDrawOffer,
} from './match.repository';
import { ClockService } from '../clock/clock.service';
import { AiWorkerService } from '../ai/ai-worker.service';
import { EventEmitter } from 'node:events';
import { randomInt, randomUUID } from 'node:crypto';
import { ratingPayload } from './rating-settlement';

export type MatchEndPublication = GameEndedPayload & { ratingUpdate?: RatingUpdatedPayload };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AI_NAME = { EASY: 'Máy (Dễ)', MEDIUM: 'Máy (Vừa)', HARD: 'Máy (Khó)' } as const;

function invalid(field: string): never {
  throw new DomainException(ErrorCode.VALIDATION_FAILED, `Invalid ${field}`, undefined, { field });
}

function square(value: unknown, field: string): Square {
  if (typeof value !== 'object' || value === null || !isOnBoard(value as Square)) invalid(field);
  const { file, rank } = value as Square;
  return { file, rank };
}

// A socket can carry both cookies. Only the locked match determines which identity applies.
type MatchActor = string | { accountId: string; guestId: string | null };
function guestOf(actor: MatchActor) {
  return typeof actor === 'string' ? actor : actor.guestId;
}
function playerSide(match: Match, actor: MatchActor): Side | null {
  if (match.mode === 'PVP_RANKED') {
    if (typeof actor === 'string') return null;
    return match.redAccountId === actor.accountId
      ? 'RED'
      : match.blackAccountId === actor.accountId
        ? 'BLACK'
        : null;
  }
  const id = guestOf(actor);
  if (!id) return null;
  return match.redGuestId === id ? 'RED' : match.blackGuestId === id ? 'BLACK' : null;
}

@Injectable()
export class MatchService {
  readonly endEvents = new EventEmitter();
  private readonly logger = new StructuredLogger(MatchService.name);
  private readonly aiTurns = new Map<string, Promise<void>>();
  private aiClosed = false;

  async onModuleDestroy(): Promise<void> {
    this.aiClosed = true;
    await this.ai?.onModuleDestroy();
    await Promise.allSettled(this.aiTurns.values());
  }

  /** Called outside the publication queue; only short read/commit phases enter it. */
  startAITurn(
    matchId: string,
    version: number,
    ordered: <T>(work: () => Promise<T>) => Promise<T>,
    publish: <K extends keyof ServerEventPayloads>(
      event: K,
      payload: ServerEventPayloads[K],
    ) => void,
  ): Promise<void> {
    const key = matchId.toLowerCase();
    if (this.aiClosed) return Promise.resolve();
    const active = this.aiTurns.get(key);
    if (active) return active;
    const operation = this.runAITurn(matchId, version, ordered, publish)
      .catch(() =>
        this.logger.warn('AI_ORCHESTRATION_FAILED', { matchId, reasonCode: 'AI_UNAVAILABLE' }),
      )
      .finally(() => {
        if (this.aiTurns.get(key) === operation) this.aiTurns.delete(key);
      });
    this.aiTurns.set(key, operation);
    return operation;
  }

  private async runAITurn(
    matchId: string,
    version: number,
    ordered: <T>(work: () => Promise<T>) => Promise<T>,
    publish: <K extends keyof ServerEventPayloads>(
      event: K,
      payload: ServerEventPayloads[K],
    ) => void,
  ): Promise<void> {
    // Delivery is independent of search/commit: never retry persistence after an emit error.
    const emit: typeof publish = (event, payload) => {
      try {
        publish(event, payload);
      } catch {
        this.logger.warn('DELIVERY_FAILED', { matchId, reasonCode: 'DELIVERY_FAILED' });
      }
    };
    const current = () =>
      this.repository.withLockedMatch(matchId, async (tx, match) => {
        if (
          this.aiClosed ||
          match.mode !== 'PVE' ||
          match.status !== 'IN_PROGRESS' ||
          match.version !== version ||
          !match.aiSide ||
          !match.aiDifficulty ||
          match.turn !== match.aiSide
        )
          return null;
        const ended = await this.repository.timeoutLocked(tx, match, this.clock.now());
        return { match, ended };
      });
    const read = async () => {
      const result = await current();
      if (result?.ended) {
        this.publishEnded(result.ended);
        return null;
      }
      return result?.match ?? null;
    };
    for (const attempt of [1, 2] as const) {
      const match = await ordered(async () => {
        const match = await read();
        if (match)
          emit(ServerEvent.AIThinking, {
            matchId,
            version,
            side: match.aiSide!,
            attempt,
            startedAt: this.clock.now().toISOString(),
          });
        return match;
      });
      if (!match) return;
      let move;
      try {
        // No DB transaction or gateway publication queue is held across this await.
        move = (
          await this.ai?.chooseMove(match.snapshot as unknown as Position, match.aiDifficulty!)
        )?.move;
        if (!move) throw new Error('AI_INVALID_RESULT');
        square(move.from, 'from');
        square(move.to, 'to');
        // A malformed/illegal search result is recoverable; re-check again under commit lock.
        if (this.decide(match, null, move.from, move.to, this.clock.now()).kind !== 'accept')
          throw new Error('AI_ILLEGAL_RESULT');
      } catch {
        if (attempt === 1) continue;
        await ordered(async () => {
          const latest = await read();
          if (latest)
            emit(ServerEvent.AIError, {
              matchId,
              version,
              side: latest.aiSide!,
              retryable: true,
              reasonCode: ErrorCode.AI_UNAVAILABLE,
            });
        });
        return;
      }
      await ordered(async () => {
        if (this.aiClosed) return;
        // Do not retry this call: a transport failure may hide a successful transaction.
        const result = await this.repository.commitMove(
          matchId,
          version,
          { moveId: randomUUID(), actorType: 'AI', guestId: null, from: move.from, to: move.to },
          (latest, now) =>
            latest.mode === 'PVE' && latest.aiSide === match.aiSide && latest.turn === match.aiSide
              ? this.decide(latest, null, move.from, move.to, now)
              : { kind: 'reject', code: ErrorCode.NOT_YOUR_TURN },
          undefined,
          undefined,
          true,
        );
        if (result.status === 'rejected') {
          if (result.timedOut || result.finalized) this.publishEnded(result.match);
          return;
        }
        if (result.replayed) return;
        emit(ServerEvent.MoveAccepted, this.movePayload(result.move));
        const ended = this.gameEnded(result.match);
        if (ended) emit(ServerEvent.GameEnded, ended);
      }).catch(async () => {
        this.logger.warn('AI_COMMIT_UNCERTAIN', { matchId, diagnostic: 'database' });
        // Read only: never re-submit an ambiguously committed transaction.
        await ordered(async () => {
          const latest = await read();
          if (latest)
            emit(ServerEvent.AIError, {
              matchId,
              version,
              side: latest.aiSide!,
              retryable: true,
              reasonCode: ErrorCode.AI_UNAVAILABLE,
            });
        });
      });
      return;
    }
  }

  constructor(
    private readonly repository: MatchRepository,
    private readonly clock: ClockService,
    private readonly ai?: AiWorkerService,
  ) {}

  async createAIMatch(
    guestId: string,
    request: CreateAIMatchRequest | undefined,
  ): Promise<MatchSnapshot> {
    if (!guestId) throw new DomainException(ErrorCode.ACCESS_DENIED);
    const invalidOption = (field: string, allowed: readonly unknown[]): never => {
      throw new DomainException(ErrorCode.VALIDATION_FAILED, undefined, undefined, {
        field,
        allowed,
      });
    };
    const requestedControl = request?.timeControl;
    if (!isTimeControlPreset(requestedControl))
      return invalidOption('timeControl', TIME_CONTROL_PRESETS);
    const timeControl = {
      initialMinutes: requestedControl.initialMinutes,
      incrementSeconds: requestedControl.incrementSeconds,
    };
    const preferredSide = SIDE_PREFERENCES.find((value) => value === request?.preferredSide);
    if (!preferredSide) return invalidOption('preferredSide', SIDE_PREFERENCES);
    const difficulty = AI_DIFFICULTIES.find((value) => value === request?.difficulty);
    if (!difficulty) return invalidOption('difficulty', AI_DIFFICULTIES);

    const human =
      preferredSide === 'RANDOM' ? (randomInt(2) === 0 ? 'RED' : 'BLACK') : preferredSide;
    const aiSide = human === 'RED' ? 'BLACK' : 'RED';
    const initial = createInitialPosition();
    const searchStartedAt = this.clock.now();
    const unavailable = () => new DomainException(ErrorCode.AI_UNAVAILABLE);
    // Probe Easy for a human-first match. A machine-first match searches at its chosen level.
    let opening;
    try {
      opening = (await this.ai?.chooseMove(initial, aiSide === 'RED' ? difficulty : 'EASY'))?.move;
    } catch {
      throw unavailable();
    }
    if (!opening) throw unavailable();

    const now = this.clock.now();
    const startedAt = aiSide === 'RED' ? searchStartedAt : now;
    const initialMs = timeControl.initialMinutes * 60_000;
    let clocks = { redMs: initialMs, blackMs: initialMs, turnStartedAt: startedAt.toISOString() };
    let position = initial;
    let firstMove: Prisma.MoveUncheckedCreateWithoutMatchInput | undefined;
    if (aiSide === 'RED') {
      const { from, to } = opening;
      const piece = getPiece(initial.board, from);
      if (
        piece?.side !== aiSide ||
        !generateLegalMoves(initial.board, from).some(
          (target) => target.file === to.file && target.rank === to.rank,
        )
      )
        throw unavailable();
      const running = { status: 'IN_PROGRESS', turn: aiSide, clocks, timeControl } as const;
      if (this.clock.expired(running, now)) throw unavailable();
      clocks = this.clock.afterMove(running, now);
      position = {
        board: setPiece(setPiece(initial.board, from, null), to, piece),
        turn: 'BLACK',
      };
      const capture = getPiece(initial.board, to);
      firstMove = {
        moveId: randomUUID(),
        ply: 1,
        version: 1,
        actorType: 'AI',
        fromSquare: { ...from },
        toSquare: { ...to },
        ...(capture ? { capture: { ...capture } } : {}),
        clockAfter: { ...clocks },
        fen: toFen(position),
        stateHash: stateHash(position),
        checkState: evaluateGameEnd(position).checkState,
        createdAt: now,
      };
    }
    return this.repository.createAIMatch(
      {
        mode: 'PVE',
        redGuestId: human === 'RED' ? guestId : null,
        blackGuestId: human === 'BLACK' ? guestId : null,
        aiSide,
        aiDifficulty: difficulty,
        timeControl,
        turn: position.turn,
        version: firstMove ? 1 : 0,
        snapshot: {
          board: position.board.map((cell) => (cell ? { ...cell } : null)),
          turn: position.turn,
        },
        clocks,
        createdAt: startedAt,
        ...(firstMove ? { moves: { create: firstMove } } : {}),
      },
      (tx, match) => this.buildSnapshot(tx, match, now),
    );
  }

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

  /** Trusted backend integration point; callers own trigger validation and authorization. */
  async finalizeMatch(matchId: string, end: MatchEnd) {
    const result = await this.repository.finalizeMatch(matchId, end);
    if (result.finalized) this.publishEnded(result.match);
    return result;
  }

  private publishEnded(match: SettledMatch): void {
    const payload = this.endPublication(match);
    if (payload) this.endEvents.emit('ended', payload);
  }

  private async withDrawMatch<T>(
    actor: MatchActor,
    matchId: unknown,
    work: (tx: Prisma.TransactionClient, match: Match, side: Side, now: Date) => Promise<T>,
  ): Promise<T> {
    if (!actor) throw new DomainException(ErrorCode.ACCESS_DENIED);
    if (typeof matchId !== 'string' || !UUID.test(matchId)) {
      throw new DomainException(ErrorCode.NOT_FOUND);
    }
    const result = await this.repository.withLockedMatch(matchId, async (tx, match) => {
      const side = playerSide(match, actor);
      if (!side) throw new DomainException(ErrorCode.ACCESS_DENIED);
      setVerifiedMatchId(match.matchId);
      if (match.status !== 'IN_PROGRESS') throw new DomainException(ErrorCode.GAME_FINISHED);
      if (match.mode === 'PVE') throw new DomainException(ErrorCode.VALIDATION_FAILED);
      const now = this.clock.now();
      const ended = await this.repository.timeoutLocked(tx, match, now);
      return ended
        ? { kind: 'timeout' as const, ended }
        : { kind: 'action' as const, value: await work(tx, match, side, now) };
    });
    if (result.kind === 'timeout') {
      this.publishEnded(result.ended);
      throw new DomainException(ErrorCode.GAME_FINISHED);
    }
    return result.value;
  }

  offerDraw(actor: MatchActor, request: DrawOfferRequest | undefined): Promise<DrawOfferPayload> {
    return this.withDrawMatch<DrawOfferPayload>(
      actor,
      request?.matchId,
      async (tx, match, offeredBy) => {
        const version = request!.version;
        if (!Number.isSafeInteger(version) || version < 0) invalid('version');
        if (match.version !== version) throw new DomainException(ErrorCode.STALE_STATE);
        if (openDrawOffer(match)) throw new DomainException(ErrorCode.DRAW_OFFER_PENDING);
        const offerId = randomUUID();
        await tx.match.update({
          where: { matchId: match.matchId },
          data: { drawOfferId: offerId, drawOfferedBy: offeredBy },
        });
        return { matchId: match.matchId, offerId, offeredBy, version, status: 'OPEN' };
      },
    );
  }

  answerDraw(
    actor: MatchActor,
    request: DrawResponseRequest | undefined,
  ): Promise<{ offer: DrawOfferPayload; ended: MatchEndPublication | null }> {
    return this.withDrawMatch<{ offer: DrawOfferPayload; ended: MatchEndPublication | null }>(
      actor,
      request?.matchId,
      async (tx, match, side, now) => {
        const { offerId, action } = request!;
        if (typeof offerId !== 'string' || !UUID_V4.test(offerId)) invalid('offerId');
        if (action !== 'ACCEPT' && action !== 'DECLINE') invalid('action');
        const offer = openDrawOffer(match);
        if (!offer || offer.offerId !== offerId) throw new DomainException(ErrorCode.NOT_FOUND);
        if (offer.offeredBy === side) throw new DomainException(ErrorCode.ACCESS_DENIED);
        if (action === 'DECLINE') {
          await tx.match.update({ where: { matchId: match.matchId }, data: clearDrawOffer });
          return { offer: { ...offer, status: 'DECLINED' }, ended: null };
        }
        const ended = (await this.repository.finalizeLocked(
          tx,
          match,
          { winner: null, endReason: 'DRAW_AGREEMENT' },
          now,
        ))!;
        return {
          offer: { ...offer, status: 'ACCEPTED', version: ended.version },
          ended: this.endPublication(ended),
        };
      },
    );
  }

  async resign(actor: MatchActor, request: ResignRequest | undefined): Promise<GameEndedPayload> {
    if (!actor) throw new DomainException(ErrorCode.ACCESS_DENIED);
    if (typeof request?.matchId !== 'string' || !UUID.test(request.matchId)) {
      throw new DomainException(ErrorCode.NOT_FOUND);
    }
    if (!Number.isSafeInteger(request.version) || request.version < 0) invalid('version');

    const result = await this.repository.withLockedMatch(request.matchId, async (tx, match) => {
      const side = playerSide(match, actor);
      if (!side) throw new DomainException(ErrorCode.ACCESS_DENIED);
      setVerifiedMatchId(match.matchId);
      const winner = side === 'RED' ? 'BLACK' : 'RED';
      if (match.status === 'FINISHED') {
        if (match.endReason === 'RESIGN' && match.winner === winner) {
          return { match, finalized: false };
        }
        throw new DomainException(ErrorCode.GAME_FINISHED);
      }
      const now = this.clock.now();
      const timedOut = await this.repository.timeoutLocked(tx, match, now);
      if (timedOut) return { match: timedOut, finalized: true };
      if (match.version !== request.version) throw new DomainException(ErrorCode.STALE_STATE);
      const ended = await this.repository.finalizeLocked(
        tx,
        match,
        { winner, endReason: 'RESIGN' },
        now,
      );
      return { match: ended!, finalized: true };
    });
    if (result.finalized) this.publishEnded(result.match);
    if (result.match.endReason !== 'RESIGN') throw new DomainException(ErrorCode.GAME_FINISHED);
    return this.gameEnded(result.match)!;
  }

  async checkTimeout(matchId: string): Promise<void> {
    const ended = await this.repository.withLockedMatch(matchId, (tx, match) =>
      this.repository.timeoutLocked(tx, match, this.clock.now()),
    );
    if (ended) this.publishEnded(ended);
  }

  expiredDisconnectMatchIds(): Promise<string[]> {
    return this.repository.disconnectedMatchIds(
      new Date(this.clock.now().getTime() - RECONNECT_GRACE_MS),
    );
  }

  async checkDisconnectForfeit(matchId: string): Promise<void> {
    const ended = await this.repository.withLockedMatch(
      matchId,
      async (tx, match) => {
        if (match.status !== 'IN_PROGRESS' || !match.roomId) return null;
        const now = this.clock.now();
        const seats = await tx.roomSeat.findMany({
          where: {
            roomId: match.roomId,
            connectionState: 'RECONNECTING',
            disconnectedAt: { lte: new Date(now.getTime() - RECONNECT_GRACE_MS) },
          },
          orderBy: [{ disconnectedAt: 'asc' }, { side: 'asc' }],
        });
        const expired = seats.find(
          (seat) => seat.guestId === (seat.side === 'RED' ? match.redGuestId : match.blackGuestId),
        );
        if (!expired) return null;
        return (
          (await this.repository.timeoutLocked(tx, match, now)) ??
          (await this.repository.finalizeLocked(
            tx,
            match,
            { winner: expired.side === 'RED' ? 'BLACK' : 'RED', endReason: 'DISCONNECT_FORFEIT' },
            now,
          ))
        );
      },
      true,
    );
    if (ended) this.publishEnded(ended);
  }

  async getSnapshot(actor: MatchActor, matchId: unknown): Promise<MatchSnapshot> {
    if (!actor) throw new DomainException(ErrorCode.ACCESS_DENIED);
    if (typeof matchId !== 'string' || !UUID.test(matchId)) {
      throw new DomainException(ErrorCode.NOT_FOUND);
    }
    let ended: Match | null = null;
    const snapshot = await this.repository.withLockedMatch(matchId, async (tx, match) => {
      if (!playerSide(match, actor)) {
        throw new DomainException(ErrorCode.ACCESS_DENIED);
      }
      setVerifiedMatchId(match.matchId);
      const now = this.clock.now();
      ended = await this.repository.timeoutLocked(tx, match, now);
      return this.buildSnapshot(tx, ended ?? match, now);
    });
    if (ended) this.publishEnded(ended);
    return snapshot;
  }

  async resumeMatch(
    actor: MatchActor,
    request: JoinMatchRequest | undefined,
  ): Promise<{
    snapshot: JoinMatchResult;
    roomId: string | null;
    connectionChange?: ConnectionStatePayload;
    opponentConnection?: ConnectionStatePayload;
  }> {
    const denied = () => new DomainException(ErrorCode.ACCESS_DENIED);
    if (!actor) throw denied();
    const matchId = request?.matchId;
    if (typeof matchId !== 'string' || !UUID.test(matchId)) {
      throw new DomainException(ErrorCode.NOT_FOUND);
    }
    const afterPly = request?.afterPly ?? 0;
    let ended: Match | null = null;
    const result = await this.repository.withLockedMatch(
      matchId,
      async (tx, match) => {
        const side = playerSide(match, actor);
        if (!side) throw denied();
        const now = this.clock.now();
        const seat = match.roomId
          ? await tx.roomSeat.findUnique({
              where: { roomId_side: { roomId: match.roomId, side } },
            })
          : null;
        if (match.roomId && seat?.guestId !== guestOf(actor)) throw denied();
        setVerifiedMatchId(match.matchId);
        // Validate the cursor before making any persistent change.
        if (!Number.isSafeInteger(afterPly) || afterPly < 0 || request?.afterPly === null)
          invalid('afterPly');
        const last = await tx.move.findFirst({
          where: { matchId },
          orderBy: { ply: 'desc' },
        });
        if (afterPly > (last?.ply ?? 0)) invalid('afterPly');
        // A flag that fell before the deadline check still ends the match and is returned.
        ended = await this.repository.timeoutLocked(tx, match, now);
        const current = ended ?? match;
        if (
          current.status === 'IN_PROGRESS' &&
          seat &&
          ((seat.disconnectedAt &&
            now.getTime() >= seat.disconnectedAt.getTime() + RECONNECT_GRACE_MS) ||
            (seat.connectionState !== 'CONNECTED' && !seat.disconnectedAt))
        ) {
          throw new DomainException(
            ErrorCode.RECONNECT_DENIED,
            'Reconnect window expired',
            undefined,
            {
              reason: 'RECONNECT_WINDOW_EXPIRED',
              policyDeadline: seat.disconnectedAt
                ? new Date(seat.disconnectedAt.getTime() + RECONNECT_GRACE_MS).toISOString()
                : null,
            },
          );
        }
        let connectionChange: ConnectionStatePayload | undefined;
        if (
          current.status === 'IN_PROGRESS' &&
          seat &&
          (seat.connectionState !== 'CONNECTED' || seat.disconnectedAt !== null)
        ) {
          await tx.roomSeat.update({
            where: { roomId_side: { roomId: seat.roomId, side } },
            data: { connectionState: 'CONNECTED', disconnectedAt: null },
          });
          connectionChange = {
            matchId,
            side,
            connectionState: 'CONNECTED',
            disconnectedAt: null,
            policyDeadline: null,
          };
        }
        const opponentSeat =
          current.status === 'IN_PROGRESS' && match.roomId
            ? await tx.roomSeat.findUnique({
                where: {
                  roomId_side: { roomId: match.roomId, side: side === 'RED' ? 'BLACK' : 'RED' },
                },
              })
            : null;
        const opponentConnection: ConnectionStatePayload | undefined =
          opponentSeat?.connectionState === 'RECONNECTING' && opponentSeat.disconnectedAt
            ? {
                matchId,
                side: opponentSeat.side,
                connectionState: 'RECONNECTING',
                disconnectedAt: opponentSeat.disconnectedAt.toISOString(),
                policyDeadline: new Date(
                  opponentSeat.disconnectedAt.getTime() + RECONNECT_GRACE_MS,
                ).toISOString(),
              }
            : undefined;
        // SubmitMove and finalization use this same match lock. History and snapshot
        // therefore describe one committed boundary, including a non-move version change.
        const snapshot = await this.buildSnapshot(tx, current, now, last);
        const moves = await tx.move.findMany({
          where: { matchId, ply: { gt: afterPly, lte: snapshot.ply } },
          orderBy: { ply: 'asc' },
        });
        return {
          snapshot: {
            ...snapshot,
            ...(match.mode === 'PVP_RANKED' ? { mySide: side } : {}),
            history: moves.map((move) => this.movePayload(move)),
          },
          roomId: match.roomId,
          connectionChange,
          opponentConnection,
        };
      },
      true,
    );
    if (ended) this.publishEnded(ended);
    return result;
  }

  private async buildSnapshot(
    tx: Prisma.TransactionClient,
    match: Match,
    now: Date,
    lastMove?: Move | null,
  ): Promise<MatchSnapshot> {
    const ranked = match.mode === 'PVP_RANKED';
    const accounts = ranked
      ? await tx.account.findMany({
          where: {
            accountId: {
              in: [match.redAccountId, match.blackAccountId].filter(
                (id): id is string => id !== null,
              ),
            },
          },
          select: { accountId: true, nickname: true },
        })
      : [];
    const players = ranked
      ? []
      : await tx.guestSession.findMany({
          where: {
            guestId: {
              in: [match.redGuestId, match.blackGuestId].filter((id): id is string => id !== null),
            },
          },
          select: { guestId: true, nickname: true },
        });
    const ai =
      match.mode === 'PVE' && match.aiSide && match.aiDifficulty
        ? { side: match.aiSide, difficulty: match.aiDifficulty }
        : null;
    const player = (side: Side, id: string | null) => {
      if (ai?.side === side)
        return { guestId: `ai:${match.matchId}`, nickname: AI_NAME[ai.difficulty] };
      if (ranked) {
        const accountId = side === 'RED' ? match.redAccountId : match.blackAccountId;
        const account = accounts.find((entry) => entry.accountId === accountId);
        if (!account) throw new Error('Match is missing an account');
        // The shared MatchPlayer field is an opaque display key, never a credential.
        return { guestId: `ranked:${match.matchId}:${side}`, nickname: account.nickname };
      }
      const found = players.find((entry) => entry.guestId === id);
      if (!found) throw new Error('Match is missing a player');
      return found;
    };
    const last =
      lastMove === undefined
        ? await tx.move.findFirst({
            where: { matchId: match.matchId },
            orderBy: { ply: 'desc' },
          })
        : lastMove;
    const position = match.snapshot as unknown as Position;
    const clocks = this.clock.remaining(match, now);
    const drawOffer = openDrawOffer(match);
    const settlement =
      match.mode === 'PVP_RANKED' && match.status === 'FINISHED'
        ? await tx.ratingSettlement.findUnique({ where: { matchId: match.matchId } })
        : null;
    return {
      matchId: match.matchId,
      mode: match.mode,
      version: match.version,
      status: match.status,
      timeControl: match.timeControl as unknown as TimeControl,
      players: { RED: player('RED', match.redGuestId), BLACK: player('BLACK', match.blackGuestId) },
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
      ...(ai ? { ai } : {}),
      ...(drawOffer ? { drawOffer } : {}),
      ...(settlement ? { ratingChanges: ratingPayload(settlement).players } : {}),
      result:
        match.status === 'FINISHED' && match.endReason
          ? { winner: match.winner, endReason: match.endReason }
          : null,
    };
  }

  /** The gateway supplies the authenticated player, never an identity from the request body. */
  async submitMove(actor: MatchActor, request: SubmitMoveRequest | undefined) {
    if (!actor) throw new DomainException(ErrorCode.ACCESS_DENIED);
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
      {
        moveId: request.moveId,
        guestId: guestOf(actor),
        accountId: typeof actor === 'string' ? undefined : actor.accountId,
        actorType: 'HUMAN',
        from,
        to,
      },
      (match, now) => this.decide(match, actor, from, to, now),
      (match) => {
        if (!playerSide(match, actor)) {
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
      if (result.timedOut || result.finalized) this.publishEnded(result.match);
      throw new DomainException(result.code, undefined, undefined, {
        moveId: request.moveId,
        snapshot: snapshot!,
      });
    }

    // Rebuild retries entirely from the persisted move, even if the match has advanced.
    const payload = this.movePayload(result.move);
    // A retry never ends the match again: GameEnded is sent once, with the first commit.
    const ended = result.replayed ? null : this.endPublication(result.match);
    return {
      payload,
      replayed: result.replayed,
      ended,
      ...(!result.replayed &&
      result.match.mode === 'PVE' &&
      result.match.status === 'IN_PROGRESS' &&
      result.match.turn === result.match.aiSide
        ? { aiTurn: { matchId: result.match.matchId, version: result.match.version } }
        : {}),
      ...(result.expiredOffer ? { expiredOffer: result.expiredOffer } : {}),
    };
  }

  private movePayload(move: Move): MoveAcceptedPayload {
    const turn = parseFen(move.fen).turn;
    const clocks = move.clockAfter as unknown as ClockState;
    return {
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
  }

  /** The GameEnded payload when `match` is finished, built from the committed row. */
  private endPublication(match: SettledMatch): MatchEndPublication | null {
    const ended = this.gameEnded(match);
    return ended && match.ratingUpdate ? { ...ended, ratingUpdate: match.ratingUpdate } : ended;
  }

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

  private decide(
    match: Match,
    actor: MatchActor | null,
    from: Square,
    to: Square,
    now: Date,
  ): MoveDecision {
    // A null actor means the engine is moving for the match's AI side.
    const side = actor === null ? match.aiSide : playerSide(match, actor);
    if (!side) throw new DomainException(ErrorCode.ACCESS_DENIED);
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
