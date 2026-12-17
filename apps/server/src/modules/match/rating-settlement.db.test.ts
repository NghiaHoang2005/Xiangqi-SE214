import type { PrismaClient } from '@prisma/client';
import { createInitialPosition } from '@xiangqi/rules';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hasTestDb, resetTestDatabase } from '../../test/test-db';
import { ClockService } from '../clock/clock.service';
import { MatchRepository } from './match.repository';
import { MatchService } from './match.service';

describe.skipIf(!hasTestDb)('Ranked Elo settlement (PostgreSQL)', () => {
  let db: PrismaClient;
  beforeAll(async () => {
    db = await resetTestDatabase();
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it.each([
    ['RED', 1216, 1184],
    [null, 1200, 1200],
  ] as const)(
    'settles winner %s only once under concurrent finalization',
    async (winner, redAfter, blackAfter) => {
      const [red, black] = await Promise.all(
        [1, 2].map(() =>
          db.account.create({
            data: { emailNormalized: `${randomUUID()}@example.test`, passwordHash: 'test-hash' },
          }),
        ),
      );
      const clock = new ClockService();
      const now = new Date('2026-12-16T09:00:00Z');
      vi.spyOn(clock, 'now').mockReturnValue(now);
      const match = await db.match.create({
        data: {
          mode: 'PVP_RANKED',
          redAccountId: red.accountId,
          blackAccountId: black.accountId,
          timeControl: { initialMinutes: 5, incrementSeconds: 5 },
          snapshot: { ...createInitialPosition() },
          clocks: { redMs: 300000, blackMs: 300000, turnStartedAt: now.toISOString() },
        },
      });
      const service = new MatchService(new MatchRepository(db, clock), clock);
      const publish = vi.fn();
      service.endEvents.on('ended', publish);
      const end = { winner, endReason: winner ? 'RESIGN' : 'DRAW_AGREEMENT' } as const;
      const results = await Promise.all([
        service.finalizeMatch(match.matchId, end),
        service.finalizeMatch(match.matchId, end),
      ]);
      expect(results.filter((result) => result.finalized)).toHaveLength(1);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          ratingUpdate: expect.objectContaining({
            players: {
              RED: {
                accountId: red.accountId,
                ratingBefore: 1200,
                ratingAfter: redAfter,
                delta: redAfter - 1200,
              },
              BLACK: {
                accountId: black.accountId,
                ratingBefore: 1200,
                ratingAfter: blackAfter,
                delta: blackAfter - 1200,
              },
            },
          }),
        }),
      );
      expect(await db.ratingSettlement.count({ where: { matchId: match.matchId } })).toBe(1);
      expect(await db.account.findUnique({ where: { accountId: red.accountId } })).toMatchObject({
        elo: redAfter,
        rankedWins: winner ? 1 : 0,
        rankedDraws: winner ? 0 : 1,
      });
      expect(await db.account.findUnique({ where: { accountId: black.accountId } })).toMatchObject({
        elo: blackAfter,
        rankedLosses: winner ? 1 : 0,
        rankedDraws: winner ? 0 : 1,
      });
    },
  );
  it('still ends a ranked match whose account was deleted, without settling Elo', async () => {
    const [red, black] = await Promise.all(
      [1, 2].map(() =>
        db.account.create({
          data: { emailNormalized: `${randomUUID()}@example.test`, passwordHash: 'test-hash' },
        }),
      ),
    );
    const clock = new ClockService();
    const now = new Date('2026-12-16T09:00:00Z');
    vi.spyOn(clock, 'now').mockReturnValue(now);
    const match = await db.match.create({
      data: {
        mode: 'PVP_RANKED',
        redAccountId: red.accountId,
        blackAccountId: black.accountId,
        timeControl: { initialMinutes: 5, incrementSeconds: 5 },
        snapshot: { ...createInitialPosition() },
        clocks: { redMs: 300000, blackMs: 300000, turnStartedAt: now.toISOString() },
      },
    });
    // ON DELETE SET NULL clears match.black_account_id.
    await db.account.delete({ where: { accountId: black.accountId } });
    const service = new MatchService(new MatchRepository(db, clock), clock);
    const publish = vi.fn();
    service.endEvents.on('ended', publish);

    const result = await service.finalizeMatch(match.matchId, {
      winner: 'RED',
      endReason: 'RESIGN',
    });

    expect(result.finalized).toBe(true);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0]).not.toHaveProperty('ratingUpdate');
    expect(await db.match.findUnique({ where: { matchId: match.matchId } })).toMatchObject({
      status: 'FINISHED',
      winner: 'RED',
    });
    expect(await db.ratingSettlement.count({ where: { matchId: match.matchId } })).toBe(0);
    expect(await db.account.findUnique({ where: { accountId: red.accountId } })).toMatchObject({
      elo: 1200,
      rankedWins: 0,
    });
  });
});
