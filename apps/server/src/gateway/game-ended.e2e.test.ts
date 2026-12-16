import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { INITIAL_FEN, parseFen } from '@xiangqi/rules';
import {
  ClientEvent,
  ServerEvent,
  SystemEvent,
  type Ack,
  type ClientEventContracts,
  type ConnectionStatePayload,
  type GameEndedPayload,
  type LastMove,
  type MatchResult,
  type MoveAcceptedPayload,
} from '@xiangqi/shared';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../app.module';
import { configureApp } from '../bootstrap';
import { PrismaService } from '../database/prisma.service';
import { ClockScheduler } from '../modules/clock/clock.scheduler';
import { ClockService, type StoredClocks } from '../modules/clock/clock.service';
import { TEST_DATABASE_URL, hasTestDb, resetTestDatabase } from '../test/test-db';

interface EndingCase extends MatchResult {
  terminalMove?: { before: string; after: string; move: LastMove };
}

const endings: readonly EndingCase[] = [
  {
    endReason: 'CHECKMATE',
    winner: 'RED',
    terminalMove: {
      before: '4k4/R4R3/9/9/9/9/9/9/9/3K5 w',
      after: '4k4/4RR3/9/9/9/9/9/9/9/3K5 b',
      move: { from: { file: 0, rank: 8 }, to: { file: 4, rank: 8 } },
    },
  },
  {
    endReason: 'STALEMATE',
    winner: 'BLACK',
    terminalMove: {
      before: '3k5/9/9/9/9/9/9/5r3/9/4K4 b',
      after: '3k5/9/9/9/9/9/9/9/5r3/4K4 w',
      move: { from: { file: 5, rank: 2 }, to: { file: 5, rank: 1 } },
    },
  },
  { endReason: 'RESIGN', winner: 'BLACK' },
  { endReason: 'DRAW_AGREEMENT', winner: null },
  { endReason: 'TIMEOUT', winner: 'BLACK' },
  { endReason: 'DISCONNECT_FORFEIT', winner: 'RED' },
];

const initialMs = 900_000;
const incrementMs = 5_000;

