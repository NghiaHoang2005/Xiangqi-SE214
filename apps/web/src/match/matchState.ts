import { createInitialPosition, type Board, type Position } from '@xiangqi/rules';
import type {
  CheckState,
  ClockState,
  GameEndedPayload,
  GameMode,
  LastMove,
  MatchPlayer,
  MatchResult,
  MatchSnapshot,
  MatchStatus,
  MoveAcceptedPayload,
  Piece,
  PieceType,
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
  /** Null after a reload into a running match: the snapshot carries no move count. */
  ply: number | null;
  clocks: ClockState;
  result: MatchResult | null;
}

export type MoveUpdate =
  | { kind: 'applied'; state: MatchState }
  /** Already applied (the Ack and the broadcast both arrive) or for another match. */
  | { kind: 'ignored' }
  /** The local board would not match the server's hash; reload the snapshot (NFR-06). */
  | { kind: 'resync' };

/**
 * Null when the snapshot's board cannot be read. `current` keeps the move count when the
 * snapshot is at the same version, e.g. the one a move rejection carries.
 */
export function stateFromSnapshot(
  snapshot: MatchSnapshot,
  current: MatchState | null = null,
): MatchState | null {
  const { position } = positionFromServer(snapshot);
  if (!position) return null;
  const sameVersion = current?.matchId === snapshot.matchId && current.version === snapshot.version;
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
    ply: sameVersion ? current.ply : snapshot.lastMove ? null : 0,
    clocks: snapshot.clocks,
    result: snapshot.result,
  };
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
