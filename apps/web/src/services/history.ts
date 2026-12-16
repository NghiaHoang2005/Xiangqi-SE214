import type { HistoryPage, HistoryQuery, HistoryRangeDays, HistorySummary } from '@xiangqi/shared';
import { apiFetch } from '../lib/api';
import { isMockEnabled } from './index';

/** Filters of an export: the list query without paging. */
export type HistoryExportQuery = Omit<HistoryQuery, 'page' | 'pageSize'>;

export interface HistoryExport {
  filename: string;
  pgn: string;
}

/** Match history (US-35). Rejects with ApiRequestError like the other services. */
export interface HistoryService {
  list(query: HistoryQuery): Promise<HistoryPage>;
  summary(rangeDays: HistoryRangeDays): Promise<HistorySummary>;
  /** Fetched only when the player asks for the file. */
  exportPgn(query: HistoryExportQuery): Promise<HistoryExport>;
}

function params(query: Partial<HistoryQuery>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  return search.toString();
}

const realHistory: HistoryService = {
  list: (query) => apiFetch(`/history?${params(query)}`),
  summary: (rangeDays) => apiFetch(`/history/summary?${params({ rangeDays })}`),
  exportPgn: (query) => apiFetch(`/history/export?${params(query)}`),
};

let current: Promise<HistoryService> | null = null;

/** Real REST client, or the in-browser mock when VITE_USE_MOCK is on (loaded only then). */
export function loadHistoryService(): Promise<HistoryService> {
  current ??= isMockEnabled()
    ? import('./mock/history').then((m) => m.createMockHistoryService())
    : Promise.resolve(realHistory);
  return current;
}

/** Tests: install a fake; null forgets it. */
export function setHistoryServiceForTests(service: HistoryService | null): void {
  current = service ? Promise.resolve(service) : null;
}
