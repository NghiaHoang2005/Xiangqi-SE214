import {
  createInitialPosition,
  generateLegalMoves,
  getPiece,
  isInCheck,
  parseFen,
  setPiece,
  stateHash,
  toFen,
  type Board,
} from '@xiangqi/rules';
import {
  AI_DIFFICULTIES,
  calculateEloSettlement,
  ELO_INITIAL,
  ErrorCode,
  indexToSquare,
  isOnBoard,
  isTimeControlPreset,
  MOVE_REJECTION_CODES,
  SIDE_PREFERENCES,
  TIME_CONTROL_PRESETS,
  type ActorType,
  type AiDifficulty,
  type CheckState,
  type ClockState,
  type DrawOfferPayload,
  type GameEndedPayload,
  type GameMode,
  type JoinMatchResult,
  type LastMove,
  type MatchAi,
  type MatchPlayer,
  type MatchResult,
  type MatchSnapshot,
  type MatchStartedPayload,
  type MoveAcceptedPayload,
  type MoveRejectionCode,
  type PieceType,
  type PlayerRatingChange,
  type RatingUpdatedPayload,
  type Side,
  type Square,
  type TimeControl,
} from '@xiangqi/shared';
import type { CreateAIMatchInput, MatchService, SubmitMoveInput } from '../types';
import type { MockBus } from './bus';
import type { MockEvent } from './room';
import type { StoredSession } from './session';
import { delay, fail, randomBase64Url, withStoredTable, type KeyValueStorage } from './util';

export const MOCK_MATCHES_KEY = 'xq.mock.matches';

/**
 * Set this shared-storage key to a rejection code (e.g. `STALE_STATE`) and the next SubmitMove
 * is refused with it, so the rollback UI can be tried by hand; the client never sends an
 * illegal move itself.
 */
export const MOCK_REJECT_NEXT_MOVE_KEY = 'xq.mock.rejectNextMove';

/** Set this shared-storage key (e.g. `'1'`) to simulate E2 AI_UNAVAILABLE on CreateAIMatch. */
export const MOCK_AI_UNAVAILABLE_KEY = 'xq.mock.aiUnavailable';

/**
 * Set this shared-storage key and the next AI turn fails: `retry` fails the first attempt only,
 * `fail` both (AIError, retryable), `fatal` both (AIError, not retryable).
 */
export const MOCK_AI_FAIL_NEXT_TURN_KEY = 'xq.mock.aiFailNextTurn';

const AI_FAILURES = ['retry', 'fail', 'fatal'] as const;
type AiFailure = (typeof AI_FAILURES)[number];

export const MOCK_AI_PLAYER_ID = 'ai';

const AI_NAME: Record<AiDifficulty, string> = {
  EASY: 'Máy (Dễ)',
  MEDIUM: 'Máy (Vừa)',
  HARD: 'Máy (Khó)',
};

export interface StoredMatch extends Omit<
  MatchStartedPayload,
  'roomId' | 'clocks' | 'startedAt' | 'mode'
> {
  mode: GameMode;
  status: MatchSnapshot['status'];
  /** Remaining time of both sides when the current turn started. */
  clocks: ClockState;
  turnStartedAt: number;
  checkState: CheckState;
  lastMove: LastMove | null;
  result: MatchResult | null;
  endedAt: number | null;
  /** Acks by moveId, so a resent move gets its first answer back (UC-06 E3). */
  moves: Record<string, MoveAcceptedPayload>;
  /** The open draw offer (UC-09); optional so matches stored before it still load. */
  drawOffer?: DrawOfferPayload | null;
  /** PVE only. */
  ai?: MatchAi | null;
  /** Ranked only: settled Elo changes (UC-19). */
  ratingChanges?: Record<Side, PlayerRatingChange> | null;
}

type MatchTable = Record<string, StoredMatch>;

const withMatches = <T>(storage: KeyValueStorage, fn: (matches: MatchTable) => T) =>
  withStoredTable<MatchTable, T>(storage, MOCK_MATCHES_KEY, fn);

