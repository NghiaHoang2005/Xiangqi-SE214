import type { AiDifficulty, GameMode, Side, TimeControl } from './constants';
import type { EndReason } from './domain';

/**
 * Match history of the current guest session or account (US-35, UC-11, FR-23).
 * REST, documented in docs/api-history.md. Matches older than DATA_RETENTION_DAYS are gone.
 */

export const HISTORY_MODE_FILTERS = ['ALL', 'PVP_RANKED', 'PVP', 'PVE'] as const;
export type HistoryModeFilter = (typeof HISTORY_MODE_FILTERS)[number];

export const HISTORY_OUTCOMES = ['WIN', 'DRAW', 'LOSS'] as const;
export type HistoryOutcome = (typeof HISTORY_OUTCOMES)[number];
export type HistoryOutcomeFilter = HistoryOutcome | 'ALL';

/** Only these two windows; 30 is the whole retention period (CFG-07). */
export const HISTORY_RANGE_DAYS = [7, 30] as const;
export type HistoryRangeDays = (typeof HISTORY_RANGE_DAYS)[number];

export const HISTORY_PAGE_SIZE_MAX = 50;

/** `GET /api/history` query. `q` matches the opponent nickname or the match code. */
export interface HistoryQuery {
  page: number;
  pageSize: number;
  mode: HistoryModeFilter;
  outcome: HistoryOutcomeFilter;
  rangeDays: HistoryRangeDays;
  q?: string;
}

export interface HistoryOpponent {
  kind: 'HUMAN' | 'AI';
  /** Nickname, or "AI Master" for the engine. */
  name: string;
  /** Elo of a ranked opponent at the time of the match; null for guests and the AI. */
  rating: number | null;
  /** PVE only. */
  aiDifficulty: AiDifficulty | null;
  /** PVE only: rough strength shown as "Elo ~1600". */
  aiApproxRating: number | null;
}

export interface HistoryItem {
  matchId: string;
  /** Short code shown to players, e.g. "M-9821". */
  code: string;
  mode: GameMode;
  timeControl: TimeControl;
  mySide: Side;
  opponent: HistoryOpponent;
  outcome: HistoryOutcome;
  endReason: EndReason;
  /** Ranked only: rating change of this player; null otherwise. */
  eloDelta: number | null;
  plies: number;
  durationMs: number;
  startedAt: string;
  endedAt: string;
}

/** `GET /api/history` response: one page of finished matches, newest first. */
export interface HistoryPage {
  items: HistoryItem[];
  page: number;
  pageSize: number;
  /** Matches that pass the filters, over all pages. */
  total: number;
}

export interface HistoryRating {
  elo: number;
  peak: number;
  /** Display tier, e.g. "Hạng Vàng". */
  tier: string;
  level: number;
  weeklyDelta: number;
}

/** Tactical report of the current calendar month, from the player's matches. */
export interface HistoryReport {
  month: number;
  side: Side;
  /** Opening the player wins most with, e.g. "Pháo Đầu". */
  opening: string;
  winRate: number;
  /** Share of moves matching the engine's best move, 0..1; null until engine analysis exists. */
  accuracy: number | null;
}

/**
 * `GET /api/history/summary?rangeDays=` response. Separate from the list: it does not change
 * with the page or the mode/outcome/search filters, so the client fetches it once per range.
 */
export interface HistorySummary {
  rangeDays: HistoryRangeDays;
  total: number;
  wins: number;
  draws: number;
  losses: number;
  /** wins / total, 0..1; 0 when there is no match. */
  winRate: number;
  /** Change of winRate against the previous period of the same length; null without data. */
  winRateDelta: number | null;
  /** Outcomes of the last five matches, newest first (mobile "Phong độ"). */
  recentForm: HistoryOutcome[];
  /** Null for a guest without an account (Elo is ranked only, FR-40). */
  rating: HistoryRating | null;
  /** Null when the player has too few matches this month. */
  report: HistoryReport | null;
}

/** Short match code shown in lists and the replay title. */
export function matchCode(matchId: string): string {
  return `M-${matchId.replace(/-/g, '').slice(0, 4).toUpperCase()}`;
}
