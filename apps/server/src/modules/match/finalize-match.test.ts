import type { Match, PrismaClient } from '@prisma/client';
import { createInitialPosition } from '@xiangqi/rules';
import { END_REASONS, ServerEvent } from '@xiangqi/shared';
import { randomUUID } from 'node:crypto';
import type { Server } from 'socket.io';
import { describe, expect, it, vi } from 'vitest';
import { GameGateway } from '../../gateway/game.gateway';
import type { GuestSessionService } from '../auth/guest-session.service';
import type { RoomService } from '../room/room.service';
import { ClockService } from '../clock/clock.service';
import type { ClockScheduler } from '../clock/clock.scheduler';
import { MatchRepository, type MatchEnd } from './match.repository';
import { MatchService } from './match.service';

const start = new Date('2026-12-03T03:00:00Z');
function fixture() {
  const match = {
    matchId: randomUUID(),
    mode: 'PVP',
    status: 'IN_PROGRESS',
    version: 4,
    turn: 'RED',
    redGuestId: 'red',
    blackGuestId: 'black',
    clocks: { redMs: 600000, blackMs: 590000, turnStartedAt: start.toISOString() },
    timeControl: { initialMinutes: 10, incrementSeconds: 0 },
    winner: null,
    endReason: null,
    endedAt: null,
    snapshot: createInitialPosition(),
  } as unknown as Match;
  const update = vi.fn(async ({ data }) => {
    Object.assign(match, {
      ...data,
      version:
        typeof data.version === 'number'
          ? data.version
          : match.version + (data.version?.increment ?? 0),
    });
    return { ...match };
  });
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ match_id: match.matchId }]),
    match: { findUniqueOrThrow: vi.fn(async () => ({ ...match })), update },
    roomSeat: { findMany: vi.fn().mockResolvedValue([]) },
    guestSession: {
      findMany: vi.fn().mockResolvedValue([
        { guestId: 'red', nickname: null },
        { guestId: 'black', nickname: null },
      ]),
    },
    move: {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn(async ({ data }) => data),
    },
  };
  const transaction = vi.fn(async (work) => work(tx));
  const clock = new ClockService();
  vi.spyOn(clock, 'now').mockReturnValue(new Date(start.getTime() + 2500));
  const repository = new MatchRepository(
    { $transaction: transaction } as unknown as PrismaClient,
    clock,
  );
  const service = new MatchService(repository, clock);
  const published = vi.fn();
  service.endEvents.on('ended', published);
  return { match, update, transaction, clock, repository, service, published, tx };
}