export function storeStartedMatch(
  storage: KeyValueStorage,
  started: Omit<MatchStartedPayload, 'roomId' | 'mode'> & { roomId?: string; mode: GameMode },
): Promise<void> {
  const { matchId, mode, version, timeControl, turn, fen, players } = structuredClone(started);
  return withMatches(storage, (matches) => {
    matches[matchId] = {
      matchId,
      mode,
      version,
      timeControl,
      turn,
      fen,
      players,
      status: 'IN_PROGRESS',
      clocks: { ...started.clocks },
      turnStartedAt: Date.parse(started.startedAt),
      checkState: 'NONE',
      lastMove: null,
      result: null,
      endedAt: null,
      moves: {},
    };
  });
}

/**
 * A PVE match as CreateAIMatch leaves it: when the human plays Black, the AI's opening move is
 * already committed and no AIThinking is sent (docs/api-contract.md, AI turn).
 */
export function storeAIMatch(storage: KeyValueStorage, input: AIMatchInput): Promise<void> {
  const match = buildAIMatch(input);
  return withMatches(storage, (matches) => {
    matches[input.matchId] = match;
  });
}

interface AIMatchInput {
  matchId: string;
  human: MatchPlayer;
  humanSide: Side;
  difficulty: AiDifficulty;
  timeControl: TimeControl;
  at: number;
}

/** Shared by CreateAIMatch and storeAIMatch, so both leave the same PVE match behind. */
function buildAIMatch(input: AIMatchInput): StoredMatch {
  const aiSide = otherSide(input.humanSide);
  const ai: MatchPlayer = { guestId: MOCK_AI_PLAYER_ID, nickname: AI_NAME[input.difficulty] };
  const initialMs = input.timeControl.initialMinutes * 60_000;
  const match: StoredMatch = {
    matchId: input.matchId,
    mode: 'PVE',
    version: 0,
    timeControl: { ...input.timeControl },
    turn: 'RED',
    fen: toFen(createInitialPosition()),
    players:
      input.humanSide === 'RED' ? { RED: input.human, BLACK: ai } : { RED: ai, BLACK: input.human },
    status: 'IN_PROGRESS',
    clocks: { redMs: initialMs, blackMs: initialMs },
    turnStartedAt: input.at,
    checkState: 'NONE',
    lastMove: null,
    result: null,
    endedAt: null,
    moves: {},
    ai: { side: aiSide, difficulty: input.difficulty },
  };
  if (aiSide === 'RED') {
    const opening = pickAiMove(createInitialPosition().board, 'RED')!;
    commitMove(match, 'RED', { ...opening, moveId: crypto.randomUUID() }, 'AI', input.at);
  }
  return match;
}

const otherSide = (side: Side): Side => (side === 'RED' ? 'BLACK' : 'RED');
const clockKey = (side: Side): keyof ClockState => (side === 'RED' ? 'redMs' : 'blackMs');
const sameSquare = (a: Square, b: Square) => a.file === b.file && a.rank === b.rank;

function isSquare(value: unknown): value is Square {
  const s = value as Partial<Square> | null;
  return (
    typeof s?.file === 'number' &&
    typeof s.rank === 'number' &&
    Number.isInteger(s.file) &&
    Number.isInteger(s.rank) &&
    isOnBoard(s as Square)
  );
}

function liveClocks(match: StoredMatch, at: number): ClockState {
  if (match.status !== 'IN_PROGRESS') return { ...match.clocks };
  const key = clockKey(match.turn);
  return { ...match.clocks, [key]: Math.max(0, match.clocks[key] - (at - match.turnStartedAt)) };
}

function checkStateFor(board: Board, side: Side): CheckState {
  const inCheck = isInCheck(board, side);
  const canMove = board.some(
    (piece, index) =>
      piece?.side === side && generateLegalMoves(board, indexToSquare(index)).length > 0,
  );
  if (canMove) return inCheck ? 'CHECK' : 'NONE';
  return inCheck ? 'CHECKMATE' : 'STALEMATE';
}

function finish(match: StoredMatch, result: MatchResult, clocks: ClockState, at: number): void {
  match.status = 'FINISHED';
  match.result = result;
  match.clocks = clocks;
  match.endedAt = at;
  match.version += 1;
  match.drawOffer = null;
  if (match.mode === 'PVP_RANKED' && !match.ratingChanges) {
    match.ratingChanges = calculateEloSettlement(ELO_INITIAL, ELO_INITIAL, result.winner);
  }
}

