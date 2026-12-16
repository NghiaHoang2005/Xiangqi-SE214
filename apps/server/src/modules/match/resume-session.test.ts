import type { Match, PrismaClient } from '@prisma/client';
import { createInitialPosition, toFen } from '@xiangqi/rules';
import { RECONNECT_GRACE_MS } from '@xiangqi/shared';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ClockService } from '../clock/clock.service';
import { MatchRepository } from './match.repository';
import { MatchService } from './match.service';

function fixture() {
  const now = new Date('2026-12-03T00:09:59.999Z');
  const position = createInitialPosition();
  const match = {
    matchId: randomUUID(),
    roomId: 'room',
    mode: 'PVP',
    redGuestId: randomUUID(),
    blackGuestId: randomUUID(),
    status: 'IN_PROGRESS',
    version: 0,
    turn: 'RED',
    snapshot: position,
    timeControl: { initialMinutes: 15, incrementSeconds: 0 },
    clocks: { redMs: 900000, blackMs: 900000, turnStartedAt: '2026-12-03T00:00:00.000Z' },
  } as unknown as Match;
  const seat = {
    roomId: 'room',
    side: 'RED',
    guestId: match.redGuestId,
    connectionState: 'RECONNECTING',
    disconnectedAt: new Date('2026-12-03T00:00:00Z'),
  };
  const opponentSeat = {
    roomId: 'room',
    side: 'BLACK',
    guestId: match.blackGuestId,
    connectionState: 'CONNECTED',
    disconnectedAt: null as Date | null,
  };
  const moves: Record<string, unknown>[] = [];
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ match_id: match.matchId }]),
    match: { findUniqueOrThrow: vi.fn(async () => match), update: vi.fn() },
    roomSeat: {
      findUnique: vi.fn(async ({ where }) =>
        where.roomId_side.side === seat.side ? seat : opponentSeat,
      ),
      update: vi.fn(async ({ data }) => Object.assign(seat, data)),
    },
    guestSession: {
      findMany: vi.fn(async () => [
        { guestId: match.redGuestId, nickname: 'red' },
        { guestId: match.blackGuestId, nickname: 'black' },
      ]),
    },
    move: {
      findFirst: vi.fn(async () => moves.at(-1) ?? null),
      findMany: vi.fn(async ({ where }) =>
        moves.filter((m) => Number(m.ply) > where.ply.gt && Number(m.ply) <= where.ply.lte),
      ),
    },
  };
  const clock = new ClockService();
  vi.spyOn(clock, 'now').mockImplementation(() => now);
  const repository = new MatchRepository(
    {
      $transaction: async (work: (t: typeof tx) => unknown) => work(tx),
    } as unknown as PrismaClient,
    clock,
  );
  const service = new MatchService(repository, clock);
  const resume = (afterPly?: number) =>
    service.resumeMatch(match.redGuestId!, { matchId: match.matchId, afterPly });
  return { now, match, seat, opponentSeat, moves, tx, service, resume, position };
}

