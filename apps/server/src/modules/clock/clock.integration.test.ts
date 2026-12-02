import type { PrismaClient } from '@prisma/client';
import { createInitialPosition } from '@xiangqi/rules';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hasTestDb, resetTestDatabase } from '../../test/test-db';
import { MatchRepository } from '../match/match.repository';
import { MatchService } from '../match/match.service';
import { ClockService } from './clock.service';

const start = new Date('2026-12-02T10:00:00.000Z');

describe.skipIf(!hasTestDb)('Clock transactions (PostgreSQL)', () => {
  let db: PrismaClient;
  beforeAll(async () => {
    db = await resetTestDatabase();
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  async function fixture() {
    const guests = await Promise.all(
      [0, 1].map(() =>
        db.guestSession.create({
          data: {
            reconnectTokenHash: randomBytes(32).toString('hex'),
            lastSeenAt: start,
            expiresAt: new Date(start.getTime() + 86400000),
          },
        }),
      ),
    );
    const match = await db.match.create({
      data: {
        mode: 'PVP',
        redGuestId: guests[0].guestId,
        blackGuestId: guests[1].guestId,
        timeControl: { initialMinutes: 5, incrementSeconds: 5 },
        snapshot: { ...createInitialPosition() },
        clocks: { redMs: 1000, blackMs: 300000, turnStartedAt: start.toISOString() },
      },
    });
    const clock = new ClockService();
    const now = vi.spyOn(clock, 'now').mockReturnValue(new Date(start.getTime() + 1000));
    const repository = new MatchRepository(db, clock);
    const service = new MatchService(repository, clock);
    const published = vi.fn();
    service.timeoutEvents.on('timeout', published);
    const request = {
      matchId: match.matchId,
      moveId: randomUUID(),
      version: 0,
      from: { file: 0, rank: 3 },
      to: { file: 0, rank: 4 },
    };
    return { match, service, repository, now, published, request };
  }

  it('recovers a persisted running match, ends once without a move, and ignores old checks after finish', async () => {
    const { match, service, repository, published } = await fixture();
    expect(await repository.runningMatches()).toContainEqual({ matchId: match.matchId });
    await Promise.all([service.checkTimeout(match.matchId), service.checkTimeout(match.matchId)]);
    await service.checkTimeout(match.matchId);
    expect(published).toHaveBeenCalledTimes(1);
    expect(published.mock.calls[0][0]).toMatchObject({
      version: 1,
      winner: 'BLACK',
      endReason: 'TIMEOUT',
      clocks: { redMs: 0, blackMs: 300000 },
    });
    expect(await db.match.findUniqueOrThrow({ where: { matchId: match.matchId } })).toMatchObject({
      version: 1,
      status: 'FINISHED',
      winner: 'BLACK',
      endReason: 'TIMEOUT',
    });
    expect(await db.move.count({ where: { matchId: match.matchId } })).toBe(0);
    expect(await repository.runningMatches()).not.toContainEqual({ matchId: match.matchId });
  });

  it.each([false, true])(
    'serializes move/timeout/snapshot at the deadline (timeout queued first=%s)',
    async (timeoutFirst) => {
      const { match, service, published, request } = await fixture();
      const move = () => service.submitMove(match.redGuestId!, request);
      const timeout = () => service.checkTimeout(match.matchId);
      const operations = timeoutFirst ? [timeout(), move()] : [move(), timeout()];
      const results = await Promise.allSettled([
        ...operations,
        service.getSnapshot(match.blackGuestId!, match.matchId),
      ]);
      expect(results[timeoutFirst ? 1 : 0]).toMatchObject({
        status: 'rejected',
        reason: { code: 'GAME_FINISHED' },
      });
      expect(results[2]).toMatchObject({
        status: 'fulfilled',
        value: { version: 1, status: 'FINISHED', clocks: { redMs: 0, blackMs: 300000 } },
      });
      expect(published).toHaveBeenCalledTimes(1);
      expect(await db.move.count({ where: { matchId: match.matchId } })).toBe(0);
      expect(
        (await db.match.findUniqueOrThrow({ where: { matchId: match.matchId } })).version,
      ).toBe(1);
    },
  );

  it('ignores an old turn deadline, charges the new turn, and replays the persisted move without another increment', async () => {
    const { match, service, request, now, published } = await fixture();
    now.mockReturnValue(new Date(start.getTime() + 999));
    const first = await service.submitMove(match.redGuestId!, request);
    expect(first.payload.clocks).toEqual({ redMs: 5001, blackMs: 300000 });
    now.mockReturnValue(new Date(start.getTime() + 1000));
    await service.checkTimeout(match.matchId);
    const snapshot = await service.getSnapshot(match.redGuestId!, match.matchId);
    expect(snapshot).toMatchObject({
      version: 1,
      status: 'IN_PROGRESS',
      clocks: { redMs: 5001, blackMs: 299999 },
    });
    expect(published).not.toHaveBeenCalled();
    expect(await service.submitMove(match.redGuestId!, request)).toEqual({
      ...first,
      replayed: true,
    });
    now.mockReturnValue(new Date(start.getTime() + 300999));
    await service.checkTimeout(match.matchId);
    expect(published).toHaveBeenCalledTimes(1);
    expect(published.mock.calls[0][0]).toMatchObject({
      version: 2,
      winner: 'RED',
      clocks: { redMs: 5001, blackMs: 0 },
    });
    expect(await service.submitMove(match.redGuestId!, request)).toEqual({
      ...first,
      replayed: true,
    });
    expect(await db.move.count({ where: { matchId: match.matchId } })).toBe(1);
  });
});