/** BR-14: the side whose clock reached 0 loses. Checked lazily, the mock has no scheduler. */
function finishIfFlagged(match: StoredMatch, at: number): boolean {
  if (match.status !== 'IN_PROGRESS') return false;
  const clocks = liveClocks(match, at);
  if (clocks[clockKey(match.turn)] > 0) return false;
  finish(match, { winner: otherSide(match.turn), endReason: 'TIMEOUT' }, clocks, at);
  return true;
}

function snapshotOf(match: StoredMatch, at: number): MatchSnapshot {
  return {
    matchId: match.matchId,
    mode: match.mode,
    version: match.version,
    status: match.status,
    timeControl: { ...match.timeControl },
    players: structuredClone(match.players),
    turn: match.turn,
    fen: match.fen,
    stateHash: stateHash(parseFen(match.fen)),
    checkState: match.checkState,
    lastMove: match.lastMove && structuredClone(match.lastMove),
    ply: Object.keys(match.moves).length,
    clocks: liveClocks(match, at),
    serverTime: new Date(at).toISOString(),
    result: match.result && { ...match.result },
    drawOffer: match.drawOffer ? { ...match.drawOffer } : null,
    ai: match.ai ? { ...match.ai } : null,
    ratingChanges: match.ratingChanges ? structuredClone(match.ratingChanges) : null,
  };
}

function ratingUpdatedOf(match: StoredMatch): RatingUpdatedPayload | null {
  if (match.mode !== 'PVP_RANKED' || !match.ratingChanges || match.endedAt === null) return null;
  return {
    matchId: match.matchId,
    players: structuredClone(match.ratingChanges),
    settledAt: new Date(match.endedAt).toISOString(),
  };
}

function gameEndedOf(match: StoredMatch): GameEndedPayload {
  return {
    matchId: match.matchId,
    version: match.version,
    ...match.result!,
    clocks: { ...match.clocks },
    endedAt: new Date(match.endedAt!).toISOString(),
  };
}

interface Committed {
  ack: MoveAcceptedPayload;
  ended: GameEndedPayload | null;
  /** An open draw offer that this move made void (FR-17, UC-09 A2). */
  expiredOffer?: DrawOfferPayload;
}

/** Applies a move already checked legal for `side`. */
function commitMove(
  match: StoredMatch,
  side: Side,
  move: { moveId: string; from: Square; to: Square },
  actorType: ActorType,
  at: number,
): Committed {
  const { board } = parseFen(match.fen);
  const piece = getPiece(board, move.from);
  const capture = getPiece(board, move.to);
  const next = setPiece(setPiece(board, move.from, null), move.to, piece);
  const turn = otherSide(side);
  const position = { board: next, turn };
  const checkState = checkStateFor(next, turn);
  const clocks = liveClocks(match, at);
  clocks[clockKey(side)] += match.timeControl.incrementSeconds * 1000;

  match.version += 1;
  match.turn = turn;
  match.fen = toFen(position);
  match.clocks = clocks;
  match.turnStartedAt = at;
  match.checkState = checkState;
  match.lastMove = { from: { ...move.from }, to: { ...move.to } };

  const ack: MoveAcceptedPayload = {
    matchId: match.matchId,
    moveId: move.moveId,
    ply: Object.keys(match.moves).length + 1,
    version: match.version,
    actorType,
    side,
    from: { ...move.from },
    to: { ...move.to },
    capture: capture && { ...capture },
    turn,
    checkState,
    fen: match.fen,
    stateHash: stateHash(position),
    clocks: { ...clocks },
    committedAt: new Date(at).toISOString(),
  };
  match.moves[move.moveId] = ack;
  const expiredOffer = match.drawOffer
    ? { ...match.drawOffer, status: 'EXPIRED' as const, version: match.version }
    : undefined;
  match.drawOffer = null;

  let ended: GameEndedPayload | null = null;
  // BR-12, BR-13: checkmate and stalemate both lose for the side that cannot move.
  if (checkState === 'CHECKMATE' || checkState === 'STALEMATE') {
    finish(match, { winner: side, endReason: checkState }, clocks, at);
    ended = gameEndedOf(match);
  }
  return { ack, ended, expiredOffer };
}

const isAiTurn = (match: StoredMatch) =>
  match.status === 'IN_PROGRESS' && match.ai != null && match.turn === match.ai.side;