describe.skipIf(!hasTestDb)('SCRUM-173 GameEnded reasons (API E2E)', () => {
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
    // Call the gateway's real timeout and disconnect sweep at deterministic instants.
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

  async function guest() {
    const response = await fetch(`${baseUrl}/api/guest-session`, { method: 'POST' });
    expect(response.status).toBe(201);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    if (!cookie) throw new Error('Guest session did not set a cookie');
    const socket = io(baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { cookie },
    });
    sockets.add(socket);

    const ended: GameEndedPayload[] = [];
    const moves: MoveAcceptedPayload[] = [];
    const connection: ConnectionStatePayload[] = [];
    socket.on(ServerEvent.GameEnded, (payload) => ended.push(payload));
    socket.on(ServerEvent.MoveAccepted, (payload) => moves.push(payload));
    socket.on(ServerEvent.ConnectionState, (payload) => connection.push(payload));
    return { socket, ended, moves, connection };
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

  function storedMatch(matchId: string) {
    return db.match.findUniqueOrThrow({ where: { matchId } });
  }

  async function startMatch(fen = INITIAL_FEN) {
    const red = await guest();
    const black = await guest();
    // The 15-minute clock leaves time remaining at the 10-minute disconnect deadline.
    const room = accepted(
      await request(red.socket, ClientEvent.CreateRoom, {
        timeControl: { initialMinutes: 15, incrementSeconds: 5 },
        preferredSide: 'RED',
      }),
    );
    const joined = accepted(
      await request(black.socket, ClientEvent.JoinRoom, { roomId: room.roomId }),
    );
    if (!joined.matchId) throw new Error('Expected JoinRoom to start a match');
    const matchId = joined.matchId;
    const initial = await storedMatch(matchId);
    const startMs = Date.parse((initial.clocks as unknown as StoredClocks).turnStartedAt);
    expect(Number.isFinite(startMs)).toBe(true);
    nowMs = startMs;

    const { board, turn } = parseFen(fen);
    if (fen !== INITIAL_FEN) {
      await db.match.update({
        where: { matchId },
        data: {
          turn,
          snapshot: { board: board.map((piece) => (piece ? { ...piece } : null)), turn },
        },
      });
    }
    for (const player of [red, black]) {
      expect(
        accepted(await request(player.socket, ClientEvent.JoinMatch, { matchId })),
      ).toMatchObject({ status: 'IN_PROGRESS', version: 0, ply: 0, fen, result: null });
    }
    return { red, black, matchId, startMs, turn };
  }

  it.each(endings)('finalizes once with $endReason and locks the match', async (testCase) => {
    const { terminalMove, endReason, winner } = testCase;
    const result = { winner, endReason };
    const { red, black, matchId, startMs, turn } = await startMatch(terminalMove?.before);
    const connected = endReason === 'DISCONNECT_FORFEIT' ? [red] : [red, black];
    nowMs = startMs + 1250;
    let finalMove: MoveAcceptedPayload | null = null;
    let resignAck: GameEndedPayload | null = null;

    if (terminalMove) {
      const player = turn === 'RED' ? red : black;
      finalMove = accepted(
        await request(player.socket, ClientEvent.SubmitMove, {
          matchId,
          moveId: randomUUID(),
          version: 0,
          ...terminalMove.move,
        }),
      );
      expect(finalMove).toMatchObject({
        checkState: endReason,
        version: 1,
        fen: terminalMove.after,
      });
    } else if (endReason === 'RESIGN') {
      const resign = { matchId, version: 0 };
      const responses = await Promise.all([
        request(red.socket, ClientEvent.Resign, resign),
        request(red.socket, ClientEvent.Resign, resign),
      ]);
      resignAck = accepted(responses[0]);
      expect(accepted(responses[1])).toEqual(resignAck);
    } else if (endReason === 'DRAW_AGREEMENT') {
      const offer = accepted(
        await request(red.socket, ClientEvent.DrawOffer, { matchId, version: 0 }),
      );
      expect(offer).toMatchObject({ status: 'OPEN', offeredBy: 'RED', version: 0 });
      expect(await storedMatch(matchId)).toMatchObject({ status: 'IN_PROGRESS', version: 0 });
      expect(
        accepted(
          await request(black.socket, ClientEvent.DrawResponse, {
            matchId,
            offerId: offer.offerId,
            action: 'ACCEPT',
          }),
        ),
      ).toMatchObject({ status: 'ACCEPTED', version: 1 });
    } else if (endReason === 'TIMEOUT') {
      nowMs = startMs + initialMs;
      await sweep();
    } else if (endReason === 'DISCONNECT_FORFEIT') {
      black.socket.disconnect();
      await vi.waitFor(() => {
        expect(red.connection).toContainEqual(
          expect.objectContaining({ matchId, side: 'BLACK', connectionState: 'RECONNECTING' }),
        );
      });
      const reconnecting = red.connection.find(
        (event) => event.side === 'BLACK' && event.connectionState === 'RECONNECTING',
      );
      if (!reconnecting || reconnecting.connectionState !== 'RECONNECTING') {
        throw new Error('Expected a reconnect deadline for Black');
      }
      nowMs = Date.parse(reconnecting.policyDeadline) - 1;
      await sweep();
      expect(await storedMatch(matchId)).toMatchObject({ status: 'IN_PROGRESS', version: 0 });
      nowMs += 1;
      await sweep();
    } else {
      throw new Error(`Missing trigger fixture for ${endReason}`);
    }

    const ply = terminalMove ? 1 : 0;
    const fen = terminalMove?.after ?? INITIAL_FEN;
    const remaining = Math.max(0, initialMs - (nowMs - startMs)) + (terminalMove ? incrementMs : 0);
    const clocks =
      turn === 'RED'
        ? { redMs: remaining, blackMs: initialMs }
        : { redMs: initialMs, blackMs: remaining };
    const endedAt = new Date(nowMs);
    const gameEnded = { matchId, version: 1, ...result, clocks, endedAt: endedAt.toISOString() };
    const snapshot = {
      matchId,
      status: 'FINISHED',
      version: 1,
      ply,
      fen,
      turn: parseFen(fen).turn,
      lastMove: terminalMove?.move ?? null,
      result,
      clocks,
    };
    if (resignAck) expect(resignAck).toEqual(gameEnded);

    // Read the committed result before JoinMatch has a chance to process a timeout itself.
    const finished = await storedMatch(matchId);
    expect(finished).toMatchObject({
      status: 'FINISHED',
      version: 1,
      turn: snapshot.turn,
      snapshot: parseFen(fen),
      drawOfferId: null,
      drawOfferedBy: null,
      ...result,
      clocks,
      endedAt,
    });
    expect(await db.move.count({ where: { matchId } })).toBe(ply);

    nowMs += 10_000;
    await sweep();
    const otherResigner = endReason === 'RESIGN' ? black : red;
    expect(
      await request(otherResigner.socket, ClientEvent.Resign, { matchId, version: 1 }),
    ).toMatchObject({ ok: false, error: { code: 'GAME_FINISHED' } });
    for (const player of connected) {
      expect(
        accepted(await request(player.socket, ClientEvent.JoinMatch, { matchId })),
      ).toMatchObject(snapshot);
      const moveId = randomUUID();
      expect(
        await request(player.socket, ClientEvent.SubmitMove, {
          matchId,
          moveId,
          version: 1,
          from: { file: 0, rank: 3 },
          to: { file: 0, rank: 4 },
        }),
      ).toMatchObject({
        ok: false,
        error: { code: 'GAME_FINISHED', details: { moveId, snapshot } },
      });
      // The Ping Ack follows earlier packets, including any unexpected broadcasts.
      await player.socket.timeout(3000).emitWithAck(SystemEvent.Ping, {});
      expect(player.ended).toEqual([gameEnded]);
      expect(player.moves).toEqual(finalMove ? [finalMove] : []);
    }
    expect(await storedMatch(matchId)).toEqual(finished);
    expect(await db.move.count({ where: { matchId } })).toBe(ply);
  });
});
