import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaService } from '../../database/prisma.service';
import { hasTestDb, resetTestDatabase } from '../../test/test-db';
import { LeaderboardRepository } from './leaderboard.repository';
import { LeaderboardService, parseLeaderboardQuery } from './leaderboard.service';

describe.skipIf(!hasTestDb)('Public leaderboard (PostgreSQL)', () => {
  let db: PrismaClient;
  let leaderboard: LeaderboardService;
  const list = (query: Record<string, unknown>, accountId: string | null = null) =>
    leaderboard.page(parseLeaderboardQuery(query), accountId);

  beforeAll(async () => {
    db = await resetTestDatabase();
    leaderboard = new LeaderboardService(new LeaderboardRepository(db as PrismaService));
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it('keeps global ranks and podium when filters apply and omits private data', async () => {
    expect(await list({})).toMatchObject({ items: [], podium: [], me: null, total: 0 });

    await db.account.createMany({
      data: [
        {
          nickname: 'Earlier',
          elo: 1600,
          rankedWins: 4,
          eloAchievedAt: new Date('2026-11-01'),
          emailNormalized: 'a@private.test',
          passwordHash: 'secret',
        },
        {
          nickname: 'Later',
          elo: 1600,
          rankedWins: 4,
          eloAchievedAt: new Date('2026-11-02'),
          emailNormalized: 'b@private.test',
          passwordHash: 'secret',
        },
        {
          nickname: 'FewerWins',
          elo: 1600,
          rankedWins: 3,
          eloAchievedAt: new Date('2026-10-15'),
          emailNormalized: 'c@private.test',
          passwordHash: 'secret',
        },
        {
          nickname: 'd@private.test',
          elo: 1200,
          rankedLosses: 1,
          emailNormalized: 'd@private.test',
          passwordHash: 'secret',
        },
        {
          nickname: 'NeverRanked',
          elo: 1700,
          emailNormalized: 'e@private.test',
          passwordHash: 'secret',
        },
      ],
    });
    const first = await list({ pageSize: '2' });
    expect(first.items.map(({ nickname }) => nickname)).toEqual(['Earlier', 'Later']);
    expect(first.podium.map(({ rank }) => rank)).toEqual([1, 2, 3]);
    expect(first.total).toBe(4);
    const filtered = await list({ q: 'FEWER', tier: 'INTERMEDIATE' });
    expect(filtered.items).toMatchObject([{ rank: 3, nickname: 'FewerWins', matchesPlayed: 3 }]);
    expect(filtered.podium).toEqual(first.podium);
    const second = await list({ page: '2', pageSize: '2' });
    expect(second.items).toMatchObject([{ rank: 3 }, { rank: 4, nickname: 'Kỳ thủ' }]);
    expect(JSON.stringify(second)).not.toMatch(/private\.test|password|secret|token/i);
  });

  it('fills `me` for a ranked signed-in account and leaves it null otherwise', async () => {
    const ids = Object.fromEntries(
      (await db.account.findMany({ select: { accountId: true, nickname: true } })).map((a) => [
        a.nickname,
        a.accountId,
      ]),
    );
    const mine = await list({ pageSize: '1' }, ids.FewerWins);
    expect(mine.items).toMatchObject([{ rank: 1 }]);
    expect(mine.me).toMatchObject({ rank: 3, nickname: 'FewerWins', tier: 'INTERMEDIATE' });
    expect((await list({}, ids.NeverRanked)).me).toBeNull();
    expect((await list({}, '00000000-0000-4000-8000-000000000000')).me).toBeNull();
  });

  it('lists only the global top 100 but keeps the real rank in `me`', async () => {
    await db.account.createMany({
      data: Array.from({ length: 105 }, (_, i) => ({
        nickname: `Bulk${i}`,
        elo: 2000 - i,
        rankedWins: 1,
        emailNormalized: `bulk${i}@private.test`,
        passwordHash: 'secret',
      })),
    });
    const last = await db.account.findFirstOrThrow({ where: { nickname: 'Bulk104' } });
    const top = await list({ page: '2', pageSize: '50' }, last.accountId);
    expect(top.total).toBe(100);
    expect(top.items.at(-1)?.rank).toBe(100);
    expect(top.me).toMatchObject({ rank: 105, nickname: 'Bulk104' });
    expect((await list({ page: '3', pageSize: '50' })).items).toEqual([]);
    // Filters apply within the top 100: everyone at 1600 Elo or below now ranks past 100.
    expect(await list({ tier: 'INTERMEDIATE' })).toMatchObject({ items: [], total: 0 });
    expect((await list({ q: 'bulk10' })).items.map(({ nickname }) => nickname)).toEqual(['Bulk10']);
  });
});