/** The AI is to move and has not given up on this match (MatchAi.stopped). */
const canAiSearch = (match: StoredMatch) => isAiTurn(match) && match.ai?.stopped !== true;

const PIECE_VALUE: Record<PieceType, number> = {
  GENERAL: 1000,
  CHARIOT: 9,
  CANNON: 4.5,
  HORSE: 4,
  ELEPHANT: 2,
  ADVISOR: 2,
  SOLDIER: 1,
};

/** Not the real engine: takes the most valuable capture, otherwise a random legal move. */
function pickAiMove(board: Board, side: Side): { from: Square; to: Square } | null {
  const moves = board.flatMap((piece, index) => {
    if (piece?.side !== side) return [];
    const from = indexToSquare(index);
    return generateLegalMoves(board, from).map((to) => ({ from, to }));
  });
  if (moves.length === 0) return null;
  const gain = (m: { to: Square }) => {
    const target = getPiece(board, m.to);
    return target ? PIECE_VALUE[target.type] : 0;
  };
  const best = Math.max(...moves.map(gain));
  const candidates = moves.filter((m) => gain(m) === best);
  return candidates[Math.floor(Math.random() * candidates.length)]!;
}

type Decision =
  | ({ kind: 'accepted'; replayed: boolean } & Committed)
  | {
      kind: 'rejected';
      code: MoveRejectionCode;
      snapshot: MatchSnapshot;
      ended: GameEndedPayload | null;
    };

