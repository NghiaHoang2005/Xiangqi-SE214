import { ErrorCode } from '@xiangqi/shared';
import { describe, expect, it } from 'vitest';
import { MOCK_ACCOUNTS_KEY, MOCK_AUTH_KEY } from './account';
import { createMockLeaderboardService, MOCK_EMPTY_LEADERBOARD_KEY } from './leaderboard';
import { createMemoryStorage, writeJson } from './util';

describe('mock LeaderboardService (US-44)', () => {
  it('orders by elo DESC, wins DESC, achievedAt ASC and keeps podium stable across pages', async () => {
    const svc = createMockLeaderboardService({
      storage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      latencyMs: 0,
    });
    const page1 = await svc.list({ page: 1, pageSize: 10, tier: 'ALL' });
    const page2 = await svc.list({ page: 2, pageSize: 10, tier: 'ALL' });

    expect(page1.podium.map((e) => e.rank)).toEqual([1, 2, 3]);
    expect(page2.podium).toEqual(page1.podium);
    expect(page1.items.map((e) => e.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    // Tie-breaker check: VuHuyCuong and DoanNghia both have 2140 Elo & 158 wins; VuHuyCuong achieved earlier.
    const tied = page1.items.filter((e) => e.elo === 2140);
    expect(tied.map((e) => e.nickname)).toEqual(['VuHuyCuong', 'DoanNghia']);
    expect(page2.items.length).toBe(10);
    expect(page1.total).toBe(24);
    expect(page1.me).toBeNull();
  });

  it('filters by tier and nickname substring', async () => {
    const svc = createMockLeaderboardService({
      storage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      latencyMs: 0,
    });
    const grandmasters = await svc.list({ page: 1, pageSize: 10, tier: 'GRANDMASTER' });
    expect(grandmasters.items.every((e) => e.tier === 'GRANDMASTER')).toBe(true);
    expect(grandmasters.total).toBe(4);

    const searched = await svc.list({ page: 1, pageSize: 10, tier: 'ALL', q: 'huynh' });
    expect(searched.items.map((e) => e.nickname)).toEqual(['LaiLyHuynh']);
  });

  it('populates `me` when signed in without ever exposing email or token (BR-33)', async () => {
    const storage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    const now = 1_765_000_000_000;
    writeJson(storage, MOCK_ACCOUNTS_KEY, {
      'kysu@example.com': {
        accountId: 'acc-1',
        email: 'kysu@example.com',
        elo: 1520,
        salt: 's',
        hash: 'h',
      },
    });
    writeJson(storage, MOCK_AUTH_KEY, { email: 'kysu@example.com', expiresAt: now + 60_000 });

    const svc = createMockLeaderboardService({
      storage,
      sessionStorage,
      latencyMs: 0,
      now: () => now,
    });
    const res = await svc.list({ page: 1, pageSize: 10, tier: 'ALL' });
    expect(res.me).not.toBeNull();
    expect(res.me?.nickname).toBe('kysu');
    expect(res.me?.elo).toBe(1520);
    // BR-33 / AC-28: no email or token anywhere in the payload.
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('@');
    expect(serialized).not.toContain('token');
  });

  it('supports empty state and rejects invalid tier filters', async () => {
    const storage = createMemoryStorage();
    storage.setItem(MOCK_EMPTY_LEADERBOARD_KEY, '1');
    const svc = createMockLeaderboardService({
      storage,
      sessionStorage: createMemoryStorage(),
      latencyMs: 0,
    });

    const empty = await svc.list({ page: 1, pageSize: 10, tier: 'ALL' });
    expect(empty.items).toEqual([]);
    expect(empty.podium).toEqual([]);
    expect(empty.total).toBe(0);

    await expect(
      svc.list({ page: 1, pageSize: 10, tier: 'INVALID' as never }),
    ).rejects.toMatchObject({
      error: { code: ErrorCode.VALIDATION_FAILED },
    });
  });
});
