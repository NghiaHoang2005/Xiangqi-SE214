import type { EloHistoryPageResponse, EloHistoryQuery } from '@xiangqi/shared';
import { apiFetch } from '../lib/api';
import { isMockEnabled } from './index';

/** Personal ranked Elo history (US-45). Rejects with ApiRequestError (401 ACCESS_DENIED if guest). */
export interface EloHistoryService {
  list(query: EloHistoryQuery): Promise<EloHistoryPageResponse>;
}

const realEloHistory: EloHistoryService = {
  list: (query) => {
    const search = new URLSearchParams({
      page: String(query.page),
      pageSize: String(query.pageSize),
    });
    return apiFetch(`/rating/history?${search.toString()}`);
  },
};

let current: Promise<EloHistoryService> | null = null;

/** Real REST client, or the in-browser mock when VITE_USE_MOCK is on (loaded only then). */
export function loadEloHistoryService(): Promise<EloHistoryService> {
  current ??= isMockEnabled()
    ? import('./mock/eloHistory').then((m) => m.createMockEloHistoryService())
    : Promise.resolve(realEloHistory);
  return current;
}

/** Tests: install a fake; null forgets it. */
export function setEloHistoryServiceForTests(service: EloHistoryService | null): void {
  current = service ? Promise.resolve(service) : null;
}