export function createMockMatchService(opts: {
  storage: KeyValueStorage;
  bus: MockBus<MockEvent>;
  currentGuest: () => StoredSession | null;
  latencyMs: number;
  /** How long the mock AI "thinks" before each attempt. */
  aiThinkMs?: number;
  now?: () => number;
}): MatchService {
  const now = opts.now ?? Date.now;

  function requireGuest(): StoredSession {
    const guest = opts.currentGuest();
    if (!guest) fail(ErrorCode.ACCESS_DENIED, 'No guest session');
    return guest;
  }

  function seatOf(matches: MatchTable, matchId: string, guestId: string) {
    const match = matches[matchId];
    if (!match) fail(ErrorCode.NOT_FOUND, 'Match not found');
    const side = (['RED', 'BLACK'] as const).find((s) => match.players[s].guestId === guestId);
    if (!side) fail(ErrorCode.ACCESS_DENIED, 'Not a player of this match');
    return { match, side };
  }

  function takeForcedRejection(): MoveRejectionCode | null {
    const code = opts.storage.getItem(MOCK_REJECT_NEXT_MOVE_KEY);
    if (!code) return null;
    opts.storage.removeItem(MOCK_REJECT_NEXT_MOVE_KEY);
    return (MOVE_REJECTION_CODES as readonly string[]).includes(code)
      ? (code as MoveRejectionCode)
      : null;
  }

  function decide(matches: MatchTable, guestId: string, input: SubmitMoveInput): Decision {
    const { match, side } = seatOf(matches, input.matchId, guestId);
    const at = now();

    const replay = match.moves[input.moveId];
    if (replay) {
      if (
        replay.side !== side ||
        !sameSquare(replay.from, input.from) ||
        !sameSquare(replay.to, input.to)
      ) {
        fail(ErrorCode.VALIDATION_FAILED, 'moveId was already used for another move', {
          field: 'moveId',
        });
      }
      return { kind: 'accepted', ack: replay, replayed: true, ended: null };
    }

    const reject = (code: MoveRejectionCode, ended: GameEndedPayload | null = null): Decision => ({
      kind: 'rejected',
      code,
      snapshot: snapshotOf(match, at),
      ended,
    });

    if (match.status !== 'IN_PROGRESS') return reject(ErrorCode.GAME_FINISHED);
    const forced = takeForcedRejection();
    if (forced) return reject(forced);
    if (input.version !== match.version) return reject(ErrorCode.STALE_STATE);
    if (match.turn !== side) return reject(ErrorCode.NOT_YOUR_TURN);
    // FR-18: a move that arrives after the deadline ends the match instead of being played.
    if (finishIfFlagged(match, at)) return reject(ErrorCode.GAME_FINISHED, gameEndedOf(match));

    const { board } = parseFen(match.fen);
    const piece = getPiece(board, input.from);
    if (
      piece?.side !== side ||
      !generateLegalMoves(board, input.from).some((s) => sameSquare(s, input.to))
    ) {
      return reject(ErrorCode.MOVE_ILLEGAL);
    }

    return { kind: 'accepted', replayed: false, ...commitMove(match, side, input, 'HUMAN', at) };
  }

  function takeAiFailure(): AiFailure | null {
    const value = opts.storage.getItem(MOCK_AI_FAIL_NEXT_TURN_KEY);
    if (!value) return null;
    opts.storage.removeItem(MOCK_AI_FAIL_NEXT_TURN_KEY);
    return (AI_FAILURES as readonly string[]).includes(value) ? (value as AiFailure) : null;
  }

  async function publishEnd(ended: GameEndedPayload): Promise<void> {
    opts.bus.publish({ type: 'GameEnded', payload: ended });
    const rating = await withMatches(opts.storage, (matches) => {
      const match = matches[ended.matchId];
      return match ? ratingUpdatedOf(match) : null;
    });
    if (rating) opts.bus.publish({ type: 'RatingUpdated', payload: rating });
  }

  const aiTurnsRunning = new Set<string>();

  /** UC-07: AIThinking per attempt, one retry (E2), then MoveAccepted or AIError. */
  async function playAiTurn(matchId: string): Promise<void> {
    if (aiTurnsRunning.has(matchId)) return;
    aiTurnsRunning.add(matchId);
    try {
      const failure = takeAiFailure();
      for (const attempt of [1, 2] as const) {
        const start = await withMatches(opts.storage, (matches) => {
          const match = matches[matchId];
          return match && canAiSearch(match) ? { version: match.version, side: match.turn } : null;
        });
        if (!start) return;
        opts.bus.publish({
          type: 'AIThinking',
          payload: { matchId, ...start, attempt, startedAt: new Date(now()).toISOString() },
        });
        await delay(opts.aiThinkMs ?? 0);
        if (failure === 'fail' || failure === 'fatal' || (failure === 'retry' && attempt === 1)) {
          continue;
        }

        const outcome = await withMatches(opts.storage, (matches) => {
          const match = matches[matchId];
          // The match moved on while thinking (resign, timeout): the result is dropped.
          if (!match || !isAiTurn(match) || match.version !== start.version) return null;
          const at = now();
          if (finishIfFlagged(match, at)) return { ack: null, ended: gameEndedOf(match) };
          const move = pickAiMove(parseFen(match.fen).board, start.side);
          if (!move) return null;
          return commitMove(match, start.side, { ...move, moveId: crypto.randomUUID() }, 'AI', at);
        });
        if (outcome?.ack) opts.bus.publish({ type: 'MoveAccepted', payload: outcome.ack });
        if (outcome?.ended) await publishEnd(outcome.ended);
        return;
      }

      const failed = await withMatches(opts.storage, (matches) => {
        const match = matches[matchId];
        if (!match || !canAiSearch(match)) return null;
        // Not retryable: persisted, so no later JoinMatch (retry, reconnect, reload) searches again.
        if (failure === 'fatal') match.ai = { ...match.ai!, stopped: true };
        return { version: match.version, side: match.turn };
      });
      if (failed) {
        opts.bus.publish({
          type: 'AIError',
          payload: {
            matchId,
            ...failed,
            retryable: failure !== 'fatal',
            reasonCode: ErrorCode.AI_UNAVAILABLE,
          },
        });
      }
    } finally {
      aiTurnsRunning.delete(matchId);
    }
  }

  return {
    async createAIMatch(input: CreateAIMatchInput) {
      await delay(opts.latencyMs);
      const guest = requireGuest();
      if (!isTimeControlPreset(input.timeControl)) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid timeControl', {
          field: 'timeControl',
          allowed: TIME_CONTROL_PRESETS,
        });
      }
      if (!SIDE_PREFERENCES.includes(input.preferredSide)) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid preferredSide', {
          field: 'preferredSide',
          allowed: SIDE_PREFERENCES,
        });
      }
      if (!AI_DIFFICULTIES.includes(input.difficulty)) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid difficulty', {
          field: 'difficulty',
          allowed: AI_DIFFICULTIES,
        });
      }
      // E2: fail before creating any match record so no orphan PVE match is left behind.
      if (opts.storage.getItem(MOCK_AI_UNAVAILABLE_KEY)) {
        fail(ErrorCode.AI_UNAVAILABLE, 'AI engine unavailable');
      }

      const humanSide: Side =
        input.preferredSide === 'RANDOM'
          ? Math.random() < 0.5
            ? 'RED'
            : 'BLACK'
          : input.preferredSide;
      const at = now();
      // Same builder as storeAIMatch: `ai` is set, so the AI turn, AIThinking/AIError and
      // MatchAi.stopped all apply. Playing Black, the AI's opening move is already committed.
      const stored = buildAIMatch({
        matchId: randomBase64Url(16),
        human: { guestId: guest.guestId, nickname: guest.nickname },
        humanSide,
        difficulty: input.difficulty,
        timeControl: input.timeControl,
        at,
      });

      return withMatches(opts.storage, (matches) => {
        matches[stored.matchId] = stored;
        return snapshotOf(stored, at);
      });
    },

    async joinMatch(matchId, afterPly = 0) {
      await delay(opts.latencyMs);
      const guest = requireGuest();
      const { result, ended } = await withMatches(opts.storage, (matches) => {
        const { match, side } = seatOf(matches, matchId, guest.guestId);
        const at = now();
        const flagged = finishIfFlagged(match, at);
        const snapshot = snapshotOf(match, at);
        if (!Number.isSafeInteger(afterPly) || afterPly < 0 || afterPly > snapshot.ply) {
          fail(ErrorCode.VALIDATION_FAILED, 'Invalid afterPly', { field: 'afterPly' });
        }
        const history = Object.values(match.moves)
          .filter((move) => move.ply > afterPly)
          .sort((a, b) => a.ply - b.ply)
          .map((move) => structuredClone(move));
        const result: JoinMatchResult = {
          ...snapshot,
          ...(match.mode === 'PVP_RANKED' ? { mySide: side } : {}),
          history,
        };
        return { result, ended: flagged ? gameEndedOf(match) : null };
      });
      if (ended) await publishEnd(ended);
      // Also the retry after AIError, and the resume after a restart (contract, AI turn);
      // never once the AI has stopped (AIError not retryable).
      if (
        result.status === 'IN_PROGRESS' &&
        result.turn === result.ai?.side &&
        !result.ai.stopped
      ) {
        void playAiTurn(matchId);
      }
      return result;
    },

    async submitMove(input) {
      await delay(opts.latencyMs);
      const guest = requireGuest();
      for (const field of ['from', 'to'] as const) {
        if (!isSquare(input[field])) {
          fail(ErrorCode.VALIDATION_FAILED, `Invalid ${field}`, { field });
        }
      }
      const decision = await withMatches(opts.storage, (matches) =>
        decide(matches, guest.guestId, input),
      );

      if (decision.kind === 'accepted' && !decision.replayed) {
        opts.bus.publish({ type: 'MoveAccepted', payload: decision.ack });
        if (decision.expiredOffer) {
          opts.bus.publish({ type: 'DrawOffer', payload: decision.expiredOffer });
        }
      }
      if (decision.ended) await publishEnd(decision.ended);
      if (decision.kind === 'accepted' && !decision.replayed && !decision.ended) {
        void playAiTurn(input.matchId);
      }
      if (decision.kind === 'accepted') return decision.ack;
      return fail(decision.code, `Move rejected: ${decision.code}`, {
        moveId: input.moveId,
        snapshot: decision.snapshot,
      });
    },

    async offerDraw(matchId, version) {
      await delay(opts.latencyMs);
      const guest = requireGuest();
      const offer = await withMatches(opts.storage, (matches) => {
        const { match, side } = seatOf(matches, matchId, guest.guestId);
        finishIfFlagged(match, now());
        if (match.status !== 'IN_PROGRESS') fail(ErrorCode.GAME_FINISHED, 'Match finished');
        // Same order as the server: an offer for an older position is stale before it is a duplicate.
        if (version !== match.version) fail(ErrorCode.STALE_STATE, 'The match has moved on');
        if (match.drawOffer) fail(ErrorCode.DRAW_OFFER_PENDING, 'An offer is already open');
        const open: DrawOfferPayload = {
          matchId,
          offerId: crypto.randomUUID(),
          offeredBy: side,
          status: 'OPEN',
          version: match.version,
        };
        match.drawOffer = open;
        return open;
      });
      opts.bus.publish({ type: 'DrawOffer', payload: offer });
      return offer;
    },

    async answerDraw(matchId, offerId, action) {
      await delay(opts.latencyMs);
      const guest = requireGuest();
      const { offer, ended } = await withMatches(opts.storage, (matches) => {
        const { match, side } = seatOf(matches, matchId, guest.guestId);
        const at = now();
        finishIfFlagged(match, at);
        if (match.status !== 'IN_PROGRESS') fail(ErrorCode.GAME_FINISHED, 'Match finished');
        const open = match.drawOffer;
        if (!open || open.offerId !== offerId) fail(ErrorCode.NOT_FOUND, 'Offer no longer open');
        if (open.offeredBy === side) fail(ErrorCode.ACCESS_DENIED, 'Cannot answer own offer');
        match.drawOffer = null;
        if (action === 'DECLINE') {
          return { offer: { ...open, status: 'DECLINED' as const }, ended: null };
        }
        // BR-15: a draw only when the opponent accepts an offer that is still open.
        finish(match, { winner: null, endReason: 'DRAW_AGREEMENT' }, liveClocks(match, at), at);
        return {
          offer: { ...open, status: 'ACCEPTED' as const, version: match.version },
          ended: gameEndedOf(match),
        };
      });
      opts.bus.publish({ type: 'DrawOffer', payload: offer });
      if (ended) await publishEnd(ended);
      return offer;
    },

    onDrawOffer: (matchId, listener) =>
      opts.bus.subscribe((event) => {
        if (event.type === 'DrawOffer' && event.payload.matchId === matchId) {
          listener(event.payload);
        }
      }),

    async resign({ matchId, version }) {
      await delay(opts.latencyMs);
      const guest = requireGuest();
      const ended = await withMatches(opts.storage, (matches) => {
        const { match, side } = seatOf(matches, matchId, guest.guestId);
        const at = now();
        // BR-18: a clock that already ran out wins over the resignation.
        if (finishIfFlagged(match, at)) return { payload: gameEndedOf(match), fresh: true };
        if (match.status !== 'IN_PROGRESS') {
          // UC-10 E3: a repeated Resign gets the same result, without another event.
          const repeated = match.result?.endReason === 'RESIGN' && match.result.winner !== side;
          return repeated ? { payload: gameEndedOf(match), fresh: false } : null;
        }
        // A move landed after the dialog opened: the player confirms again on the new board.
        if (version !== match.version) fail(ErrorCode.STALE_STATE, 'The match has moved on');
        const result = { winner: otherSide(side), endReason: 'RESIGN' } as const;
        finish(match, result, liveClocks(match, at), at);
        return { payload: gameEndedOf(match), fresh: true };
      });
      if (ended?.fresh) await publishEnd(ended.payload);
      if (!ended || ended.payload.endReason !== 'RESIGN') {
        return fail(ErrorCode.GAME_FINISHED, 'Match already finished');
      }
      return ended.payload;
    },

    onMoveAccepted: (matchId, listener) =>
      opts.bus.subscribe((event) => {
        if (event.type === 'MoveAccepted' && event.payload.matchId === matchId) {
          listener(event.payload);
        }
      }),
    onGameEnded: (matchId, listener) =>
      opts.bus.subscribe((event) => {
        if (event.type === 'GameEnded' && event.payload.matchId === matchId) {
          listener(event.payload);
        }
      }),
    onConnectionState: (matchId, listener) =>
      opts.bus.subscribe((event) => {
        if (event.type === 'ConnectionState' && event.payload.matchId === matchId) {
          listener(event.payload);
        }
      }),
    onAIThinking: (matchId, listener) =>
      opts.bus.subscribe((event) => {
        if (event.type === 'AIThinking' && event.payload.matchId === matchId) {
          listener(event.payload);
        }
      }),
    onAIError: (matchId, listener) =>
      opts.bus.subscribe((event) => {
        if (event.type === 'AIError' && event.payload.matchId === matchId) {
          listener(event.payload);
        }
      }),
    onRatingUpdated: (matchId, listener) =>
      opts.bus.subscribe((event) => {
        if (event.type === 'RatingUpdated' && event.payload.matchId === matchId) {
          listener(event.payload);
        }
      }),
  };
}