describe('Finalize match', () => {
  it('allows one draw offer and only the opponent can accept it', async () => {
    const f = fixture();
    const request = { matchId: f.match.matchId, version: f.match.version };
    const offer = await f.service.offerDraw('red', request);
    expect(offer).toMatchObject({ status: 'OPEN', offeredBy: 'RED', version: 4 });
    await expect(f.service.offerDraw('black', request)).rejects.toMatchObject({
      code: 'DRAW_OFFER_PENDING',
    });
    const answer = { matchId: request.matchId, offerId: offer.offerId, action: 'ACCEPT' } as const;
    await expect(f.service.answerDraw('red', answer)).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    await expect(f.service.answerDraw('black', answer)).resolves.toMatchObject({
      offer: { status: 'ACCEPTED', version: 5 },
      ended: { endReason: 'DRAW_AGREEMENT', winner: null },
    });
    expect(f.match).toMatchObject({ status: 'FINISHED', drawOfferId: null, drawOfferedBy: null });
  });

  it('declines an offer without changing the version and rejects draw offers in PVE', async () => {
    const f = fixture();
    const request = { matchId: f.match.matchId, version: f.match.version };
    const { offerId } = await f.service.offerDraw('red', request);
    await expect(
      f.service.answerDraw('black', { matchId: request.matchId, offerId, action: 'DECLINE' }),
    ).resolves.toMatchObject({ offer: { status: 'DECLINED', version: 4 }, ended: null });
    const second = await f.service.offerDraw('red', request);
    expect(second.offerId).not.toBe(offerId);
    f.match.mode = 'PVE';
    await expect(f.service.offerDraw('red', request)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });

  it('expires an open draw only when a move is committed', async () => {
    const f = fixture();
    const request = { matchId: f.match.matchId, version: f.match.version };
    const { offerId } = await f.service.offerDraw('red', request);
    const move = {
      ...request,
      moveId: randomUUID(),
      from: { file: 0, rank: 3 },
      to: { file: 0, rank: 4 },
    };
    await expect(f.service.submitMove('black', move)).rejects.toMatchObject({
      code: 'NOT_YOUR_TURN',
    });
    expect(f.match.drawOfferId).toBe(offerId);
    await expect(f.service.submitMove('red', move)).resolves.toMatchObject({
      expiredOffer: { offerId, status: 'EXPIRED', version: 5 },
    });
    expect(f.match.drawOfferId).toBeNull();
    await expect(
      f.service.answerDraw('black', { matchId: request.matchId, offerId, action: 'ACCEPT' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rechecks persisted seats before forfeiting once', async () => {
    const f = fixture();
    f.match.roomId = 'room';
    await f.service.checkDisconnectForfeit(f.match.matchId);
    expect(f.update).not.toHaveBeenCalled();
    vi.mocked(f.tx.roomSeat.findMany).mockResolvedValue([{ side: 'RED', guestId: 'red' }]);
    await f.service.checkDisconnectForfeit(f.match.matchId);
    await f.service.checkDisconnectForfeit(f.match.matchId);
    expect(f.match).toMatchObject({ winner: 'BLACK', endReason: 'DISCONNECT_FORFEIT' });
    expect(f.update).toHaveBeenCalledTimes(1);
    expect(f.published).toHaveBeenCalledTimes(1);
    expect(f.tx.roomSeat.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          roomId: 'room',
          connectionState: 'RECONNECTING',
          disconnectedAt: { lte: new Date(start.getTime() + 2500 - 600000) },
        },
      }),
    );
  });

  it('authorizes resignation, rejects a stale version and replays only for the resigning seat', async () => {
    const f = fixture();
    const request = { matchId: f.match.matchId, version: f.match.version };
    await expect(f.service.resign('spectator', request)).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    await expect(f.service.resign('red', { ...request, version: 0 })).rejects.toMatchObject({
      code: 'STALE_STATE',
    });
    const ended = await f.service.resign('red', request);
    expect(ended).toMatchObject({ winner: 'BLACK', endReason: 'RESIGN', version: 5 });
    expect(await f.service.resign('red', request)).toEqual(ended);
    await expect(f.service.resign('black', request)).rejects.toMatchObject({
      code: 'GAME_FINISHED',
    });
    expect(f.update).toHaveBeenCalledTimes(1);
    expect(f.published).toHaveBeenCalledTimes(1);
  });

  it.each(END_REASONS)(
    'persists %s, freezes clocks and publishes only the first committed end',
    async (endReason) => {
      const f = fixture();
      const winner = endReason === 'DRAW_AGREEMENT' ? null : 'BLACK';
      const first = await f.service.finalizeMatch(f.match.matchId, { winner, endReason });
      expect(first).toMatchObject({
        finalized: true,
        match: {
          status: 'FINISHED',
          winner,
          endReason,
          version: 5,
          endedAt: new Date(start.getTime() + 2500),
          clocks: { redMs: 597500, blackMs: 590000 },
        },
      });
      expect(f.published).toHaveBeenCalledWith({
        matchId: f.match.matchId,
        version: 5,
        winner,
        endReason,
        clocks: { redMs: 597500, blackMs: 590000 },
        endedAt: new Date(start.getTime() + 2500).toISOString(),
      });
      vi.mocked(f.clock.now).mockReturnValue(new Date(start.getTime() + 900000));
      expect(f.clock.remaining(f.match, f.clock.now())).toEqual({ redMs: 597500, blackMs: 590000 });
      expect(
        await f.service.finalizeMatch(f.match.matchId, { winner: 'RED', endReason: 'RESIGN' }),
      ).toEqual({ finalized: false, match: first.match });
      await f.service.checkTimeout(f.match.matchId);
      expect(f.update).toHaveBeenCalledTimes(1);
      expect(f.published).toHaveBeenCalledTimes(1);
    },
  );

  it.each(
    (['RED', 'BLACK'] as const).flatMap((turn) =>
      [999, 1000, 2000].flatMap((elapsed) =>
        (['DRAW_AGREEMENT', 'RESIGN', 'DISCONNECT_FORFEIT'] as const).map((endReason) => ({
          turn,
          elapsed,
          endReason,
        })),
      ),
    ),
  )(
    'checks the locked clock before $endReason: $turn at $elapsed ms',
    async ({ turn, elapsed, endReason }) => {
      const f = fixture();
      f.match.turn = turn;
      f.match.clocks = { redMs: 1000, blackMs: 1000, turnStartedAt: start.toISOString() };
      vi.mocked(f.clock.now).mockReturnValue(new Date(start.getTime() + elapsed));
      const requested = { winner: endReason === 'DRAW_AGREEMENT' ? null : turn, endReason };
      const expected =
        elapsed >= 1000
          ? { winner: turn === 'RED' ? 'BLACK' : 'RED', endReason: 'TIMEOUT' }
          : requested;
      const clocks = {
        redMs: 1000,
        blackMs: 1000,
        [turn === 'RED' ? 'redMs' : 'blackMs']: Math.max(0, 1000 - elapsed),
      };
      const first = await f.service.finalizeMatch(f.match.matchId, requested);
      expect(first).toMatchObject({
        finalized: true,
        match: {
          ...expected,
          status: 'FINISHED',
          version: 5,
          clocks,
          endedAt: new Date(start.getTime() + elapsed),
        },
      });
      expect(f.published).toHaveBeenCalledWith(
        expect.objectContaining({ ...expected, clocks, version: 5 }),
      );
      vi.mocked(f.clock.now).mockReturnValue(new Date(start.getTime() + 900000));
      expect(await f.service.finalizeMatch(f.match.matchId, requested)).toEqual({
        finalized: false,
        match: first.match,
      });
      await f.service.checkTimeout(f.match.matchId);
      expect(f.clock.remaining(f.match, f.clock.now())).toEqual(clocks);
      expect(f.update).toHaveBeenCalledTimes(1);
      expect(f.published).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { winner: 'RED', endReason: 'DRAW_AGREEMENT' },
    ...END_REASONS.filter((reason) => reason !== 'DRAW_AGREEMENT').map((endReason) => ({
      winner: null,
      endReason,
    })),
    { winner: 'BLUE', endReason: 'RESIGN' },
    { winner: 'RED', endReason: 'UNKNOWN' },
  ])('refuses inconsistent result %j without publication', async (end) => {
    const f = fixture();
    await expect(f.service.finalizeMatch(f.match.matchId, end as MatchEnd)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    expect(f.update).not.toHaveBeenCalled();
    expect(f.published).not.toHaveBeenCalled();
  });

  it('does not publish if the transaction fails to commit', async () => {
    const f = fixture();
    f.transaction.mockImplementationOnce(async (work) => {
      await work({
        $queryRaw: async () => [{ match_id: f.match.matchId }],
        match: { findUniqueOrThrow: async () => f.match, update: f.update },
      });
      throw new Error('Commit failed');
    });
    await expect(
      f.service.finalizeMatch(f.match.matchId, { winner: 'BLACK', endReason: 'RESIGN' }),
    ).rejects.toThrow('Commit failed');
    expect(f.published).not.toHaveBeenCalled();
  });

  it('forwards an explicit end to the match room once and removes the listener on shutdown', async () => {
    const f = fixture();
    const gateway = new GameGateway({} as GuestSessionService, {} as RoomService, f.service, {
      start: vi.fn(),
      onModuleDestroy: vi.fn(),
    } as unknown as ClockScheduler);
    const emit = vi.fn();
    const to = vi.fn().mockReturnValue({ emit });
    gateway.server = { to, use: vi.fn() } as unknown as Server;
    gateway.afterInit(gateway.server);
    try {
      const end = { winner: 'BLACK', endReason: 'DISCONNECT_FORFEIT' } as const;
      await Promise.all([
        gateway.finalizeMatch(f.match.matchId, end),
        gateway.finalizeMatch(f.match.matchId, end),
      ]);
      expect(to).toHaveBeenCalledWith(`match:${f.match.matchId}`);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(to).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith(ServerEvent.GameEnded, f.published.mock.calls[0][0]);
    } finally {
      await gateway.onModuleDestroy();
    }
    expect(f.service.endEvents.listenerCount('ended')).toBe(1);
  });
});
