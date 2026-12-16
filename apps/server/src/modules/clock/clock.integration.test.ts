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
    service.endEvents.on('ended', published);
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
    const { match, service, published } = await fixture();
    expect(await service.expiredMatchIds()).toContain(match.matchId);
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
    expect(await service.expiredMatchIds()).not.toContain(match.matchId);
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
  it.each([
    'CHECKMATE',
    'STALEMATE',
    'RESIGN',
    'DRAW_AGREEMENT',
    'TIMEOUT',
    'DISCONNECT_FORFEIT',
  ] as const)(
    'stores %s once under competing finalizers and rejects subsequent moves',
    async (endReason) => {
      const { match, service, now, published, request } = await fixture();
      now.mockReturnValue(new Date(start.getTime() + 250));
      const competingClock = new ClockService();
      vi.spyOn(competingClock, 'now').mockReturnValue(new Date(start.getTime() + 250));
      const competitor = new MatchService(new MatchRepository(db, competingClock), competingClock);
      competitor.endEvents.on('ended', published);
      const end = { winner: endReason === 'DRAW_AGREEMENT' ? null : ('BLACK' as const), endReason };
      const results = await Promise.all([
        service.finalizeMatch(match.matchId, end),
        competitor.finalizeMatch(match.matchId, end),
      ]);
      expect(results.filter((result) => result.finalized)).toHaveLength(1);
      expect(results[0].match).toEqual(results[1].match);
      const committed = results.find((result) => result.finalized)!.match;
      expect(committed).toMatchObject({
        status: 'FINISHED',
        version: 1,
        ...end,
        clocks: { redMs: 750, blackMs: 300000 },
        endedAt: new Date(start.getTime() + 250),
      });
      expect(published).toHaveBeenCalledTimes(1);
      expect(published.mock.calls[0][0]).toMatchObject({
        winner: committed.winner,
        endReason: committed.endReason,
      });
      expect(await service.finalizeMatch(match.matchId, end)).toEqual({
        finalized: false,
        match: committed,
      });
      await expect(service.submitMove(match.redGuestId!, request)).rejects.toMatchObject({
        code: 'GAME_FINISHED',
      });
      await service.checkTimeout(match.matchId);
      now.mockReturnValue(new Date(start.getTime() + 900000));
      expect(await service.getSnapshot(match.redGuestId!, match.matchId)).toMatchObject({
        status: 'FINISHED',
        version: 1,
        clocks: {
          redMs: (committed.clocks as { redMs: number }).redMs,
          blackMs: (committed.clocks as { blackMs: number }).blackMs,
        },
        result: { winner: committed.winner, endReason: committed.endReason },
      });
      expect(published).toHaveBeenCalledTimes(1);
      expect(await db.move.count({ where: { matchId: match.matchId } })).toBe(0);
    },
  );

  it('serializes explicit finalization against a move and a timeout sweep', async () => {
    const { match, service, published, request } = await fixture();
    const results = await Promise.allSettled([
      service.submitMove(match.redGuestId!, request),
      service.finalizeMatch(match.matchId, { winner: null, endReason: 'DRAW_AGREEMENT' }),
      service.checkTimeout(match.matchId),
    ]);
    expect(results[0]).toMatchObject({ status: 'rejected', reason: { code: 'GAME_FINISHED' } });
    const stored = await db.match.findUniqueOrThrow({ where: { matchId: match.matchId } });
    expect(stored).toMatchObject({ status: 'FINISHED', version: 1 });
    expect(published).toHaveBeenCalledTimes(1);
    expect(await db.move.count({ where: { matchId: match.matchId } })).toBe(0);
  });
  it.each(['RED', 'BLACK'] as const)(
    'prioritizes the expired %s clock over draw agreement before a timeout sweep',
    async (turn) => {
      const { match, service, now, published, request } = await fixture();
      await db.match.update({
        where: { matchId: match.matchId },
        data: {
          turn,
          clocks: { redMs: 1000, blackMs: 1000, turnStartedAt: start.toISOString() },
        },
      });
      now.mockReturnValue(new Date(start.getTime() + 2000));
      const end = { winner: null, endReason: 'DRAW_AGREEMENT' } as const;
      const result = await service.finalizeMatch(match.matchId, end);
      const expected = {
        status: 'FINISHED',
        version: 1,
        endReason: 'TIMEOUT',
        winner: turn === 'RED' ? 'BLACK' : 'RED',
        clocks: { redMs: turn === 'RED' ? 0 : 1000, blackMs: turn === 'BLACK' ? 0 : 1000 },
        endedAt: new Date(start.getTime() + 2000),
      };
      expect(result).toMatchObject({ finalized: true, match: expected });
      expect(await db.match.findUniqueOrThrow({ where: { matchId: match.matchId } })).toMatchObject(
        expected,
      );
      expect(published).toHaveBeenCalledWith(
        expect.objectContaining({
          winner: expected.winner,
          endReason: 'TIMEOUT',
          clocks: expected.clocks,
        }),
      );
      await service.checkTimeout(match.matchId);
      expect(await service.finalizeMatch(match.matchId, end)).toEqual({
        finalized: false,
        match: result.match,
      });
      await expect(service.submitMove(match.redGuestId!, request)).rejects.toMatchObject({
        code: 'GAME_FINISHED',
      });
      expect(published).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the winning result when different end reasons race across service instances', async () => {
    const { match, service, published, now } = await fixture();
    now.mockReturnValue(new Date(start.getTime() + 250));
    const competingClock = new ClockService();
    vi.spyOn(competingClock, 'now').mockReturnValue(new Date(start.getTime() + 250));
    const other = new MatchService(new MatchRepository(db, competingClock), competingClock);
    other.endEvents.on('ended', published);
    const results = await Promise.all([
      service.finalizeMatch(match.matchId, { winner: null, endReason: 'DRAW_AGREEMENT' }),
      other.finalizeMatch(match.matchId, { winner: 'RED', endReason: 'DISCONNECT_FORFEIT' }),
    ]);
    expect(results.filter((result) => result.finalized)).toHaveLength(1);
    expect(results[0].match).toEqual(results[1].match);
    expect(published).toHaveBeenCalledTimes(1);
    expect(await db.match.findUniqueOrThrow({ where: { matchId: match.matchId } })).toEqual(
      results[0].match,
    );
  });
});
