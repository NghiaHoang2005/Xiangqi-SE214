import type { Server, Socket } from 'socket.io';
import { describe, expect, it, vi } from 'vitest';
import { ServerEvent } from '@xiangqi/shared';
import { GameGateway } from './game.gateway';
import type { RoomService } from '../modules/room/room.service';
import type { GuestSessionService } from '../modules/auth/guest-session.service';
import type { MatchService } from '../modules/match/match.service';
import { ClockScheduler } from '../modules/clock/clock.scheduler';

function fixture() {
  const disconnect = vi.fn(async (_room, _guest, hasSocket) =>
    hasSocket()
      ? null
      : {
          roomId: 'room',
          seats: [{ guestId: 'red' }, { guestId: 'black' }],
          connectionChange: {
            matchId: 'match',
            side: 'RED',
            connectionState: 'RECONNECTING',
            disconnectedAt: 'now',
            policyDeadline: 'later',
          },
        },
  );
  const getSnapshot = vi.fn().mockResolvedValue({
    matchId: 'match',
    players: { RED: { guestId: 'red' }, BLACK: { guestId: 'black' } },
  });
  const connectionChange = vi.fn().mockReturnValue(undefined);
  const opponentConnection = vi.fn().mockReturnValue(undefined);
  const requireGuest = vi.fn().mockResolvedValue({ guestId: 'red' });
  const matchIdForRoom = vi.fn().mockResolvedValue('match');
  const gateway = new GameGateway(
    { require: requireGuest } as unknown as GuestSessionService,
    {
      disconnect,
      matchIdForRoom,
    } as unknown as RoomService,
    {
      resumeMatch: async (...args: unknown[]) => ({
        snapshot: await getSnapshot(...args),
        roomId: 'room',
        connectionChange: connectionChange(),
        opponentConnection: opponentConnection(),
      }),
    } as unknown as MatchService,
    new ClockScheduler(),
  );
  gateway.server = {
    in: () => ({ fetchSockets: async () => [] }),
  } as unknown as Server;
  function socket(id: string, guestId: string, rooms = new Set<string>()) {
    const handlers = new Map<string, () => void>();
    const client = {
      id,
      connected: true,
      data: { guestId },
      rooms,
      handshake: { headers: {} },
      on: (event: string, handler: () => void) => handlers.set(event, handler),
      join: vi.fn(async (name: string) => {
        rooms.add(name);
      }),
      emit: vi.fn(),
    } as unknown as Socket;
    gateway.handleConnection(client);
    return {
      client,
      drop: () => {
        handlers.get('disconnecting')!();
        client.connected = false;
        rooms.clear();
      },
    };
  }
  return {
    gateway,
    disconnect,
    getSnapshot,
    connectionChange,
    opponentConnection,
    socket,
    requireGuest,
    matchIdForRoom,
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('gateway seat presence', () => {
  it('tracks a JoinMatch-only socket and notifies only the opponent in that game', async () => {
    const f = fixture();
    const red = f.socket('red', 'red');
    const black = f.socket('black', 'black', new Set(['match:match']));
    const outsider = f.socket('other', 'other', new Set(['match:match']));
    const otherGame = f.socket('black-other', 'black', new Set(['match:other']));
    expect(
      await f.gateway.joinMatch(red.client, {
        matchId: 'match',
        guestId: 'black',
        side: 'BLACK',
      } as never),
    ).toMatchObject({ ok: true });
    red.drop();
    await vi.waitFor(() =>
      expect(black.client.emit).toHaveBeenCalledWith(
        ServerEvent.ConnectionState,
        expect.objectContaining({ side: 'RED' }),
      ),
    );
    expect(f.disconnect.mock.calls[0].slice(0, 2)).toEqual(['room', 'red']);
    expect(outsider.client.emit).not.toHaveBeenCalled();
    expect(otherGame.client.emit).not.toHaveBeenCalled();
  });
  it('does not mark the seat when another JoinMatch-only tab remains', async () => {
    const f = fixture();
    const first = f.socket('first', 'red');
    const second = f.socket('second', 'red');
    await f.gateway.joinMatch(first.client, { matchId: 'match' });
    await f.gateway.joinMatch(second.client, { matchId: 'match' });
    first.drop();
    await vi.waitFor(() => expect(f.disconnect).toHaveBeenCalled());
    expect(await f.disconnect.mock.results[0].value).toBeNull();
  });
  it('cleans up a socket disconnected while JoinMatch authorization was in flight', async () => {
    const f = fixture();
    const red = f.socket('red', 'red');
    let release!: (value: unknown) => void;
    f.getSnapshot.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const joined = f.gateway.joinMatch(red.client, { matchId: 'match' });
    await vi.waitFor(() => expect(f.getSnapshot).toHaveBeenCalled());
    red.drop();
    await tick();
    expect(f.disconnect).not.toHaveBeenCalled();
    release({ matchId: 'match' });
    await joined;
    await vi.waitFor(() => expect(f.disconnect).toHaveBeenCalled());
  });
  it('ignores an old disconnect callback after a replacement socket joins', async () => {
    const f = fixture();
    const old = f.socket('old', 'red');
    await f.gateway.joinMatch(old.client, { matchId: 'match' });
    const replacement = f.socket('new', 'red');
    const joined = f.gateway.joinMatch(replacement.client, { matchId: 'match' });
    old.drop();
    await joined;
    await vi.waitFor(() => expect(f.disconnect).toHaveBeenCalled());
    expect(await f.disconnect.mock.results[0].value).toBeNull();
  });
  it('waits for pending session authentication before cleaning up a disconnected join', async () => {
    const f = fixture();
    const red = f.socket('red', 'red');
    let release!: (value: { guestId: string }) => void;
    f.requireGuest.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const joined = f.gateway.joinMatch(red.client, { matchId: 'match' });
    await vi.waitFor(() => expect(f.requireGuest).toHaveBeenCalled());
    red.drop();
    await tick();
    expect(f.disconnect).not.toHaveBeenCalled();
    release({ guestId: 'red' });
    await joined;
    await vi.waitFor(() => expect(f.disconnect).toHaveBeenCalled());
  });

  it('never registers an unauthorized JoinMatch', async () => {
    const f = fixture();
    const red = f.socket('red', 'red');
    f.getSnapshot.mockRejectedValue(new Error('Denied'));
    expect(await f.gateway.joinMatch(red.client, { matchId: 'match' })).toMatchObject({
      ok: false,
    });
    expect(red.client.data.presenceRooms).toBeUndefined();
    red.drop();
    await tick();
    await tick();
    expect(f.disconnect).not.toHaveBeenCalled();
  });

  it('sends a resumed CONNECTED state to the opponent only, like RECONNECTING', async () => {
    const f = fixture();
    f.connectionChange.mockReturnValue({
      matchId: 'match',
      side: 'RED',
      connectionState: 'CONNECTED',
      disconnectedAt: null,
      policyDeadline: null,
    });
    const red = f.socket('red', 'red');
    const redTab = f.socket('red-tab', 'red', new Set(['match:match']));
    const black = f.socket('black', 'black', new Set(['room:room']));
    const outsider = f.socket('other', 'other', new Set(['match:match']));
    expect(await f.gateway.joinMatch(red.client, { matchId: 'match' })).toMatchObject({
      ok: true,
    });
    expect(black.client.emit).toHaveBeenCalledWith(
      ServerEvent.ConnectionState,
      expect.objectContaining({ side: 'RED', connectionState: 'CONNECTED' }),
    );
    expect(red.client.emit).not.toHaveBeenCalled();
    expect(redTab.client.emit).not.toHaveBeenCalled();
    expect(outsider.client.emit).not.toHaveBeenCalled();
  });

  it('sends the opponent reconnect state to the rejoining socket only', async () => {
    const f = fixture();
    const state = {
      matchId: 'match',
      side: 'BLACK',
      connectionState: 'RECONNECTING',
      disconnectedAt: 'then',
      policyDeadline: 'later',
    };
    f.opponentConnection.mockReturnValue(state);
    const red = f.socket('red', 'red');
    const redTab = f.socket('red-tab', 'red', new Set(['match:match']));
    expect(await f.gateway.joinMatch(red.client, { matchId: 'match' })).toMatchObject({
      ok: true,
    });
    expect(red.client.emit).toHaveBeenCalledWith(ServerEvent.ConnectionState, state);
    expect(redTab.client.emit).not.toHaveBeenCalled();
  });

  it('does not queue a waiting-room disconnect behind unrelated match work', async () => {
    const f = fixture();
    f.matchIdForRoom.mockResolvedValue(null);
    const red = f.socket('red', 'red', new Set(['room:room']));
    const blocker = f.socket('blocker', 'other');
    f.getSnapshot.mockReturnValue(new Promise(() => undefined));
    void f.gateway.joinMatch(blocker.client, {} as never);
    await vi.waitFor(() => expect(f.getSnapshot).toHaveBeenCalled());
    red.drop();
    await vi.waitFor(() => expect(f.disconnect).toHaveBeenCalled());
  });

  it('tracks each guest socket until it drops, then notifies the opponent once', async () => {
    const f = fixture();
    const red = f.socket('red', 'red', new Set(['room:room']));
    const staleRed = f.socket('red-old', 'red', new Set(['room:room']));
    const black = f.socket('black', 'black', new Set(['room:room']));
    staleRed.drop();
    await vi.waitFor(() => expect(f.disconnect).toHaveBeenCalledTimes(1));
    expect(await f.disconnect.mock.results[0].value).toBeNull();
    red.drop();
    await vi.waitFor(() =>
      expect(black.client.emit).toHaveBeenCalledWith(
        ServerEvent.ConnectionState,
        expect.objectContaining({ side: 'RED' }),
      ),
    );
    expect(black.client.emit).toHaveBeenCalledTimes(1);
  });
});
