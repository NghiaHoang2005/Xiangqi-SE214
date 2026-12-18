import type { LeaderboardPageResponse, LeaderboardQuery } from '@xiangqi/shared';
import { apiFetch } from '../lib/api';
import { isMockEnabled } from './index';

/** Public Elo leaderboard (US-44). Rejects with ApiRequestError like the other services. */
export interface LeaderboardService {
  list(query: LeaderboardQuery): Promise<LeaderboardPageResponse>;
}

function params(query: LeaderboardQuery): string {
  const search = new URLSearchParams();
  search.set('page', String(query.page));
  search.set('pageSize', String(query.pageSize));
  if (query.tier !== 'ALL') search.set('tier', query.tier);
  if (query.q?.trim()) search.set('q', query.q.trim());
  return search.toString();
}

const realLeaderboard: LeaderboardService = {
  list: (query) => apiFetch(`/leaderboard?${params(query)}`),
};

let current: Promise<LeaderboardService> | null = null;

/** Real REST client, or the in-browser mock when VITE_USE_MOCK is on (loaded only then). */
export function loadLeaderboardService(): Promise<LeaderboardService> {
  current ??= isMockEnabled()
    ? import('./mock/leaderboard').then((m) => m.createMockLeaderboardService())
    : Promise.resolve(realLeaderboard);
  return current;
}

/** Tests: install a fake; null forgets it. */
export function setLeaderboardServiceForTests(service: LeaderboardService | null): void {
  current = service ? Promise.resolve(service) : null;
}
