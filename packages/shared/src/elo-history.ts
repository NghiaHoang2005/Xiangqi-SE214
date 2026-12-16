import type { Side } from './constants';
import type { EndReason } from './domain';

/**
 * Personal ranked Elo history (US-45 / SCRUM-220, UC-20, FR-39).
 * REST under `/api/rating/history`, documented in docs/api-elo-history.md.
 * Requires a signed-in account cookie; unauthenticated callers get 401 ACCESS_DENIED (UC-20 A2).
 */

export const ELO_HISTORY_PAGE_SIZE_DEFAULT = 10;
export const ELO_HISTORY_PAGE_SIZE_MAX = 50;

export type EloOutcome = 'WIN' | 'DRAW' | 'LOSS';

export interface EloHistoryItem {
  matchId: string;
  /** Short match code, e.g. "M-9821". */
  code: string;
  opponentName: string;
  opponentElo: number;
  mySide: Side;
  outcome: EloOutcome;
  endReason: EndReason;
  eloBefore: number;
  eloAfter: number;
  /** Signed rating change (`eloAfter - eloBefore`). */
  eloDelta: number;
  endedAt: string;
}

export interface EloHistorySummary {
  nickname: string;
  elo: number;
  peakElo: number;
  lowestElo: number;
  totalRanked: number;
  wins: number;
  draws: number;
  losses: number;
  winRate: number;
  netDelta: number;
}

export interface EloHistoryQuery {
  page: number;
  pageSize: number;
}

export interface EloHistoryPageResponse {
  summary: EloHistorySummary;
  items: EloHistoryItem[];
  page: number;
  pageSize: number;
  total: number;
}
