import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaService } from '../../database/prisma.service';
import { hasTestDb, resetTestDatabase } from '../../test/test-db';
import { LeaderboardController } from './leaderboard.controller';

describe.skipIf(!hasTestDb)('Public leaderboard (PostgreSQL)', () => {
  let db: PrismaClient;
  beforeAll(async () => {
    db = await resetTestDatabase();
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it('keeps global ranks and podium when filters apply and omits private data', async () => {
    const leaderboard = new LeaderboardController(db as PrismaService);
    expect(await leaderboard.list({})).toMatchObject({ items: [], podium: [], total: 0 });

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
          emailNormalized: 'd@private.test',
          passwordHash: 'secret',
        },
      ],
    });
    const first = await leaderboard.list({ pageSize: '2' });
    expect(first.items.map(({ nickname }) => nickname)).toEqual(['Earlier', 'Later']);
    expect(first.podium.map(({ rank }) => rank)).toEqual([1, 2, 3]);
    expect(first.total).toBe(4);
    const filtered = await leaderboard.list({ q: 'FEWER', tier: 'INTERMEDIATE' });
    expect(filtered.items).toMatchObject([{ rank: 3, nickname: 'FewerWins', matchesPlayed: 3 }]);
    expect(filtered.podium).toEqual(first.podium);
    const second = await leaderboard.list({ page: '2', pageSize: '2' });
    expect(JSON.stringify(second)).not.toMatch(/private\.test|password|secret|token/i);
  });
});
