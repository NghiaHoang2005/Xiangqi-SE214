/**
 * Match replay — US-36 (SCRUM-97), UC-12, FR-24. REST: `GET /api/matches/:matchId/replay`,
 * see docs/api-replay.md.
 *
 * One request returns the whole finished match; the client rebuilds every position from the
 * initial FEN and the move list, so stepping through the replay never calls the server.
 */
import type { Piece, Square } from './board';
import type { AiDifficulty, GameMode, Side, TimeControl } from './constants';
import type { ClockState, MatchResult } from './match';

export interface ReplayPlayer {
  kind: 'HUMAN' | 'AI';
  /** Nickname, or the AI name; null for a guest who never set one. */
  name: string | null;
  /** Elo before the match; null outside ranked (FR-40). */
  rating: number | null;
  /** Elo change from this match; null outside ranked (FR-40). */
  eloDelta: number | null;
  aiDifficulty: AiDifficulty | null;
}

export interface ReplayMove {
  /** 1 for the first move. */
  ply: number;
  side: Side;
  from: Square;
  to: Square;
  capture: Piece | null;
  /** Both clocks right after this move, increment included. */
  clocks: ClockState;
  /** Time since the match started, ms. */
  atMs: number;
}

export interface ReplayView {
  matchId: string;
  /** Short code shown in the title, e.g. "M-9821". */
  code: string;
  mode: GameMode;
  timeControl: TimeControl;
  /** The caller's side: the board is shown from it. */
  mySide: Side;
  players: Record<Side, ReplayPlayer>;
  result: MatchResult;
  /** Name of the opening, when the server recognises it. */
  opening: string | null;
  /** FEN before the first move. */
  initialFen: string;
  moves: ReplayMove[];
  /** ISO 8601. */
  startedAt: string;
  /** ISO 8601. */
  endedAt: string;
}
