import type { ReplayView } from '@xiangqi/shared';
import { apiFetch } from '../lib/api';
import { isMockEnabled } from './index';

/** Match replay (US-36). Rejects with ApiRequestError like the other services. */
export interface ReplayService {
  /** The whole finished match in one request; stepping happens on the client. */
  get(matchId: string): Promise<ReplayView>;
}

const realReplay: ReplayService = {
  get: (matchId) => apiFetch(`/matches/${encodeURIComponent(matchId)}/replay`),
};

let current: Promise<ReplayService> | null = null;

/** Real REST client, or the in-browser mock when VITE_USE_MOCK is on (loaded only then). */
export function loadReplayService(): Promise<ReplayService> {
  current ??= isMockEnabled()
    ? import('./mock/replay').then((m) => m.createMockReplayService())
    : Promise.resolve(realReplay);
  return current;
}

/** Tests: install a fake; null forgets it. */
export function setReplayServiceForTests(service: ReplayService | null): void {
  current = service ? Promise.resolve(service) : null;
}
