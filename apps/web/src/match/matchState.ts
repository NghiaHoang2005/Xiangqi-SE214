import { createInitialPosition, type Board, type Position } from '@xiangqi/rules';
import type {
  CheckState,
  ClockState,
  GameEndedPayload,
  GameMode,
  JoinMatchResult,
  LastMove,
  MatchAi,
  MatchPlayer,
  MatchResult,
  MatchSnapshot,
  MatchStatus,
  MoveAcceptedPayload,
  Piece,
  PieceType,
  PlayerRatingChange,
  Side,
  TimeControl,
} from '@xiangqi/shared';
import { positionFromServer } from './clientRules';

export interface MatchState {
  matchId: string;
  mode: GameMode;
  version: number;
  status: MatchStatus;
  timeControl: TimeControl;
  players: Record<Side, MatchPlayer>;
  position: Position;
  checkState: CheckState;
  lastMove: LastMove | null;
  /** True when lastMove came from a live MoveAccepted, so the board may animate it. */
  lastMoveIsLive: boolean;
  ply: number;
  clocks: ClockState;
  result: MatchResult | null;
  /** Committed moves from ply 1 without gaps; its length is the next JoinMatch afterPly. */
  history: MoveAcceptedPayload[];
  /** PVE only. */
  ai: MatchAi | null;
  /** Ranked only: settled Elo changes for both sides (UC-19). */
  ratingChanges: Record<Side, PlayerRatingChange> | null;
}

export type MoveUpdate =
  | { kind: 'applied'; state: MatchState }
  /** Already applied (the Ack and the broadcast both arrive) or for another match. */
  | { kind: 'ignored' }
  /** The local board would not match the server's hash; reload the snapshot (NFR-06). */
  | { kind: 'resync' };

/** Null when the snapshot's board cannot be read. */
export function stateFromSnapshot(snapshot: MatchSnapshot): MatchState | null {
  const { position } = positionFromServer(snapshot);
  if (!position) return null;
  return {
    matchId: snapshot.matchId,
    mode: snapshot.mode,
    version: snapshot.version,
    status: snapshot.status,
    timeControl: snapshot.timeControl,
    players: snapshot.players,
    position,
    checkState: snapshot.checkState,
    lastMove: snapshot.lastMove,
    lastMoveIsLive: false,
    ply: snapshot.ply,
    clocks: snapshot.clocks,
    result: snapshot.result,
    history: [],
    ai: snapshot.ai ?? null,
    ratingChanges: snapshot.ratingChanges ?? null,
  };
}

/**
 * Merges moves by ply, keeping only the gap-free run from ply 1 up to `maxPly`, so a move whose
 * predecessors are missing waits for the next catch-up instead of corrupting the cursor.
 */
export function mergeHistory(
  known: readonly MoveAcceptedPayload[],
  incoming: readonly MoveAcceptedPayload[],
  maxPly = Infinity,
): MoveAcceptedPayload[] {
  const byPly = new Map<number, MoveAcceptedPayload>();
  for (const move of [...known, ...incoming]) {
    if (move.ply <= maxPly && !byPly.has(move.ply)) byPly.set(move.ply, move);
  }
  const merged: MoveAcceptedPayload[] = [];
  for (let ply = 1; byPly.has(ply); ply++) merged.push(byPly.get(ply)!);
  return merged;
}

export type SnapshotUpdate =
  | { kind: 'replaced'; state: MatchState }
  /** Older than the board on screen (a live move overtook it); only its history was used. */
  | { kind: 'kept'; state: MatchState }
  | { kind: 'unreadable' };

/**
 * Applies a JoinMatch result or a rejection snapshot (US-29): the snapshot replaces board,
 * version and clocks, and its catch-up history is merged rather than replayed.
 */
export function applySnapshot(
  current: MatchState | null,
  snapshot: MatchSnapshot & Partial<Pick<JoinMatchResult, 'history'>>,
): SnapshotUpdate {
  const incoming = snapshot.history ?? [];
  const known = current?.matchId === snapshot.matchId ? current.history : [];
  if (current && !shouldReplaceWith(current, snapshot)) {
    return {
      kind: 'kept',
      state: { ...current, history: mergeHistory(known, incoming, current.ply) },
    };
  }
  const next = stateFromSnapshot(snapshot);
  if (!next) return { kind: 'unreadable' };
  return { kind: 'replaced', state: { ...next, history: mergeHistory(known, incoming, next.ply) } };
}

/** A snapshot never rolls the board back past a move this client already applied. */
export function shouldReplaceWith(current: MatchState | null, snapshot: MatchSnapshot): boolean {
  return (
    current === null || current.matchId !== snapshot.matchId || snapshot.version >= current.version
  );
}

/**
 * Applies a MoveAccepted (broadcast or Ack). Only a higher version is applied, so the two may
 * arrive in either order; a version gap is fine because `fen` is the whole board.
 */
export function applyMoveAccepted(state: MatchState, move: MoveAcceptedPayload): MoveUpdate {
  if (move.matchId !== state.matchId || move.version <= state.version) return { kind: 'ignored' };
  const { position, inSync } = positionFromServer(move);
  if (!position || !inSync) return { kind: 'resync' };
  return {
    kind: 'applied',
    state: {
      ...state,
      history: mergeHistory(state.history, [move]),
      version: move.version,
      position,
      checkState: move.checkState,
      lastMove: { from: move.from, to: move.to },
      lastMoveIsLive: true,
      ply: move.ply,
      clocks: move.clocks,
    },
  };
}

export function applyGameEnded(state: MatchState, end: GameEndedPayload): MatchState {
  if (end.matchId !== state.matchId || state.status === 'FINISHED') return state;
  return {
    ...state,
    version: Math.max(state.version, end.version),
    status: 'FINISHED',
    result: { winner: end.winner, endReason: end.endReason },
    clocks: end.clocks,
  };
}

/** UC-07: derived from the state, so a reload during the AI turn still shows it. */
export function isAiTurn(state: MatchState): boolean {
  return state.status === 'IN_PROGRESS' && state.ai?.side === state.position.turn;
}

export function sideOf(state: MatchState, guestId: string | undefined): Side | null {
  if (state.players.RED.guestId === guestId) return 'RED';
  if (state.players.BLACK.guestId === guestId) return 'BLACK';
  return null;
}

const PIECE_ORDER: readonly PieceType[] = [
  'CHARIOT',
  'HORSE',
  'CANNON',
  'ELEPHANT',
  'ADVISOR',
  'SOLDIER',
  'GENERAL',
];

function countByType(board: Board, side: Side): Map<PieceType, number> {
  const counts = new Map<PieceType, number>();
  for (const piece of board) {
    if (piece?.side === side) counts.set(piece.type, (counts.get(piece.type) ?? 0) + 1);
  }
  return counts;
}

/**
 * The `side` pieces missing from the board, i.e. what the opponent has captured. Derived from
 * the board rather than from MoveAccepted.capture, so it is also right after a reload.
 */
export function missingPieces(board: Board, side: Side): Piece[] {
  const start = countByType(createInitialPosition().board, side);
  const now = countByType(board, side);
  return PIECE_ORDER.flatMap((type) =>
    Array.from(
      { length: Math.max(0, (start.get(type) ?? 0) - (now.get(type) ?? 0)) },
      (): Piece => ({ side, type }),
    ),
  );
}