describe('resume synchronization boundary', () => {
  it('restores a seat before the deadline and returns server clocks without resetting them', async () => {
    const f = fixture();
    const result = await f.resume();
    expect(result.snapshot).toMatchObject({
      version: 0,
      ply: 0,
      history: [],
      clocks: { redMs: 300001, blackMs: 900000 },
    });
    expect(result.connectionChange).toMatchObject({
      side: 'RED',
      connectionState: 'CONNECTED',
      disconnectedAt: null,
    });
    expect(f.tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(f.seat).toMatchObject({ connectionState: 'CONNECTED', disconnectedAt: null });
    expect(f.tx.match.update).not.toHaveBeenCalled();
    expect((await f.resume()).connectionChange).toBeUndefined();
    expect(f.tx.roomSeat.update).toHaveBeenCalledTimes(1);
  });
  it('returns the opponent state while their seat is reconnecting, so a rejoin can catch up', async () => {
    const f = fixture();
    expect((await f.resume()).opponentConnection).toBeUndefined();
    Object.assign(f.opponentSeat, {
      connectionState: 'RECONNECTING',
      disconnectedAt: new Date('2026-12-03T00:05:00Z'),
    });
    expect((await f.resume()).opponentConnection).toEqual({
      matchId: f.match.matchId,
      side: 'BLACK',
      connectionState: 'RECONNECTING',
      disconnectedAt: '2026-12-03T00:05:00.000Z',
      policyDeadline: new Date(
        Date.parse('2026-12-03T00:05:00Z') + RECONNECT_GRACE_MS,
      ).toISOString(),
    });
  });
  it.each([0, 1])(
    'denies at deadline plus %i ms without clearing the timestamp',
    async (offset) => {
      const f = fixture();
      const timestamp = f.seat.disconnectedAt;
      f.now.setTime(timestamp.getTime() + RECONNECT_GRACE_MS + offset);
      await expect(f.resume()).rejects.toMatchObject({
        code: 'RECONNECT_DENIED',
        details: { reason: 'RECONNECT_WINDOW_EXPIRED' },
      });
      expect(f.seat.disconnectedAt).toBe(timestamp);
      expect(f.tx.roomSeat.update).not.toHaveBeenCalled();
      expect(f.tx.match.update).not.toHaveBeenCalled();
    },
  );
  it('returns a flag that fell after the grace deadline instead of denying it', async () => {
    const f = fixture();
    f.now.setTime(new Date('2026-12-03T00:16:00Z').getTime());
    f.tx.match.update.mockImplementation(async ({ data }) => ({
      ...f.match,
      ...data,
      version: f.match.version + 1,
    }));
    const { snapshot, connectionChange } = await f.resume();
    expect(snapshot).toMatchObject({
      status: 'FINISHED',
      result: { endReason: 'TIMEOUT', winner: 'BLACK' },
    });
    expect(connectionChange).toBeUndefined();
    expect(f.tx.roomSeat.update).not.toHaveBeenCalled();
  });
  it.each([-1, 1.5, NaN, Infinity, 1, null, '0'])(
    'rejects invalid cursor %s without restoring presence',
    async (cursor) => {
      const f = fixture();
      await expect(f.resume(cursor as number)).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        details: { field: 'afterPly' },
      });
      expect(f.tx.roomSeat.update).not.toHaveBeenCalled();
    },
  );
  it('keeps ACCESS_DENIED for another player or seat and NOT_FOUND for a malformed match', async () => {
    const f = fixture();
    await expect(
      f.service.resumeMatch(randomUUID(), { matchId: f.match.matchId }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    f.seat.guestId = randomUUID();
    await expect(f.resume()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(
      f.service.resumeMatch(f.match.redGuestId!, { matchId: 'bad' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(f.tx.roomSeat.update).not.toHaveBeenCalled();
  });
  it('answers NOT_FOUND for a missing match without changing presence', async () => {
    const f = fixture();
    f.tx.$queryRaw.mockResolvedValue([]);
    await expect(f.resume()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(f.tx.roomSeat.update).not.toHaveBeenCalled();
  });
  it('returns frozen finished boards after grace without restoring the seat', async () => {
    const f = fixture();
    f.match.status = 'FINISHED';
    f.match.endReason = 'DISCONNECT_FORFEIT';
    f.match.winner = 'BLACK';
    f.now.setTime(f.now.getTime() + RECONNECT_GRACE_MS);
    const { snapshot } = await f.resume();
    expect(snapshot).toMatchObject({
      status: 'FINISHED',
      result: { endReason: 'DISCONNECT_FORFEIT', winner: 'BLACK' },
      clocks: { redMs: 900000 },
    });
    expect(f.tx.roomSeat.update).not.toHaveBeenCalled();
    expect(f.tx.match.update).not.toHaveBeenCalled();
  });
  it('catches up by ply in order while version includes a non-move finalization', async () => {
    const f = fixture();
    f.match.status = 'FINISHED';
    f.match.version = 4;
    for (let ply = 1; ply <= 3; ply++)
      f.moves.push({
        matchId: f.match.matchId,
        ply,
        version: ply,
        moveId: randomUUID(),
        actorType: 'HUMAN',
        fromSquare: { file: 0, rank: 3 },
        toSquare: { file: 0, rank: 4 },
        capture: null,
        fen: toFen(f.position),
        stateHash: 'a'.repeat(64),
        checkState: 'NONE',
        clockAfter: { redMs: 900000, blackMs: 900000 },
        createdAt: f.now,
      });
    expect((await f.resume(1)).snapshot).toMatchObject({
      ply: 3,
      version: 4,
      history: [
        { ply: 2, version: 2 },
        { ply: 3, version: 3 },
      ],
    });
    expect((await f.resume(3)).snapshot.history).toEqual([]);
    expect((await f.resume()).snapshot.history).toHaveLength(3);
    await expect(f.resume(4)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(f.tx.move.findMany).toHaveBeenCalledTimes(3);
  });
});
