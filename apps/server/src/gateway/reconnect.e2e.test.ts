import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { INITIAL_FEN, parseFen, stateHash } from '@xiangqi/rules';
import {
  ClientEvent,
  GUEST_SESSION_COOKIE,
  ServerEvent,
  SystemEvent,
  type Ack,
  type ClientEventContracts,
  type ConnectionStatePayload,
  type GameEndedPayload,
  type MoveAcceptedPayload,
  type Side,
  type SubmitMoveRequest,
} from '@xiangqi/shared';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../app.module';
import { configureApp } from '../bootstrap';
import { PrismaService } from '../database/prisma.service';
import { ClockScheduler } from '../modules/clock/clock.scheduler';
import { ClockService, type StoredClocks } from '../modules/clock/clock.service';
import { TEST_DATABASE_URL, hasTestDb, resetTestDatabase } from '../test/test-db';

describe.skipIf(!hasTestDb)('SCRUM-183 reconnect window and credentials (API E2E)', () => {
  let app: INestApplication;
  let db: PrismaService;
  let baseUrl: string;
  let nowMs = Date.now();
  let sweep: () => Promise<void>;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = configureApp(module.createNestApplication());
    app.useLogger(false);
    db = app.get(PrismaService);
    vi.spyOn(app.get(ClockService), 'now').mockImplementation(() => new Date(nowMs));
    // Control when the real gateway sweep runs so the deadline cases do not depend on timing.
    vi.spyOn(app.get(ClockScheduler), 'start').mockImplementation((run) => {
      sweep = run;
    });
    await app.listen(0);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterEach(() => {
    for (const socket of sockets) socket.close();
    sockets.clear();
  });

  afterAll(async () => {
    await app?.close();
    vi.restoreAllMocks();
  });

  function connect(cookie: string) {
    const socket = io(baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { cookie },
    });
    sockets.add(socket);

    const connections: ConnectionStatePayload[] = [];
    const moves: MoveAcceptedPayload[] = [];
    const ends: GameEndedPayload[] = [];
    socket.on(ServerEvent.ConnectionState, (payload) => connections.push(payload));
    socket.on(ServerEvent.MoveAccepted, (payload) => moves.push(payload));
    socket.on(ServerEvent.GameEnded, (payload) => ends.push(payload));
    return { socket, connections, moves, ends };
  }

  async function guest() {
    const response = await fetch(`${baseUrl}/api/guest-session`, { method: 'POST' });
    expect(response.status).toBe(201);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    if (!cookie) throw new Error('Guest session did not set a cookie');
    const { guestId } = (await response.json()) as { guestId: string };
    return { ...connect(cookie), cookie, guestId };
  }

  function request<E extends keyof ClientEventContracts>(
    socket: Socket,
    event: E,
    body: ClientEventContracts[E]['request'],
  ): Promise<Ack<ClientEventContracts[E]['ack']>> {
    return socket.timeout(3000).emitWithAck(event, body);
  }

  function accepted<T>(ack: Ack<T>): T {
    if (!ack.ok) throw new Error(`Expected successful Ack, received ${ack.error.code}`);
    return ack.data;
  }

  function redSeat(roomId: string) {
    return db.roomSeat.findUniqueOrThrow({ where: { roomId_side: { roomId, side: 'RED' } } });
  }

  async function startMatch() {
    const red = await guest();
    const black = await guest();
    const { roomId } = accepted(
      await request(red.socket, ClientEvent.CreateRoom, {
        timeControl: { initialMinutes: 15, incrementSeconds: 0 },
        preferredSide: 'RED',
      }),
    );
    const { matchId } = accepted(await request(black.socket, ClientEvent.JoinRoom, { roomId }));
    if (!matchId) throw new Error('Expected a match after the second seat joined');

    const match = await db.match.findUniqueOrThrow({ where: { matchId } });
    const startMs = Date.parse((match.clocks as unknown as StoredClocks).turnStartedAt);
    expect(Number.isFinite(startMs)).toBe(true);
    nowMs = startMs;
    for (const player of [red, black]) {
      const original = accepted(await request(player.socket, ClientEvent.JoinMatch, { matchId }));
      expect(original).toMatchObject({
        status: 'IN_PROGRESS',
        version: 0,
        ply: 0,
        fen: INITIAL_FEN,
        history: [],
        players: { RED: { guestId: red.guestId }, BLACK: { guestId: black.guestId } },
      });
    }
    return { red, black, roomId, matchId };
  }

  type Game = Awaited<ReturnType<typeof startMatch>>;

  async function disconnectRed({ red, black, roomId, matchId }: Game) {
    red.socket.disconnect();
    await vi.waitFor(() =>
      expect(black.connections).toContainEqual(
        expect.objectContaining({ matchId, side: 'RED', connectionState: 'RECONNECTING' }),
      ),
    );
    const event = black.connections.find(
      (item) =>
        item.matchId === matchId && item.side === 'RED' && item.connectionState === 'RECONNECTING',
    );
    if (!event || event.connectionState !== 'RECONNECTING') {
      throw new Error('Expected the reconnect deadline for Red');
    }
    expect(Date.parse(event.policyDeadline) - Date.parse(event.disconnectedAt)).toBe(600_000);
    expect(await redSeat(roomId)).toMatchObject({
      guestId: red.guestId,
      connectionState: 'RECONNECTING',
      disconnectedAt: new Date(event.disconnectedAt),
    });
    return event;
  }

  function soldierMove({ matchId }: Game, side: Side, version: number): SubmitMoveRequest {
    return {
      matchId,
      moveId: randomUUID(),
      version,
      from: { file: 0, rank: side === 'RED' ? 3 : 6 },
      to: { file: 0, rank: side === 'RED' ? 4 : 5 },
    };
  }

  it('restores the same seat 1 ms before the deadline and returns only missing committed moves', async () => {
    const game = await startMatch();
    const { red, black, matchId, roomId } = game;
    const firstRequest = soldierMove(game, 'RED', 0);
    nowMs += 1_000;
    const first = accepted(await request(red.socket, ClientEvent.SubmitMove, firstRequest));
    const { policyDeadline } = await disconnectRed(game);

    nowMs += 750;
    const second = accepted(
      await request(black.socket, ClientEvent.SubmitMove, soldierMove(game, 'BLACK', 1)),
    );
    const resumed = connect(red.cookie);
    nowMs = Date.parse(policyDeadline) - 1;
    const snapshot = accepted(
      await request(resumed.socket, ClientEvent.JoinMatch, { matchId, afterPly: 1 }),
    );
    expect(snapshot).toMatchObject({
      matchId,
      status: 'IN_PROGRESS',
      result: null,
      turn: 'RED',
      version: 2,
      ply: 2,
      fen: second.fen,
      stateHash: stateHash(parseFen(second.fen)),
      lastMove: { from: second.from, to: second.to },
      clocks: {
        redMs: second.clocks.redMs - (nowMs - Date.parse(second.committedAt)),
        blackMs: second.clocks.blackMs,
      },
      players: { RED: { guestId: red.guestId }, BLACK: { guestId: black.guestId } },
    });
    expect(snapshot.history).toEqual([second]);

    expect(await redSeat(roomId)).toMatchObject({
      guestId: red.guestId,
      connectionState: 'CONNECTED',
      disconnectedAt: null,
    });
    expect(accepted(await request(resumed.socket, ClientEvent.SubmitMove, firstRequest))).toEqual(
      first,
    );
    const full = accepted(
      await request(resumed.socket, ClientEvent.JoinMatch, { matchId, afterPly: 0 }),
    );
    expect(full.history).toEqual([first, second]);
    const current = accepted(
      await request(resumed.socket, ClientEvent.JoinMatch, { matchId, afterPly: 2 }),
    );
    expect(current).toMatchObject({ version: 2, ply: 2, history: [] });
    expect(
      await db.move.findMany({
        where: { matchId },
        orderBy: { ply: 'asc' },
        select: { moveId: true },
      }),
    ).toEqual([{ moveId: first.moveId }, { moveId: second.moveId }]);

    await black.socket.timeout(3000).emitWithAck(SystemEvent.Ping, {});
    expect(black.moves).toEqual([first, second]);
    expect(black.connections.filter((event) => event.connectionState === 'CONNECTED')).toEqual([
      {
        matchId,
        side: 'RED',
        connectionState: 'CONNECTED',
        disconnectedAt: null,
        policyDeadline: null,
      },
    ]);
    expect(black.ends).toEqual([]);
  });

  it.each([0, 1])(
    'denies resume at deadline + %i ms and returns the finished match after forfeit',
    async (offset) => {
      const game = await startMatch();
      const { red, black, matchId, roomId } = game;
      nowMs += 1_000;
      const first = accepted(
        await request(red.socket, ClientEvent.SubmitMove, soldierMove(game, 'RED', 0)),
      );
      const { policyDeadline } = await disconnectRed(game);
      const reconnectingSeat = await redSeat(roomId);

      const reconnect = connect(red.cookie);
      nowMs = Date.parse(policyDeadline) + offset;
      const expired = await request(reconnect.socket, ClientEvent.JoinMatch, {
        matchId,
        afterPly: 0,
      });
      expect(expired).toMatchObject({
        ok: false,
        error: {
          code: 'RECONNECT_DENIED',
          details: { reason: 'RECONNECT_WINDOW_EXPIRED', policyDeadline },
        },
      });
      expect(expired).not.toHaveProperty('data');
      expect(await redSeat(roomId)).toEqual(reconnectingSeat);
      expect(await db.match.findUniqueOrThrow({ where: { matchId } })).toMatchObject({
        status: 'IN_PROGRESS',
        version: 1,
      });

      const endedAt = new Date(nowMs).toISOString();
      const clocks = {
        redMs: first.clocks.redMs,
        blackMs: first.clocks.blackMs - (nowMs - Date.parse(first.committedAt)),
      };
      await sweep();
      const result = { winner: 'BLACK', endReason: 'DISCONNECT_FORFEIT' };
      expect(await db.match.findUniqueOrThrow({ where: { matchId } })).toMatchObject({
        status: 'FINISHED',
        version: 2,
        endedAt: new Date(endedAt),
        ...result,
        clocks,
      });
      await black.socket.timeout(3000).emitWithAck(SystemEvent.Ping, {});
      expect(black.ends).toEqual([{ matchId, version: 2, endedAt, ...result, clocks }]);

      nowMs += 5_000;
      const snapshot = accepted(
        await request(reconnect.socket, ClientEvent.JoinMatch, { matchId, afterPly: 0 }),
      );
      expect(snapshot).toMatchObject({
        status: 'FINISHED',
        version: 2,
        ply: 1,
        fen: first.fen,
        stateHash: first.stateHash,
        clocks,
        result,
      });
      expect(snapshot.history).toEqual([first]);
      expect(
        await request(reconnect.socket, ClientEvent.SubmitMove, soldierMove(game, 'RED', 2)),
      ).toMatchObject({
        ok: false,
        error: { code: 'GAME_FINISHED' },
      });
      expect(await db.move.count({ where: { matchId } })).toBe(1);
      expect(await redSeat(roomId)).toEqual(reconnectingSeat);
      expect(reconnect.ends).toEqual([]);
    },
  );

  // JoinMatch returns ACCESS_DENIED for invalid sessions and guests without a seat.
  // RECONNECT_DENIED applies once a seated player has authenticated and missed the deadline.
  it.each(['unknown token', 'token of a guest without a seat'])(
    'rejects credentials within the grace period: %s',
    async (credentials) => {
      const game = await startMatch();
      const { red, matchId, roomId } = game;
      const { policyDeadline } = await disconnectRed(game);
      const reconnectingSeat = await redSeat(roomId);
      nowMs = Date.parse(policyDeadline) - 1;
      const unauthorized =
        credentials === 'unknown token'
          ? connect(`${GUEST_SESSION_COOKIE}=${randomBytes(32).toString('base64url')}`)
          : await guest();

      const denial = await request(unauthorized.socket, ClientEvent.JoinMatch, {
        matchId,
        afterPly: 0,
      });
      expect(denial).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
      expect(denial).not.toHaveProperty('data');
      expect(denial).not.toHaveProperty('error.details.snapshot');
      expect(await redSeat(roomId)).toEqual(reconnectingSeat);

      const correct = connect(red.cookie);
      expect(
        accepted(await request(correct.socket, ClientEvent.JoinMatch, { matchId, afterPly: 0 })),
      ).toMatchObject({
        status: 'IN_PROGRESS',
        players: { RED: { guestId: red.guestId } },
        version: 0,
        history: [],
      });
    },
  );
});
