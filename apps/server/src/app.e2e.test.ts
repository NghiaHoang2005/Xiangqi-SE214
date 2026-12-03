import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { INITIAL_FEN, createInitialPosition, parseFen, stateHash } from '@xiangqi/rules';
import {
  ClientEvent,
  GUEST_SESSION_COOKIE,
  SIDE_PREFERENCES,
  ServerEvent,
  SystemEvent,
  TIME_CONTROL_PRESETS,
  isValidJoinCode,
  type Ack,
  type ClientEventContracts,
  type MatchSnapshot,
  type MatchStartedPayload,
  type MoveAcceptedPayload,
  type PingResult,
  type RoomView,
  type Side,
  type SubmitMoveRequest,
} from '@xiangqi/shared';
import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { PrismaService } from './database/prisma.service';
import { RoomService } from './modules/room/room.service';
import { TEST_DATABASE_URL, hasTestDb, resetTestDatabase } from './test/test-db';

describe.skipIf(!hasTestDb)('server (e2e)', () => {
  let app: INestApplication;
  let baseUrl: string;

  async function connectGuest(nickname: string) {
    const response = await fetch(`${baseUrl}/api/guest-session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname }),
    });
    expect(response.status).toBe(201);
    const { guestId } = await response.json();
    const cookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
    return { guestId, cookie, socket: connectSocket(cookie) };
  }

  function connectSocket(cookie: string): Socket {
    return io(baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { cookie },
    });
  }

  function nextEvent<T>(socket: Socket, event: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.off(event, onEvent);
        reject(new Error(`Timed out waiting for ${event}`));
      }, 2000);
      function onEvent(payload: T) {
        clearTimeout(timer);
        resolve(payload);
      }
      socket.once(event, onEvent);
    });
  }

  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = configureApp(moduleRef.createNestApplication());
    app.useLogger(false);
    await app.listen(0);
    const { port } = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('answers /api/health and returns a request id header', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it('echoes a safe client request id', async () => {
    const res = await fetch(`${baseUrl}/api/health`, {
      headers: { 'x-request-id': 'client_abc123' },
    });
    expect(res.headers.get('x-request-id')).toBe('client_abc123');
  });

  it('returns unknown routes as an ApiError body', async () => {
    const res = await fetch(`${baseUrl}/api/does-not-exist`, {
      headers: { 'x-request-id': 'client_404test' },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'NOT_FOUND', requestId: 'client_404test' });
  });

  it('acknowledges a Socket.IO ping', async () => {
    const socket: Socket = io(baseUrl, { transports: ['websocket'], reconnection: false });
    try {
      const ack: Ack<PingResult> = await socket.timeout(2000).emitWithAck(SystemEvent.Ping, {
        requestId: 'ping_12345678',
      });
      expect(ack.ok).toBe(true);
      expect(ack.requestId).toBe('ping_12345678');
      if (ack.ok) expect(typeof ack.data.serverTime).toBe('number');
    } finally {
      socket.close();
    }
  });

  it('creates a guest, reuses its cookie, and keeps the token out of storage and response bodies', async () => {
    const url = `${baseUrl}/api/guest-session`;
    const created = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: '  Kỳ   thủ  ' }),
    });
    const session = await created.json();
    expect(created.status).toBe(201);
    expect(session).toEqual({
      guestId: expect.stringMatching(/^[\da-f-]{36}$/),
      nickname: 'Kỳ thủ',
      expiresAt: expect.any(String),
    });
    const setCookie = created.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(
      new RegExp(`^${GUEST_SESSION_COOKIE}=[\\w-]{43}; Max-Age=2592000; Path=/`),
    );
    expect(setCookie).toContain('HttpOnly; Secure; SameSite=Lax');
    const cookie = setCookie.split(';')[0];
    const token = cookie.slice(GUEST_SESSION_COOKIE.length + 1);
    const db = app.get(PrismaService);
    const stored = await db.guestSession.findUniqueOrThrow({ where: { guestId: session.guestId } });
    expect(stored.reconnectTokenHash).toBe(createHash('sha256').update(token).digest('hex'));

    const reused = await fetch(url, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'Ignored on reuse' }),
    });
    expect(reused.status).toBe(200);
    expect(await reused.json()).toMatchObject({ guestId: session.guestId, nickname: 'Kỳ thủ' });

    const updated = await fetch(`${url}/me`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'Người chơi' }),
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      guestId: session.guestId,
      nickname: 'Người chơi',
    });

    const current = await fetch(`${url}/me`, { headers: { cookie } });
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({
      guestId: session.guestId,
      nickname: 'Người chơi',
    });

    await db.guestSession.update({
      where: { guestId: session.guestId },
      data: { expiresAt: new Date(0) },
    });
    const expired = await fetch(`${url}/me`, { headers: { cookie } });
    expect(expired.status).toBe(401);
    expect(await expired.json()).toMatchObject({ code: 'ACCESS_DENIED' });
    const replacement = await fetch(url, { method: 'POST', headers: { cookie } });
    expect(replacement.status).toBe(201);
    expect((await replacement.json()).guestId).not.toBe(session.guestId);
  });

  it('rejects an invalid nickname and missing guest credentials', async () => {
    const invalid = await fetch(`${baseUrl}/api/guest-session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'A' }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { field: 'nickname' },
    });
    const missing = await fetch(`${baseUrl}/api/guest-session/me`);
    expect(missing.status).toBe(401);
    expect(await missing.json()).toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('creates a private room, persists the host seat and only allows the host to close it', async () => {
    const host = await connectGuest('Room host');
    const other = await connectGuest('Other guest');
    const anonymous = io(baseUrl, { transports: ['websocket'], reconnection: false });
    const timeControl = { initialMinutes: 10, incrementSeconds: 5 };
    try {
      const denied = await anonymous.timeout(2000).emitWithAck(ClientEvent.CreateRoom, {
        timeControl,
        preferredSide: 'BLACK',
      });
      expect(denied).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });

      const invalid = await host.socket.timeout(2000).emitWithAck(ClientEvent.CreateRoom, {
        timeControl: { initialMinutes: 7, incrementSeconds: 0 },
        preferredSide: 'RED',
      });
      expect(invalid).toMatchObject({
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          details: { field: 'timeControl', allowed: expect.any(Array) },
        },
      });

      const created: Ack<RoomView> = await host.socket
        .timeout(2000)
        .emitWithAck(ClientEvent.CreateRoom, {
          timeControl,
          preferredSide: 'BLACK',
          requestId: 'create_12345',
        });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error('CreateRoom failed');
      expect(created.requestId).toBe('create_12345');
      const { roomId, joinCode } = created.data;
      expect(roomId).toMatch(/^[\w-]{43}$/);
      expect(isValidJoinCode(joinCode)).toBe(true);
      expect(created.data).toMatchObject({
        status: 'WAITING',
        timeControl,
        hostGuestId: host.guestId,
        hostSide: 'BLACK',
        yourSide: 'BLACK',
        seats: [{ guestId: host.guestId, side: 'BLACK', connectionState: 'CONNECTED' }],
        matchId: null,
      });
      const seat = await app.get(PrismaService).roomSeat.findUnique({
        where: { roomId_side: { roomId, side: 'BLACK' } },
      });
      expect(seat?.guestId).toBe(host.guestId);

      const forbidden = await other.socket
        .timeout(2000)
        .emitWithAck(ClientEvent.CloseRoom, { roomId });
      expect(forbidden).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
      const update = nextEvent<RoomView>(host.socket, ServerEvent.RoomUpdated);
      const closed = await host.socket.timeout(2000).emitWithAck(ClientEvent.CloseRoom, { roomId });
      expect(closed).toMatchObject({ ok: true, data: { roomId, status: 'CLOSED' } });
      await expect(update).resolves.toMatchObject({ roomId, status: 'CLOSED', yourSide: 'BLACK' });
    } finally {
      host.socket.close();
      other.socket.close();
      anonymous.close();
    }
  });

  describe('SCRUM-145 CreateRoom configuration', () => {
    const validTimeControl = { initialMinutes: 10, incrementSeconds: 5 };
    const requestId = 'scrum145_create';
    const presets = [5, 10, 15].flatMap((initialMinutes) =>
      [0, 5].map((incrementSeconds) => ({ initialMinutes, incrementSeconds })),
    );

    it.each(
      presets.flatMap((timeControl) =>
        (['RED', 'BLACK', 'RANDOM'] as const).map((preferredSide) => ({
          ...timeControl,
          preferredSide,
        })),
      ),
    )(
      'creates a waiting room with $initialMinutes min, $incrementSeconds sec and $preferredSide',
      async ({ initialMinutes, incrementSeconds, preferredSide }) => {
        const { guestId, socket } = await connectGuest('Room QA host');
        const timeControl = { initialMinutes, incrementSeconds };
        try {
          const ack: Ack<RoomView> = await socket
            .timeout(2000)
            .emitWithAck(ClientEvent.CreateRoom, {
              timeControl,
              preferredSide,
              requestId,
            });
          expect(ack.ok).toBe(true);
          if (!ack.ok) throw new Error(`CreateRoom failed: ${ack.error.code}`);
          expect(ack.requestId).toBe(requestId);
          const { roomId, joinCode, hostSide } = ack.data;
          expect(roomId).toMatch(/^[\w-]{43}$/);
          expect(isValidJoinCode(joinCode)).toBe(true);
          if (preferredSide === 'RANDOM') expect(['RED', 'BLACK']).toContain(hostSide);
          else expect(hostSide).toBe(preferredSide);
          expect(ack.data).toMatchObject({
            status: 'WAITING',
            hostGuestId: guestId,
            yourSide: hostSide,
            timeControl,
            matchId: null,
            seats: [{ guestId, side: hostSide, connectionState: 'CONNECTED' }],
          });
          const room = await app.get(PrismaService).room.findUniqueOrThrow({
            where: { roomId },
            include: { seats: true },
          });
          expect(room).toMatchObject({
            status: 'WAITING',
            hostGuestId: guestId,
            preferredSide,
            timeControl,
            joinCode,
            seats: [{ guestId, side: hostSide }],
          });
        } finally {
          socket.close();
        }
      },
    );

    it.each([
      { field: 'timeControl', label: 'missing time control', value: undefined },
      { field: 'timeControl', label: 'null time control', value: null },
      {
        field: 'timeControl',
        label: 'unsupported initial minutes',
        value: { initialMinutes: 7, incrementSeconds: 0 },
      },
      {
        field: 'timeControl',
        label: 'unsupported increment',
        value: { initialMinutes: 10, incrementSeconds: 2 },
      },
      {
        field: 'timeControl',
        label: 'string initial minutes',
        value: { initialMinutes: '10', incrementSeconds: 5 },
      },
      { field: 'timeControl', label: 'missing increment', value: { initialMinutes: 10 } },
      { field: 'preferredSide', label: 'missing side', value: undefined },
      { field: 'preferredSide', label: 'null side', value: null },
      { field: 'preferredSide', label: 'unknown side', value: 'BLUE' },
      { field: 'preferredSide', label: 'lowercase side', value: 'red' },
    ])('rejects $label without persisting a room or seat', async ({ field, value }) => {
      const { socket } = await connectGuest('Room QA host');
      const db = app.get(PrismaService);
      try {
        const countsBefore = await Promise.all([db.room.count(), db.roomSeat.count()]);
        const ack: Ack<RoomView> = await socket.timeout(2000).emitWithAck(ClientEvent.CreateRoom, {
          timeControl: validTimeControl,
          preferredSide: 'RED',
          [field]: value,
          requestId,
        });
        expect(ack).toMatchObject({
          ok: false,
          requestId,
          error: {
            code: 'VALIDATION_FAILED',
            requestId,
            details: {
              field,
              allowed: field === 'timeControl' ? TIME_CONTROL_PRESETS : SIDE_PREFERENCES,
            },
          },
        });
        expect(ack).not.toHaveProperty('data');
        expect(await Promise.all([db.room.count(), db.roomSeat.count()])).toEqual(countsBefore);
      } finally {
        socket.close();
      }
    });
  });

  it('allocates the last seat once under concurrent joins and starts the same match for both players', async () => {
    const host = await connectGuest('Host player');
    const first = await connectGuest('First challenger');
    const second = await connectGuest('Second challenger');
    try {
      const created: Ack<RoomView> = await host.socket
        .timeout(2000)
        .emitWithAck(ClientEvent.CreateRoom, {
          timeControl: { initialMinutes: 5, incrementSeconds: 0 },
          preferredSide: 'BLACK',
        });
      if (!created.ok) throw new Error('CreateRoom failed');
      const { roomId, joinCode } = created.data;
      const hostUpdate = nextEvent<RoomView>(host.socket, ServerEvent.RoomUpdated);
      const hostStarted = nextEvent<MatchStartedPayload>(host.socket, ServerEvent.MatchStarted);
      const receivedMatches = new Map<string, MatchStartedPayload>();
      const receivedRooms = new Map<string, RoomView>();
      for (const guest of [first, second]) {
        guest.socket.on(ServerEvent.MatchStarted, (match: MatchStartedPayload) => {
          receivedMatches.set(guest.guestId, match);
        });
        guest.socket.on(ServerEvent.RoomUpdated, (room: RoomView) => {
          receivedRooms.set(guest.guestId, room);
        });
      }

      const joinByCode = `${joinCode.slice(0, 4)}-${joinCode.slice(4)}`.toLowerCase();
      const joins: Array<Ack<RoomView>> = await Promise.all([
        first.socket.timeout(2000).emitWithAck(ClientEvent.JoinRoom, { joinCode: joinByCode }),
        second.socket.timeout(2000).emitWithAck(ClientEvent.JoinRoom, { roomId }),
      ]);
      expect(joins.filter((join) => join.ok)).toHaveLength(1);
      const winningIndex = joins.findIndex((join) => join.ok);
      const winner = [first, second][winningIndex];
      const [accepted, refused] = [joins[winningIndex], joins[1 - winningIndex]];
      if (!accepted.ok) throw new Error('JoinRoom failed');
      expect(refused).toMatchObject({ ok: false, error: { code: 'ROOM_FULL' } });
      const matchId = accepted.data.matchId;
      expect(accepted.data).toMatchObject({ roomId, status: 'STARTED', yourSide: 'RED' });

      await expect(hostUpdate).resolves.toMatchObject({
        roomId,
        matchId,
        status: 'STARTED',
        yourSide: 'BLACK',
      });
      const started = await hostStarted;
      expect(started).toMatchObject({
        roomId,
        matchId,
        version: 0,
        turn: 'RED',
        fen: INITIAL_FEN,
        clocks: { redMs: 300_000, blackMs: 300_000 },
        players: { RED: { guestId: winner.guestId }, BLACK: { guestId: host.guestId } },
      });
      await expect.poll(() => receivedMatches.get(winner.guestId)).toEqual(started);
      expect(receivedRooms.get(winner.guestId)).toMatchObject({ matchId, yourSide: 'RED' });

      const retried = await winner.socket
        .timeout(2000)
        .emitWithAck(ClientEvent.JoinRoom, { roomId });
      expect(retried).toMatchObject({ ok: true, data: { matchId, yourSide: 'RED' } });
      const db = app.get(PrismaService);
      expect(await db.roomSeat.findMany({ where: { roomId }, orderBy: { side: 'asc' } })).toEqual([
        expect.objectContaining({ side: 'RED', guestId: winner.guestId }),
        expect.objectContaining({ side: 'BLACK', guestId: host.guestId }),
      ]);
      expect(await db.match.findMany({ where: { roomId } })).toMatchObject([
        {
          matchId,
          version: 0,
          mode: 'PVP',
          turn: 'RED',
          snapshot: createInitialPosition(),
          redGuestId: winner.guestId,
          blackGuestId: host.guestId,
        },
      ]);
    } finally {
      host.socket.close();
      first.socket.close();
      second.socket.close();
    }
  });

  describe('SCRUM-148 JoinRoom concurrency and capacity', () => {
    async function createWaitingRoom(socket: Socket) {
      const ack: Ack<RoomView> = await socket.timeout(2000).emitWithAck(ClientEvent.CreateRoom, {
        timeControl: { initialMinutes: 5, incrementSeconds: 0 },
        preferredSide: 'RED',
      });
      if (!ack.ok) throw new Error(`CreateRoom failed: ${ack.error.code}`);
      return ack.data;
    }

    it('returns the same seat and match when two sockets use the same guest session concurrently', async () => {
      const host = await connectGuest('Room host');
      const guest = await connectGuest('Joining guest');
      const secondSocket = connectSocket(guest.cookie);
      try {
        const { roomId, joinCode } = await createWaitingRoom(host.socket);
        const joins: Array<Ack<RoomView>> = await Promise.all([
          guest.socket.timeout(2000).emitWithAck(ClientEvent.JoinRoom, { roomId }),
          secondSocket.timeout(2000).emitWithAck(ClientEvent.JoinRoom, { joinCode }),
        ]);
        const [first, second] = joins;
        if (!first.ok || !second.ok) throw new Error('Both sockets should receive a seat');
        const { matchId } = first.data;
        expect(matchId).toEqual(expect.any(String));
        for (const { data } of [first, second]) {
          expect(data).toMatchObject({ roomId, matchId, status: 'STARTED', yourSide: 'BLACK' });
        }
        const db = app.get(PrismaService);
        expect(await db.roomSeat.findMany({ where: { roomId } })).toHaveLength(2);
        expect(
          await db.roomSeat.findUnique({ where: { roomId_side: { roomId, side: 'BLACK' } } }),
        ).toMatchObject({ guestId: guest.guestId });
        expect(await db.match.findMany({ where: { roomId } })).toMatchObject([
          { matchId, redGuestId: host.guestId, blackGuestId: guest.guestId },
        ]);
      } finally {
        secondSocket.close();
        guest.socket.close();
        host.socket.close();
      }
    });

    it('rejects a late guest by room ID and join code without changing seats or the match', async () => {
      const host = await connectGuest('Room host');
      const guest = await connectGuest('Joining guest');
      const late = await connectGuest('Late guest');
      try {
        const { roomId, joinCode } = await createWaitingRoom(host.socket);
        const joined: Ack<RoomView> = await guest.socket
          .timeout(2000)
          .emitWithAck(ClientEvent.JoinRoom, { roomId });
        if (!joined.ok) throw new Error(`JoinRoom failed: ${joined.error.code}`);
        expect(joined.data).toMatchObject({ status: 'STARTED', matchId: expect.any(String) });

        const db = app.get(PrismaService);
        const snapshot = () =>
          Promise.all([
            db.room.findUniqueOrThrow({
              where: { roomId },
              include: { seats: { orderBy: { side: 'asc' } } },
            }),
            db.match.findMany({ where: { roomId } }),
          ]);
        const before = await snapshot();
        for (const [request, requestId] of [
          [{ roomId }, 'join_full_by_id'],
          [{ joinCode }, 'join_full_by_code'],
        ] as const) {
          const ack: Ack<RoomView> = await late.socket
            .timeout(2000)
            .emitWithAck(ClientEvent.JoinRoom, { ...request, requestId });
          expect(ack).toMatchObject({
            ok: false,
            requestId,
            error: { code: 'ROOM_FULL', requestId },
          });
          expect(ack).not.toHaveProperty('data');
          expect(await snapshot()).toEqual(before);
        }
      } finally {
        late.socket.close();
        guest.socket.close();
        host.socket.close();
      }
    });
  });

  describe('SCRUM-161 SubmitMove (US-20)', () => {
    let matchId: string;
    let initial: MatchSnapshot;
    const players = new Map<Side, Socket>();
    const deliveries = new Map<Side, MoveAcceptedPayload[]>();

    function request<E extends keyof ClientEventContracts>(
      side: Side,
      event: E,
      data: ClientEventContracts[E]['request'],
    ): Promise<Ack<ClientEventContracts[E]['ack']>> {
      return players.get(side)!.timeout(2000).emitWithAck(event, data);
    }

    function accepted<T>(ack: Ack<T>): T {
      if (!ack.ok) throw new Error(`Expected successful Ack, received ${ack.error.code}`);
      return ack.data;
    }

    function move(side: Side, version: number): SubmitMoveRequest {
      const rank = side === 'RED' ? 3 : 6;
      return {
        matchId,
        moveId: randomUUID(),
        version,
        from: { file: 0, rank },
        to: { file: 0, rank: side === 'RED' ? rank + 1 : rank - 1 },
      };
    }

    function submit(side: Side, body: SubmitMoveRequest) {
      return request(side, ClientEvent.SubmitMove, body);
    }

    async function storedState() {
      const db = app.get(PrismaService);
      return Promise.all([
        db.match.findUniqueOrThrow({ where: { matchId } }),
        db.move.findMany({ where: { matchId }, orderBy: { ply: 'asc' } }),
      ]);
    }

    async function expectCommitted(...moves: MoveAcceptedPayload[]) {
      const [match, rows] = await storedState();
      expect(rows).toHaveLength(moves.length);
      for (const [index, payload] of moves.entries()) {
        expect(payload.ply).toBe(index + 1);
        expect(payload.version).toBe(index + 1);
        expect(payload.stateHash).toBe(stateHash(parseFen(payload.fen)));
        expect(rows[index]).toMatchObject({
          moveId: payload.moveId,
          ply: payload.ply,
          version: payload.version,
          fromSquare: payload.from,
          toSquare: payload.to,
          fen: payload.fen,
          stateHash: payload.stateHash,
          clockAfter: payload.clocks,
          createdAt: new Date(payload.committedAt),
        });
      }
      const last = moves[moves.length - 1];
      expect(match).toMatchObject({
        version: last.version,
        turn: last.turn,
        snapshot: parseFen(last.fen),
        clocks: last.clocks,
      });
    }

    function expectRejected(
      ack: Ack<MoveAcceptedPayload>,
      code: 'NOT_YOUR_TURN' | 'STALE_STATE',
      rejected: SubmitMoveRequest,
      { version, ply, turn, fen, stateHash, lastMove }: MatchSnapshot,
    ) {
      expect(ack).toMatchObject({
        ok: false,
        error: {
          code,
          details: {
            moveId: rejected.moveId,
            snapshot: {
              matchId,
              status: 'IN_PROGRESS',
              version,
              ply,
              turn,
              fen,
              stateHash,
              lastMove,
            },
          },
        },
      });
    }

    async function expectDeliveries(...moves: MoveAcceptedPayload[]) {
      // A ping Ack follows earlier packets on the same socket.
      await Promise.all(
        Array.from(players.values(), (socket) =>
          socket.timeout(2000).emitWithAck(SystemEvent.Ping, {}),
        ),
      );
      for (const events of deliveries.values()) expect(events).toEqual(moves);
    }

    beforeEach(async () => {
      players.set('RED', (await connectGuest('Red submitter')).socket);
      players.set('BLACK', (await connectGuest('Black submitter')).socket);
      const room = accepted(
        await request('RED', ClientEvent.CreateRoom, {
          timeControl: { initialMinutes: 10, incrementSeconds: 0 },
          preferredSide: 'RED',
        }),
      );
      const joined = accepted(
        await request('BLACK', ClientEvent.JoinRoom, { roomId: room.roomId }),
      );
      if (!joined.matchId) throw new Error('Expected JoinRoom to start a match');
      matchId = joined.matchId;
      for (const [side, socket] of players) {
        const events: MoveAcceptedPayload[] = [];
        deliveries.set(side, events);
        socket.on(ServerEvent.MoveAccepted, (payload) => events.push(payload));
        const snapshot = accepted(await request(side, ClientEvent.JoinMatch, { matchId }));
        expect(snapshot).toMatchObject({ version: 0, ply: 0, turn: 'RED', fen: INITIAL_FEN });
        if (side === 'RED') initial = snapshot;
      }
    });

    afterEach(() => {
      for (const socket of players.values()) socket.close();
      players.clear();
      deliveries.clear();
    });

    it('returns the original Ack for concurrent duplicates and a later retry (UC-06 E3)', async () => {
      const redMove = move('RED', 0);
      const [first, duplicate] = await Promise.all([
        submit('RED', redMove),
        submit('RED', redMove),
      ]);
      const red = accepted(first);
      expect(accepted(duplicate)).toEqual(red);
      expect(red).toMatchObject({ moveId: redMove.moveId, side: 'RED', turn: 'BLACK' });
      await expectCommitted(red);
      await expectDeliveries(red);

      const black = accepted(await submit('BLACK', move('BLACK', 1)));
      expect(accepted(await submit('RED', redMove))).toEqual(red);
      await expectCommitted(red, black);
      await expectDeliveries(red, black);
    });

    it('rejects a valid Black move on Red’s turn without committing or broadcasting', async () => {
      const before = await storedState();
      const blackMove = move('BLACK', 0);
      expectRejected(await submit('BLACK', blackMove), 'NOT_YOUR_TURN', blackMove, initial);
      expect(await storedState()).toEqual(before);
      await expectDeliveries();
    });

    it('returns the latest snapshot for an old version and accepts the move after resync', async () => {
      const red = accepted(await submit('RED', move('RED', 0)));
      const latest = accepted(await request('BLACK', ClientEvent.JoinMatch, { matchId }));
      expect(latest).toMatchObject({
        version: 1,
        ply: 1,
        turn: 'BLACK',
        fen: red.fen,
        stateHash: red.stateHash,
        lastMove: { from: red.from, to: red.to },
      });
      const before = await storedState();
      const blackMove = move('BLACK', 0);
      expectRejected(await submit('BLACK', blackMove), 'STALE_STATE', blackMove, latest);
      expect(await storedState()).toEqual(before);
      await expectDeliveries(red);

      const black = accepted(await submit('BLACK', { ...blackMove, version: latest.version }));
      expect(black).toMatchObject({ moveId: blackMove.moveId, side: 'BLACK', turn: 'RED' });
      await expectCommitted(red, black);
      await expectDeliveries(red, black);
    });

    it('commits only one of two competing move IDs at the same version', async () => {
      const first = move('RED', 0);
      const second = { ...move('RED', 0), from: { file: 2, rank: 3 }, to: { file: 2, rank: 4 } };
      const responses = await Promise.all([submit('RED', first), submit('RED', second)]);
      const [winner] = responses.flatMap((ack) => (ack.ok ? [ack.data] : []));
      expect(responses.filter((ack) => ack.ok)).toHaveLength(1);
      expect([first.moveId, second.moveId]).toContain(winner.moveId);
      const rejectedIndex = winner.moveId === first.moveId ? 1 : 0;
      const latest = accepted(await request('RED', ClientEvent.JoinMatch, { matchId }));
      expect(latest).toMatchObject({ version: 1, ply: 1, turn: 'BLACK', fen: winner.fen });
      expectRejected(
        responses[rejectedIndex],
        'STALE_STATE',
        [first, second][rejectedIndex],
        latest,
      );
      await expectCommitted(winner);
      await expectDeliveries(winner);
    });
  });

  it('rejects unknown join codes and closed or expired rooms', async () => {
    const host = await connectGuest('Waiting host');
    const guest = await connectGuest('Waiting guest');
    try {
      const missing = await guest.socket
        .timeout(2000)
        .emitWithAck(ClientEvent.JoinRoom, { joinCode: 'wrong-code' });
      expect(missing).toMatchObject({ ok: false, error: { code: 'ROOM_NOT_FOUND' } });
      const created: Ack<RoomView> = await host.socket
        .timeout(2000)
        .emitWithAck(ClientEvent.CreateRoom, {
          timeControl: { initialMinutes: 15, incrementSeconds: 5 },
          preferredSide: 'RANDOM',
        });
      if (!created.ok) throw new Error('CreateRoom failed');
      const { roomId, joinCode } = created.data;
      await host.socket.timeout(2000).emitWithAck(ClientEvent.CloseRoom, { roomId });
      const closed = await guest.socket
        .timeout(2000)
        .emitWithAck(ClientEvent.JoinRoom, { joinCode });
      expect(closed).toMatchObject({ ok: false, error: { code: 'ROOM_EXPIRED' } });

      await app.get(PrismaService).room.update({
        where: { roomId },
        data: { status: 'WAITING', expiresAt: new Date(0) },
      });
      const expired = await guest.socket
        .timeout(2000)
        .emitWithAck(ClientEvent.JoinRoom, { roomId });
      expect(expired).toMatchObject({ ok: false, error: { code: 'ROOM_EXPIRED' } });
    } finally {
      host.socket.close();
      guest.socket.close();
    }
  });

  it('expires idle waiting rooms once and keeps rooms whose idle timer has not elapsed', async () => {
    const host = await connectGuest('Idle room host');
    try {
      const rooms = app.get(RoomService);
      const config = {
        timeControl: { initialMinutes: 5, incrementSeconds: 0 },
        preferredSide: 'RED',
      } as const;
      const idle = await rooms.create(host.guestId, config);
      const fresh = await rooms.create(host.guestId, config);
      const now = new Date();
      const db = app.get(PrismaService);
      await db.room.update({ where: { roomId: idle.roomId }, data: { expiresAt: now } });

      const expired = await rooms.expireWaitingRooms(now);
      expect(expired).toContainEqual(
        expect.objectContaining({ roomId: idle.roomId, status: 'EXPIRED' }),
      );
      expect(expired.some((room) => room.roomId === fresh.roomId)).toBe(false);
      expect(await rooms.expireWaitingRooms(now)).toEqual([]);
      expect(await db.room.findUnique({ where: { roomId: fresh.roomId } })).toMatchObject({
        status: 'WAITING',
      });
    } finally {
      host.socket.close();
    }
  });
});
