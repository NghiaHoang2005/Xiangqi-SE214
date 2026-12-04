import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { INITIAL_FEN } from '@xiangqi/rules';
import {
  ClientEvent,
  ServerEvent,
  SystemEvent,
  type Ack,
  type ClientEventContracts,
  type GameEndedPayload,
  type MoveAcceptedPayload,
  type Side,
  type SubmitMoveRequest,
  type TimeControl,
} from '@xiangqi/shared';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../app.module';
import { configureApp } from '../../bootstrap';
import { PrismaService } from '../../database/prisma.service';
import { TEST_DATABASE_URL, hasTestDb, resetTestDatabase } from '../../test/test-db';
import { ClockScheduler } from './clock.scheduler';
import { ClockService, type StoredClocks } from './clock.service';

const presets = [
  [5, 0],
  [5, 5],
  [10, 0],
  [10, 5],
  [15, 0],
  [15, 5],
] as const;

describe.skipIf(!hasTestDb)('SCRUM-168 server clocks (API E2E)', () => {
  let app: INestApplication;
  let db: PrismaService;
  let baseUrl: string;
  let nowMs = Date.now();
  let sweep: () => Promise<void>;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = configureApp(moduleRef.createNestApplication());
    app.useLogger(false);
    db = app.get(PrismaService);
    vi.spyOn(app.get(ClockService), 'now').mockImplementation(() => new Date(nowMs));
    // Drive the gateway's real sweep at a chosen instant instead of waiting for the interval.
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

  async function connectGuest() {
    const response = await fetch(`${baseUrl}/api/guest-session`, { method: 'POST' });
    expect(response.status).toBe(201);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    if (!cookie) throw new Error('Expected a guest session cookie');
    const socket = io(baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { cookie },
    });
    sockets.add(socket);
    const moves: MoveAcceptedPayload[] = [];
    const ended: GameEndedPayload[] = [];
    socket.on(ServerEvent.MoveAccepted, (payload) => moves.push(payload));
    socket.on(ServerEvent.GameEnded, (payload) => ended.push(payload));
    return { socket, moves, ended };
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

  function matchRow(matchId: string) {
    return db.match.findUniqueOrThrow({ where: { matchId } });
  }

  async function createMatch(
    timeControl: TimeControl = { initialMinutes: 5, incrementSeconds: 5 },
  ) {
    const red = await connectGuest();
    const black = await connectGuest();
    const room = accepted(
      await request(red.socket, ClientEvent.CreateRoom, { timeControl, preferredSide: 'RED' }),
    );
    const joined = accepted(
      await request(black.socket, ClientEvent.JoinRoom, { roomId: room.roomId }),
    );
    if (!joined.matchId) throw new Error('Expected JoinRoom to start a match');
    const matchId = joined.matchId;
    const stored = await matchRow(matchId);
    const startMs = Date.parse((stored.clocks as unknown as StoredClocks).turnStartedAt);
    expect(Number.isFinite(startMs)).toBe(true);
    nowMs = startMs;

    const initialMs = timeControl.initialMinutes * 60_000;
    const clocks = { redMs: initialMs, blackMs: initialMs };
    expect(stored).toMatchObject({ timeControl, clocks, turn: 'RED', version: 0 });
    for (const player of [red, black]) {
      const snapshot = accepted(await request(player.socket, ClientEvent.JoinMatch, { matchId }));
      expect(snapshot).toMatchObject({
        matchId,
        timeControl,
        clocks,
        status: 'IN_PROGRESS',
        turn: 'RED',
        version: 0,
        ply: 0,
        fen: INITIAL_FEN,
      });
    }
    return { red, black, matchId, startMs, initialMs, deadline: startMs + initialMs };
  }

  type Game = Awaited<ReturnType<typeof createMatch>>;

  function move({ matchId }: Game, side: Side, version: number): SubmitMoveRequest {
    return {
      matchId,
      version,
      moveId: randomUUID(),
      from: { file: 0, rank: side === 'RED' ? 3 : 6 },
      to: { file: 0, rank: side === 'RED' ? 4 : 5 },
    };
  }

  async function expectDeliveries(
    { red, black }: Game,
    moves: MoveAcceptedPayload[],
    ended: GameEndedPayload[],
  ) {
    await Promise.all(
      [red, black].map(({ socket }) => socket.timeout(3000).emitWithAck(SystemEvent.Ping, {})),
    );
    for (const player of [red, black]) {
      expect(player.moves).toEqual(moves);
      expect(player.ended).toEqual(ended);
    }
  }

  function timeoutSnapshot({ matchId, initialMs }: Game) {
    return {
      matchId,
      status: 'FINISHED',
      version: 1,
      ply: 0,
      turn: 'RED',
      result: { winner: 'BLACK', endReason: 'TIMEOUT' },
      clocks: { redMs: 0, blackMs: initialMs },
      lastMove: null,
      fen: INITIAL_FEN,
    };
  }

  function expectLateMove(ack: Ack<MoveAcceptedPayload>, game: Game, moveId: string) {
    expect(ack).toMatchObject({
      ok: false,
      error: { code: 'GAME_FINISHED', details: { moveId, snapshot: timeoutSnapshot(game) } },
    });
  }

  async function expectTimedOut(game: Game, endedAtMs: number) {
    const { matchId, black } = game;
    const expected = timeoutSnapshot(game);
    const endedAt = new Date(endedAtMs);
    // Read persistence before JoinMatch, which can itself finalize an expired match.
    expect(await matchRow(matchId)).toMatchObject({
      ...expected.result,
      status: expected.status,
      version: expected.version,
      clocks: expected.clocks,
      endedAt,
    });
    expect(await db.move.count({ where: { matchId } })).toBe(0);
    await expectDeliveries(
      game,
      [],
      [
        {
          matchId,
          version: 1,
          winner: 'BLACK',
          endReason: 'TIMEOUT',
          clocks: expected.clocks,
          endedAt: endedAt.toISOString(),
        },
      ],
    );
    expect(accepted(await request(black.socket, ClientEvent.JoinMatch, { matchId }))).toMatchObject(
      expected,
    );
  }

  it.each(presets)(
    'charges the active side and applies the %i+%i preset on commit',
    async (initialMinutes, incrementSeconds) => {
      const game = await createMatch({ initialMinutes, incrementSeconds });
      const { red, black, initialMs, startMs, matchId } = game;
      const incrementMs = incrementSeconds * 1000;
      const redElapsedMs = 2750;
      const blackElapsedMs = 1350;

      nowMs = startMs + redElapsedMs;
      const thinking = accepted(await request(red.socket, ClientEvent.JoinMatch, { matchId }));
      expect(thinking.clocks).toEqual({ redMs: initialMs - redElapsedMs, blackMs: initialMs });

      const redMove = accepted(
        await request(red.socket, ClientEvent.SubmitMove, move(game, 'RED', 0)),
      );
      const redClock = initialMs - redElapsedMs + incrementMs;
      expect(redMove).toMatchObject({
        version: 1,
        turn: 'BLACK',
        clocks: { redMs: redClock, blackMs: initialMs },
        committedAt: new Date(nowMs).toISOString(),
      });

      nowMs += blackElapsedMs;
      const blackMove = accepted(
        await request(black.socket, ClientEvent.SubmitMove, move(game, 'BLACK', 1)),
      );
      const clocks = { redMs: redClock, blackMs: initialMs - blackElapsedMs + incrementMs };
      expect(blackMove).toMatchObject({
        version: 2,
        turn: 'RED',
        clocks,
        committedAt: new Date(nowMs).toISOString(),
      });
      expect(await db.move.findMany({ where: { matchId }, orderBy: { ply: 'asc' } })).toMatchObject(
        [
          { ply: 1, clockAfter: { ...redMove.clocks, turnStartedAt: redMove.committedAt } },
          { ply: 2, clockAfter: { ...clocks, turnStartedAt: blackMove.committedAt } },
        ],
      );
      expect(await matchRow(matchId)).toMatchObject({
        version: 2,
        turn: 'RED',
        clocks: { ...clocks, turnStartedAt: blackMove.committedAt },
      });
      await expectDeliveries(game, [redMove, blackMove], []);
    },
  );

  it('commits 1 ms before the deadline and keeps the next turn running when the sweep runs', async () => {
    const game = await createMatch();
    const { red, black, deadline, initialMs, matchId } = game;
    nowMs = deadline - 1;
    const payload = accepted(
      await request(red.socket, ClientEvent.SubmitMove, move(game, 'RED', 0)),
    );
    expect(payload).toMatchObject({
      version: 1,
      turn: 'BLACK',
      clocks: { redMs: 5001, blackMs: initialMs },
    });

    nowMs = deadline;
    await sweep();
    expect(await matchRow(matchId)).toMatchObject({
      status: 'IN_PROGRESS',
      version: 1,
      turn: 'BLACK',
    });
    expect(accepted(await request(black.socket, ClientEvent.JoinMatch, { matchId }))).toMatchObject(
      {
        status: 'IN_PROGRESS',
        version: 1,
        ply: 1,
        turn: 'BLACK',
        result: null,
        clocks: { redMs: 5001, blackMs: initialMs - 1 },
      },
    );
    expect(await db.move.count({ where: { matchId } })).toBe(1);
    await expectDeliveries(game, [payload], []);
  });

  it('rejects the move at the deadline when SubmitMove and the clock sweep run together', async () => {
    const game = await createMatch();
    nowMs = game.deadline;
    const submission = move(game, 'RED', 0);
    const [ack] = await Promise.all([
      request(game.red.socket, ClientEvent.SubmitMove, submission),
      sweep(),
    ]);
    expectLateMove(ack, game, submission.moveId);

    nowMs += 1000;
    await sweep();
    await expectTimedOut(game, game.deadline);
  });

  it('rejects a move after the deadline before the scheduler has swept', async () => {
    const game = await createMatch();
    nowMs = game.deadline + 1;
    const submission = move(game, 'RED', 0);
    expectLateMove(
      await request(game.red.socket, ClientEvent.SubmitMove, submission),
      game,
      submission.moveId,
    );
    await expectTimedOut(game, game.deadline + 1);
  });

  it('finishes at zero without a move and rejects a later submission without publishing again', async () => {
    const game = await createMatch();
    nowMs = game.deadline;
    await sweep();
    await expectTimedOut(game, game.deadline);

    nowMs += 1;
    const submission = move(game, 'RED', 0);
    expectLateMove(
      await request(game.red.socket, ClientEvent.SubmitMove, submission),
      game,
      submission.moveId,
    );
    await sweep();
    await expectTimedOut(game, game.deadline);
  });
});
