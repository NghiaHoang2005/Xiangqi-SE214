import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Socket, Server } from 'socket.io';
import { EventEmitter } from 'node:events';
import { ErrorCode, type JoinRoomRequest } from '@xiangqi/shared';
import { GameGateway } from './game.gateway';
import { DomainException } from '../common/domain.exception';
import { GuestSessionService } from '../modules/auth/guest-session.service';
import { RoomService } from '../modules/room/room.service';
import { MatchService } from '../modules/match/match.service';
import { ClockScheduler } from '../modules/clock/clock.scheduler';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => vi.useRealTimers());

function setup() {
  const requireGuest = vi.fn().mockResolvedValue({ guestId: 'guest' });
  const join = vi
    .fn()
    .mockResolvedValue({ room: { roomId: 'room', yourSide: 'BLACK' }, changed: false });
  const resumeMatch = vi.fn().mockResolvedValue({ snapshot: { matchId: 'match' } });
  const endEvents = new EventEmitter();
  const gateway = new GameGateway(
    { require: requireGuest } as unknown as GuestSessionService,
    { join, expireWaitingRooms: vi.fn().mockResolvedValue([]) } as unknown as RoomService,
    { resumeMatch, endEvents, onModuleDestroy: vi.fn() } as unknown as MatchService,
    { start: vi.fn(), onModuleDestroy: vi.fn() } as unknown as ClockScheduler,
  );
  return { gateway, join, resumeMatch, requireGuest };
}

function socket(ip = '192.0.2.1', guestId = 'guest'): Socket {
  return {
    data: { guestId },
    conn: { remoteAddress: ip },
    handshake: {
      address: '198.51.100.99',
      headers: { 'x-forwarded-for': Math.random().toString(), cookie: 'xq_rt=' + 'a'.repeat(43) },
    },
    join: vi.fn(),
  } as unknown as Socket;
}

it('shares quota across concurrent sockets/sessions and mapped IPs; ignores spoofed IPs', async () => {
  const { gateway, join } = setup();
  const results = await Promise.all(
    Array.from({ length: 30 }, (_, i) =>
      gateway.joinRoom(socket(i % 2 ? '::ffff:192.0.2.1' : '192.0.2.1', `guest-${i}`), {
        joinCode: 'ABCDEFGH',
        requestId: `request-${i}`,
        ip: `198.51.100.${i}`,
      } as JoinRoomRequest),
    ),
  );
  expect(results.filter((ack) => ack.ok)).toHaveLength(10);
  expect(join).toHaveBeenCalledTimes(10);
  for (const ack of results.slice(10)) {
    expect(ack).toMatchObject({
      ok: false,
      error: { code: ErrorCode.RATE_LIMITED, details: { retryAfterMs: 900_000 } },
    });
    expect(ack.requestId).toBe(ack.ok ? undefined : ack.error.requestId);
    expect(JSON.stringify(ack)).not.toContain('192.0.2');
  }
  expect(await gateway.joinRoom(socket('192.0.2.2'), { joinCode: 'ABCDEFGH' })).toMatchObject({
    ok: true,
  });
  expect(join).toHaveBeenCalledTimes(11);
});

it('rejects without lookup until the fixed block deadline, then allows a fresh quota', async () => {
  const { gateway, join } = setup();
  for (let i = 0; i < 10; i++) await gateway.joinRoom(socket(), { joinCode: 'ABCDEFGH' });
  expect(await gateway.joinRoom(socket(), { joinCode: 'ABCDEFGH' })).toMatchObject({
    error: { code: 'RATE_LIMITED', details: { retryAfterMs: 900_000 } },
  });
  vi.setSystemTime(899_999);
  expect(await gateway.joinRoom(socket(), { joinCode: 'ZZZZZZZZ' })).toMatchObject({
    error: { code: 'RATE_LIMITED', details: { retryAfterMs: 1 } },
  });
  expect(join).toHaveBeenCalledTimes(10);
  vi.setSystemTime(900_000);
  expect(await gateway.joinRoom(socket(), { joinCode: 'ABCDEFGH' })).toMatchObject({ ok: true });
  expect(join).toHaveBeenCalledTimes(11);
});

it.each([
  undefined,
  {},
  { joinCode: '' },
  { joinCode: 123 },
  { joinCode: null },
  { joinCode: '!' },
  { joinCode: '!', roomId: 'room' },
])('counts malformed code payload %j before RoomService validation', async (payload) => {
  const { gateway, join } = setup();
  // Use the real validation path; invalid identifiers must never reach a database transaction.
  const transaction = vi.fn();
  const rooms = new RoomService({ $transaction: transaction } as never);
  join.mockImplementation((guestId, request) => rooms.join(guestId, request));
  for (let i = 0; i < 10; i++) {
    const ack = await gateway.joinRoom(socket(), payload as JoinRoomRequest);
    expect(ack).toMatchObject({ ok: false });
  }
  expect(await gateway.joinRoom(socket(), { joinCode: 'ABCDEFGH' })).toMatchObject({
    ok: false,
    error: { code: 'RATE_LIMITED' },
  });
  expect(join).toHaveBeenCalledTimes(10);
  expect(transaction).not.toHaveBeenCalled();
});

it('counts unsuccessful lookups and leaves roomId joins, seat results and JoinMatch resume unchanged', async () => {
  const { gateway, join, resumeMatch } = setup();
  join.mockRejectedValue(new DomainException(ErrorCode.ROOM_NOT_FOUND));
  for (let i = 0; i < 10; i++) await gateway.joinRoom(socket(), { joinCode: 'ABCDEFGH' });
  expect(await gateway.joinRoom(socket(), { joinCode: 'ABCDEFGH' })).toMatchObject({
    error: { code: 'RATE_LIMITED' },
  });
  join.mockResolvedValue({ room: { roomId: 'room', yourSide: 'BLACK' }, changed: false });
  for (let i = 0; i < 11; i++) {
    expect(await gateway.joinRoom(socket(), { roomId: 'room' })).toMatchObject({
      ok: true,
      data: { yourSide: 'BLACK' },
    });
    expect(await gateway.joinMatch(socket(), { matchId: 'match' })).toMatchObject({ ok: true });
  }
  expect(join).toHaveBeenCalledTimes(21);
  expect(resumeMatch).toHaveBeenCalledTimes(11);
});

it('preserves authentication errors without spending authenticated quota', async () => {
  const { gateway, requireGuest } = setup();
  requireGuest.mockRejectedValue(new DomainException(ErrorCode.ACCESS_DENIED));
  for (let i = 0; i < 11; i++)
    expect(await gateway.joinRoom(socket(), { joinCode: 'ABCDEFGH' })).toMatchObject({
      error: { code: 'ACCESS_DENIED' },
    });
  requireGuest.mockResolvedValue({ guestId: 'guest' });
  expect(await gateway.joinRoom(socket(), { joinCode: 'ABCDEFGH' })).toMatchObject({ ok: true });
});

it('runs idle cleanup on the existing maintenance timer and stops it at shutdown', async () => {
  const { gateway } = setup();
  gateway.afterInit({ use: vi.fn() } as unknown as Server);
  await gateway.joinRoom(socket(), { joinCode: 'ABCDEFGH' });
  expect(gateway['roomCodeRateLimiter']['entries'].size).toBe(1);
  vi.advanceTimersByTime(60_000);
  expect(gateway['roomCodeRateLimiter']['entries'].size).toBe(0);
  await gateway.onModuleDestroy();
  expect(vi.getTimerCount()).toBe(0);
});
