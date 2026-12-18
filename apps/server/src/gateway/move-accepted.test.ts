import type { Server, Socket } from 'socket.io';
import { describe, expect, it, vi } from 'vitest';
import { ErrorCode, ServerEvent, type SubmitMoveRequest } from '@xiangqi/shared';
import { DomainException } from '../common/domain.exception';
import type { GuestSessionService } from '../modules/auth/guest-session.service';
import type { RoomService } from '../modules/room/room.service';
import type { MatchService } from '../modules/match/match.service';
import { ClockScheduler } from '../modules/clock/clock.scheduler';
import { GameGateway } from './game.gateway';

function fixture() {
  const submitMove = vi.fn();
  const getSnapshot = vi.fn();
  const startAITurn = vi.fn().mockResolvedValue(undefined);
  const requireGuest = vi.fn().mockResolvedValue({ guestId: 'guest' });
  const gateway = new GameGateway(
    { require: requireGuest } as unknown as GuestSessionService,
    {} as RoomService,
    {
      submitMove,
      startAITurn,
      resumeMatch: async (...args: unknown[]) => ({
        snapshot: await getSnapshot(...args),
        roomId: null,
      }),
    } as unknown as MatchService,
    new ClockScheduler(),
  );
  const emit = vi.fn();
  const to = vi.fn().mockReturnValue({ emit });
  gateway.server = { to } as unknown as Server;
  const join = vi.fn();
  const client = {
    data: { guestId: 'guest' },
    handshake: { headers: { cookie: 'xq_rt=token' } },
    join,
  } as unknown as Socket;
  return { gateway, submitMove, startAITurn, getSnapshot, requireGuest, emit, to, client, join };
}
const request = (matchId = 'match-a', version = 0) => ({ matchId, version }) as SubmitMoveRequest;

