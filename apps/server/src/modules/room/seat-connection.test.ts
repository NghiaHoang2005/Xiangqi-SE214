import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../database/prisma.service';
import { RECONNECT_GRACE_MS } from '@xiangqi/shared';
import { RoomService } from './room.service';

function fixture(status = 'STARTED') {
  const seat = {
    guestId: 'red',
    side: 'RED',
    guest: { nickname: null },
    connectionState: 'CONNECTED',
    disconnectedAt: null as Date | null,
  };
  const room = {
    roomId: 'room',
    joinCode: 'ABCDEFGH',
    status,
    hostGuestId: 'red',
    timeControl: { initialMinutes: 10, incrementSeconds: 0 },
    expiresAt: new Date(),
    seats: [seat],
    matches: [
      { matchId: 'match', status: 'IN_PROGRESS', redGuestId: 'red', blackGuestId: 'black' },
    ],
  };
  const query = vi
    .fn()
    .mockResolvedValueOnce([{ roomId: 'room' }])
    .mockResolvedValue([{ status: 'IN_PROGRESS' }]);
  const update = vi.fn(async (args) => {
    Object.assign(seat, args.data.seats.update.data);
    return room;
  });
  const tx = { $queryRaw: query, room: { findUnique: vi.fn().mockResolvedValue(room), update } };
  const service = new RoomService({
    $transaction: (work: (t: typeof tx) => unknown) => work(tx),
  } as unknown as PrismaService);
  return { service, seat, room, query, update };
}

describe('seat disconnect persistence', () => {
  it('stores the authenticated seat and derives the deadline from the persisted server timestamp', async () => {
    const f = fixture();
    const result = await f.service.disconnect('room', 'red', () => false);
    expect(f.seat.connectionState).toBe('RECONNECTING');
    expect(result?.connectionChange).toEqual({
      matchId: 'match',
      side: 'RED',
      connectionState: 'RECONNECTING',
      disconnectedAt: f.seat.disconnectedAt!.toISOString(),
      policyDeadline: new Date(f.seat.disconnectedAt!.getTime() + RECONNECT_GRACE_MS).toISOString(),
    });
    f.query.mockResolvedValueOnce([{ roomId: 'room' }]);
    expect(await f.service.disconnect('room', 'red', () => false)).toBeNull();
    expect(f.update).toHaveBeenCalledTimes(1);
  });
  it('preserves an existing disconnectedAt rather than extending the deadline', async () => {
    const f = fixture();
    f.seat.disconnectedAt = new Date('2026-12-03T00:00:00Z');
    expect(
      (await f.service.disconnect('room', 'red', () => false))?.connectionChange?.policyDeadline,
    ).toBe('2026-12-03T00:10:00.000Z');
  });
  it.each(['outsider', 'another-guest'])('ignores non-members: %s', async (guest) => {
    const f = fixture();
    expect(await f.service.disconnect('room', guest, () => false)).toBeNull();
    expect(f.update).not.toHaveBeenCalled();
  });
  it('keeps a seat connected when another valid socket remains', async () => {
    const f = fixture();
    expect(await f.service.disconnect('room', 'red', () => true)).toBeNull();
    expect(f.update).not.toHaveBeenCalled();
  });
  it('rechecks sockets after waiting for the match lock', async () => {
    const f = fixture();
    const connected = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    expect(await f.service.disconnect('room', 'red', connected)).toBeNull();
    expect(f.update).not.toHaveBeenCalled();
  });
  it('ignores finished matches without changing clocks, moves or result', async () => {
    const f = fixture();
    f.query.mockResolvedValueOnce([{ status: 'FINISHED' }]);
    expect(await f.service.disconnect('room', 'red', () => false)).toBeNull();
    expect(f.update).not.toHaveBeenCalled();
  });
  it('preserves waiting-room DISCONNECTED behavior without match notifications', async () => {
    const f = fixture('WAITING');
    const result = await f.service.disconnect('room', 'red', () => false);
    expect(f.seat.connectionState).toBe('DISCONNECTED');
    expect(result?.connectionChange).toBeUndefined();
    expect(f.query).toHaveBeenCalledTimes(1);
  });
});

it('JoinRoom preserves started-room reconnect deadlines; waiting-room restoration still works', async () => {
  const started = fixture();
  started.seat.connectionState = 'RECONNECTING';
  const disconnectedAt = new Date(Date.now() - RECONNECT_GRACE_MS - 1);
  started.seat.disconnectedAt = disconnectedAt;
  expect(await started.service.join('red', { roomId: 'room' })).toMatchObject({ changed: false });
  expect(started.seat.disconnectedAt).toBe(disconnectedAt);
  expect(started.update).not.toHaveBeenCalled();
  const waiting = fixture('WAITING');
  waiting.room.expiresAt = new Date(Date.now() + 60000);
  waiting.seat.connectionState = 'DISCONNECTED';
  waiting.seat.disconnectedAt = disconnectedAt;
  await waiting.service.join('red', { roomId: 'room' });
  expect(waiting.seat).toMatchObject({ connectionState: 'CONNECTED', disconnectedAt: null });
});
