import { ErrorCode } from '@xiangqi/shared';
import { describe, expect, it } from 'vitest';
import { MOCK_ACCOUNTS_KEY, MOCK_AUTH_KEY } from './account';
import { createMockEloHistoryService, MOCK_EMPTY_ELO_HISTORY_KEY } from './eloHistory';
import { createMemoryStorage, writeJson } from './util';

describe('mock EloHistoryService (US-45 / SCRUM-220)', () => {
  it('rejects unauthenticated requests with ACCESS_DENIED (UC-20 A2)', async () => {
    const svc = createMockEloHistoryService({
      storage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      latencyMs: 0,
    });

    await expect(svc.list({ page: 1, pageSize: 10 })).rejects.toMatchObject({
      error: { code: ErrorCode.ACCESS_DENIED },
    });
  });

  it('returns consistent before/after/delta progression for the signed-in account', async () => {
    const storage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    const now = 1_765_000_000_000;
    writeJson(storage, MOCK_ACCOUNTS_KEY, {
      'player@example.com': {
        accountId: 'acc-1',
        email: 'player@example.com',
        elo: 1284,
        salt: 's',
        hash: 'h',
      },
    });
    writeJson(sessionStorage, MOCK_AUTH_KEY, {
      email: 'player@example.com',
      expiresAt: null,
    });

    const svc = createMockEloHistoryService({
      storage,
      sessionStorage,
      latencyMs: 0,
      now: () => now,
    });
    const page1 = await svc.list({ page: 1, pageSize: 10 });
    const page2 = await svc.list({ page: 2, pageSize: 10 });

    expect(page1.summary.elo).toBe(1284);
    expect(page1.summary.totalRanked).toBe(18);
    expect(page1.items.length).toBe(10);
    expect(page2.items.length).toBe(8);

    const all = [...page1.items, ...page2.items];
    expect(all[0]!.eloAfter).toBe(1284);
    for (let i = 0; i < all.length; i += 1) {
      expect(all[i]!.eloBefore + all[i]!.eloDelta).toBe(all[i]!.eloAfter);
      if (i > 0) {
        expect(all[i]!.eloAfter).toBe(all[i - 1]!.eloBefore);
      }
    }
  });

  it('supports empty ranked history state', async () => {
    const storage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    writeJson(storage, MOCK_ACCOUNTS_KEY, {
      'player@example.com': {
        accountId: 'acc-1',
        email: 'player@example.com',
        elo: 1200,
        salt: 's',
        hash: 'h',
      },
    });
    writeJson(sessionStorage, MOCK_AUTH_KEY, { email: 'player@example.com', expiresAt: null });
    storage.setItem(MOCK_EMPTY_ELO_HISTORY_KEY, '1');

    const svc = createMockEloHistoryService({ storage, sessionStorage, latencyMs: 0 });
    const res = await svc.list({ page: 1, pageSize: 10 });
    expect(res.items).toEqual([]);
    expect(res.summary.totalRanked).toBe(0);
    expect(res.summary.elo).toBe(1200);
  });
});
