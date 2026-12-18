import { EventEmitter } from 'node:events';
import type { Server, Socket } from 'socket.io';
import { ServerEvent, type SubmitMoveRequest } from '@xiangqi/shared';
import { expect, it, vi } from 'vitest';
import { GameGateway } from '../../gateway/game.gateway';
import type { GuestSessionService } from '../auth/guest-session.service';
import type { MatchService } from '../match/match.service';
import type { RoomService } from '../room/room.service';
import type { ClockScheduler } from './clock.scheduler';

it('orders scheduler commit and GameEnded after a pending MoveAccepted and before the next snapshot', async () => {
  let sweep!: () => Promise<void>;
  let release!: () => void;
  const committing = new Promise<void>((resolve) => {
    release = resolve;
  });
  const order: string[] = [];
  const endEvents = new EventEmitter();
  const submitMove = vi.fn(async () => {
    await committing;
    return { payload: { matchId: 'match-a', version: 1 }, replayed: false };
  });
  const checkTimeout = vi.fn(async () => {
    order.push('timeout commit');
    endEvents.emit('ended', { matchId: 'match-a', version: 2 });
  });
  const getSnapshot = vi.fn(async () => {
    order.push('snapshot');
    return { matchId: 'match-a', version: 2, status: 'FINISHED' };
  });
  const gateway = new GameGateway(
    { require: vi.fn().mockResolvedValue({ guestId: 'red' }) } as unknown as GuestSessionService,
    {} as RoomService,
    {
      endEvents,
      onModuleDestroy: vi.fn(),
      submitMove,
      checkTimeout,
      resumeMatch: async () => ({ snapshot: await getSnapshot(), roomId: null }),
      expiredMatchIds: vi.fn().mockResolvedValue(['match-a']),
      expiredDisconnectMatchIds: vi.fn().mockResolvedValue([]),
    } as unknown as MatchService,
    {
      start: (work: () => Promise<void>) => {
        sweep = work;
      },
      onModuleDestroy: vi.fn(),
    } as unknown as ClockScheduler,
  );
  const server = {
    use: vi.fn(),
    to: vi.fn().mockReturnValue({
      emit: (event: string) => {
        order.push(event);
      },
    }),
  } as unknown as Server;
  gateway.server = server;
  const client = {
    data: { guestId: 'red' },
    handshake: { headers: { cookie: 'xq_rt=token' } },
    join: vi.fn(),
  } as unknown as Socket;
  gateway.afterInit(server);
  try {
    const moved = gateway.submitMove(client, { matchId: 'MATCH-A' } as SubmitMoveRequest);
    await new Promise((resolve) => setImmediate(resolve));
    expect(submitMove).toHaveBeenCalledTimes(1);
    const timedOut = sweep();
    await new Promise((resolve) => setImmediate(resolve));
    const snapshot = gateway.joinMatch(client, { matchId: 'match-a' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(checkTimeout).not.toHaveBeenCalled();
    expect(getSnapshot).not.toHaveBeenCalled();
    release();
    await Promise.all([moved, timedOut, snapshot]);
    expect(order).toEqual([
      ServerEvent.MoveAccepted,
      'timeout commit',
      ServerEvent.GameEnded,
      'snapshot',
    ]);
    expect(server.to).toHaveBeenCalledWith('match:match-a');
  } finally {
    release();
    await gateway.onModuleDestroy();
    expect(endEvents.listenerCount('ended')).toBe(0);
  }
});
