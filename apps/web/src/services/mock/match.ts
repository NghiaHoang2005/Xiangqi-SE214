import {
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
  ErrorCode,
  indexToSquare,
  isOnBoard,
  MOVE_REJECTION_CODES,
  type CheckState,
  type DrawOfferPayload,
  type ClockState,
  type GameEndedPayload,
  type JoinMatchResult,
  type LastMove,
  type MatchResult,
  type MatchSnapshot,
  type MatchStartedPayload,
  type MoveAcceptedPayload,
  type MoveRejectionCode,
  type Side,
  type Square,
} from '@xiangqi/shared';
import type { MatchService, SubmitMoveInput } from '../types';
import type { MockBus } from './bus';
import type { MockEvent } from './room';
import type { StoredSession } from './session';
import { delay, fail, withStoredTable, type KeyValueStorage } from './util';

export const MOCK_MATCHES_KEY = 'xq.mock.matches';

/**
 * Set this shared-storage key to a rejection code (e.g. `STALE_STATE`) and the next SubmitMove
 * is refused with it, so the rollback UI can be tried by hand; the client never sends an
 * illegal move itself.
 */
export const MOCK_REJECT_NEXT_MOVE_KEY = 'xq.mock.rejectNextMove';

export interface StoredMatch extends Omit<MatchStartedPayload, 'roomId' | 'clocks' | 'startedAt'> {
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
}

type MatchTable = Record<string, StoredMatch>;

const withMatches = <T>(storage: KeyValueStorage, fn: (matches: MatchTable) => T) =>
  withStoredTable<MatchTable, T>(storage, MOCK_MATCHES_KEY, fn);

export function storeStartedMatch(
  storage: KeyValueStorage,
  started: MatchStartedPayload,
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

type Decision =
  | {
      kind: 'accepted';
      ack: MoveAcceptedPayload;
      replayed: boolean;
      ended: GameEndedPayload | null;
      /** An open draw offer that this move made void (FR-17, UC-09 A2). */
      expiredOffer?: DrawOfferPayload;
    }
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

    const capture = getPiece(board, input.to);
    const next = setPiece(setPiece(board, input.from, null), input.to, piece);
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
    match.lastMove = { from: { ...input.from }, to: { ...input.to } };

    const ack: MoveAcceptedPayload = {
      matchId: match.matchId,
      moveId: input.moveId,
      ply: Object.keys(match.moves).length + 1,
      version: match.version,
      actorType: 'HUMAN',
      side,
      from: { ...input.from },
      to: { ...input.to },
      capture: capture && { ...capture },
      turn,
      checkState,
      fen: match.fen,
      stateHash: stateHash(position),
      clocks: { ...clocks },
      committedAt: new Date(at).toISOString(),
    };
    match.moves[input.moveId] = ack;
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
    return { kind: 'accepted', ack, replayed: false, ended, expiredOffer };
  }

  return {
    async joinMatch(matchId, afterPly = 0) {
      await delay(opts.latencyMs);
      const guest = requireGuest();
      const { result, ended } = await withMatches(opts.storage, (matches) => {
        const { match } = seatOf(matches, matchId, guest.guestId);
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
        const result: JoinMatchResult = { ...snapshot, history };
        return { result, ended: flagged ? gameEndedOf(match) : null };
      });
      if (ended) opts.bus.publish({ type: 'GameEnded', payload: ended });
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
      if (decision.ended) opts.bus.publish({ type: 'GameEnded', payload: decision.ended });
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
      if (ended) opts.bus.publish({ type: 'GameEnded', payload: ended });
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
      if (ended?.fresh) opts.bus.publish({ type: 'GameEnded', payload: ended.payload });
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
  };
}