describe('MoveAccepted publication', () => {
  it('preserves ranked end publication while keeping rating metadata out of GameEnded', async () => {
    const f = fixture();
    const payload = { matchId: 'match-a', version: 5 };
    const ended = { matchId: 'match-a', version: 5, winner: 'RED', endReason: 'CHECKMATE' };
    const ratingUpdate = { matchId: 'match-a', version: 5, players: {} };
    f.submitMove.mockResolvedValue({ payload, replayed: false, ended: { ...ended, ratingUpdate } });
    expect(await f.gateway.submitMove(f.client, request())).toMatchObject({ ok: true });
    expect(f.emit.mock.calls).toEqual([
      [ServerEvent.MoveAccepted, payload],
      [ServerEvent.GameEnded, ended],
      [ServerEvent.RatingUpdated, ratingUpdate],
    ]);
    expect(f.startAITurn).not.toHaveBeenCalled();
  });

  it('acknowledges the human before scheduling AI outside the publication queue', async () => {
    const f = fixture();
    f.submitMove.mockResolvedValue({
      payload: { matchId: 'match-a', version: 1 },
      replayed: false,
      aiTurn: { matchId: 'match-a', version: 1 },
    });
    f.startAITurn.mockImplementation(async (_id, _version, ordered, publish) => {
      await ordered(async () => publish('AIThinking', { matchId: 'match-a', version: 1 }));
    });
    expect(await f.gateway.submitMove(f.client, request())).toMatchObject({ ok: true });
    expect(f.startAITurn).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    await vi.waitFor(() =>
      expect(f.emit.mock.calls.map(([event]) => event)).toEqual(['MoveAccepted', 'AIThinking']),
    );
    f.submitMove.mockResolvedValue({ payload: { matchId: 'match-a', version: 1 }, replayed: true });
    await f.gateway.submitMove(f.client, request());
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.startAITurn).toHaveBeenCalledTimes(1);
  });

  it('schedules recovery only from an eligible JoinMatch snapshot', async () => {
    const f = fixture();
    f.getSnapshot.mockResolvedValue({
      matchId: 'match-a',
      version: 1,
      status: 'IN_PROGRESS',
      turn: 'BLACK',
      ai: { side: 'BLACK' },
    });
    await f.gateway.joinMatch(f.client, { matchId: 'match-a' });
    expect(f.startAITurn).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.startAITurn).toHaveBeenCalledTimes(1);
  });
  it('keeps ACCESS_DENIED for invalid cookie authentication so the web can renew the session', async () => {
    const f = fixture();
    f.requireGuest.mockRejectedValue(new DomainException(ErrorCode.ACCESS_DENIED));
    expect(await f.gateway.joinMatch(f.client, { matchId: 'match-a' })).toMatchObject({
      ok: false,
      error: { code: ErrorCode.ACCESS_DENIED },
    });
    expect(await f.gateway.submitMove(f.client, request())).toMatchObject({
      ok: false,
      error: { code: ErrorCode.ACCESS_DENIED },
    });
    expect(f.getSnapshot).not.toHaveBeenCalled();
    expect(f.join).not.toHaveBeenCalled();
  });
  it('emits the exact persisted Ack payload through the server room operator', async () => {
    const f = fixture();
    const payload = { matchId: 'match-a', moveId: 'move', version: 1, stateHash: 'stored' };
    f.submitMove.mockResolvedValue({ payload, replayed: false });
    const ack = await f.gateway.submitMove(f.client, request());
    expect(ack).toMatchObject({ ok: true, data: payload });
    expect(f.to).toHaveBeenCalledWith('match:match-a');
    expect(f.emit).toHaveBeenCalledWith(ServerEvent.MoveAccepted, payload);
    if (ack.ok) expect(ack.data).toBe(payload);
  });

  it('follows a game-ending MoveAccepted with GameEnded to the match room', async () => {
    const f = fixture();
    const payload = { matchId: 'match-a', version: 5, checkState: 'CHECKMATE' };
    const ended = { matchId: 'match-a', version: 5, winner: 'RED', endReason: 'CHECKMATE' };
    f.submitMove.mockResolvedValue({ payload, replayed: false, ended });
    expect(await f.gateway.submitMove(f.client, request())).toMatchObject({ ok: true });
    expect(f.to).toHaveBeenNthCalledWith(2, 'match:match-a');
    expect(f.emit.mock.calls).toEqual([
      [ServerEvent.MoveAccepted, payload],
      [ServerEvent.GameEnded, ended],
    ]);
  });

  it('keeps the successful Ack when GameEnded delivery fails', async () => {
    const f = fixture();
    const ended = { matchId: 'match-a', version: 5, winner: 'RED', endReason: 'CHECKMATE' };
    f.submitMove.mockResolvedValue({
      payload: { matchId: 'match-a', version: 5 },
      replayed: false,
      ended,
    });
    f.emit.mockImplementation((event: string) => {
      if (event === ServerEvent.GameEnded) throw new Error('Adapter failed');
    });
    expect(await f.gateway.submitMove(f.client, request())).toMatchObject({
      ok: true,
      data: { version: 5 },
    });
  });

  it('does not publish a committed retry', async () => {
    const f = fixture();
    f.submitMove.mockResolvedValue({ payload: { version: 1 }, replayed: true });
    expect(await f.gateway.submitMove(f.client, request())).toMatchObject({ ok: true });
    expect(f.to).not.toHaveBeenCalled();
  });

  it.each([new DomainException(ErrorCode.MOVE_ILLEGAL), new Error('Commit failed')])(
    'does not publish failed validation or commit: %s',
    async (error) => {
      const f = fixture();
      f.submitMove.mockRejectedValue(error);
      expect(await f.gateway.submitMove(f.client, request())).toMatchObject({ ok: false });
      expect(f.to).not.toHaveBeenCalled();
    },
  );

  it('keeps the successful Ack after an emit failure and continues the queue', async () => {
    const f = fixture();
    f.submitMove.mockResolvedValue({
      payload: { matchId: 'match-a', version: 1 },
      replayed: false,
    });
    f.emit.mockImplementationOnce(() => {
      throw new Error('Adapter failed');
    });
    expect(await f.gateway.submitMove(f.client, request())).toMatchObject({
      ok: true,
      data: { version: 1 },
    });
    expect(await f.gateway.submitMove(f.client, request())).toMatchObject({ ok: true });
    expect(f.emit).toHaveBeenCalledTimes(2);
  });

  it('holds later moves through commit and emit, while other matches proceed', async () => {
    const f = fixture();
    let release!: (value: unknown) => void;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    f.submitMove.mockImplementation((_guest, req) =>
      req.matchId === 'MATCH-A'
        ? blocked
        : Promise.resolve({
            payload: { matchId: req.matchId, version: req.version + 1 },
            replayed: false,
          }),
    );
    const first = f.gateway.submitMove(f.client, request('MATCH-A'));
    await vi.waitFor(() => expect(f.submitMove).toHaveBeenCalledTimes(1));
    const second = f.gateway.submitMove(f.client, request('match-a', 1));
    await f.gateway.submitMove(f.client, request('match-b'));
    expect(f.submitMove).toHaveBeenCalledTimes(2);
    expect(f.to).toHaveBeenCalledWith('match:match-b');
    release({ payload: { matchId: 'match-a', version: 1 }, replayed: false });
    await Promise.all([first, second]);
    expect(f.emit.mock.calls.map((call) => [call[1].matchId, call[1].version])).toEqual([
      ['match-b', 1],
      ['match-a', 1],
      ['match-a', 2],
    ]);
  });

  it('waits for room membership before allowing the next commit', async () => {
    const f = fixture();
    let release!: () => void;
    const joining = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.getSnapshot.mockResolvedValue({ matchId: 'match-a', version: 0 });
    f.join.mockReturnValue(joining);
    f.submitMove.mockResolvedValue({
      payload: { matchId: 'match-a', version: 1 },
      replayed: false,
    });
    const joined = f.gateway.joinMatch(f.client, { matchId: 'match-a' });
    await vi.waitFor(() => expect(f.join).toHaveBeenCalledWith('match:match-a'));
    const moved = f.gateway.submitMove(f.client, request());
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.submitMove).not.toHaveBeenCalled();
    release();
    expect(await joined).toMatchObject({ ok: true, data: { version: 0 } });
    await moved;
    expect(f.emit).toHaveBeenCalledTimes(1);
  });

  it('recovers after a failed commit', async () => {
    const f = fixture();
    f.submitMove
      .mockRejectedValueOnce(new Error('Commit failed'))
      .mockResolvedValue({ payload: { matchId: 'match-a' }, replayed: false });
    await f.gateway.submitMove(f.client, request());
    expect(await f.gateway.submitMove(f.client, request())).toMatchObject({ ok: true });
    expect(f.emit).toHaveBeenCalledTimes(1);
  });

  it('does not join a room when authorization fails', async () => {
    const f = fixture();
    f.getSnapshot.mockRejectedValue(new DomainException(ErrorCode.ACCESS_DENIED));
    expect(await f.gateway.joinMatch(f.client, { matchId: 'match-a' })).toMatchObject({
      ok: false,
      error: { code: ErrorCode.ACCESS_DENIED },
    });
    expect(f.join).not.toHaveBeenCalled();
  });
});
