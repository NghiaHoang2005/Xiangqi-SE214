import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  createInitialPosition,
  evaluateGameEnd,
  generateLegalMoves,
  getPiece,
  setPiece,
  stateHash,
  toFen,
  type Position,
} from '@xiangqi/rules';
import {
  ClientEvent,
  ServerEvent,
  SystemEvent,
  type Ack,
  type ClientEventContracts,
  type CreateAIMatchRequest,
  type Side,
} from '@xiangqi/shared';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { io, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../app.module';
import { configureApp } from '../bootstrap';
import { PrismaService } from '../database/prisma.service';
import { AiWorkerService } from '../modules/ai/ai-worker.service';
import { TEST_DATABASE_URL, hasTestDb, resetTestDatabase } from '../test/test-db';

const matrix = [
  {
    preferredSide: 'RED',
    difficulty: 'EASY',
    timeControl: { initialMinutes: 5, incrementSeconds: 0 },
  },
  {
    preferredSide: 'RED',
    difficulty: 'MEDIUM',
    timeControl: { initialMinutes: 10, incrementSeconds: 5 },
  },
  {
    preferredSide: 'RED',
    difficulty: 'HARD',
    timeControl: { initialMinutes: 15, incrementSeconds: 0 },
  },
  {
    preferredSide: 'BLACK',
    difficulty: 'EASY',
    timeControl: { initialMinutes: 5, incrementSeconds: 5 },
  },
  {
    preferredSide: 'BLACK',
    difficulty: 'MEDIUM',
    timeControl: { initialMinutes: 10, incrementSeconds: 0 },
  },
  {
    preferredSide: 'BLACK',
    difficulty: 'HARD',
    timeControl: { initialMinutes: 15, incrementSeconds: 5 },
  },
] as const satisfies readonly (CreateAIMatchRequest & { preferredSide: Side })[];

describe.skipIf(!hasTestDb)('SCRUM-190 CreateAIMatch (API E2E)', () => {
  let app: INestApplication;
  let db: PrismaService;
  let baseUrl: string;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    // Like the production worker suite, load the built service that resolves ai.worker.js.
    const requireBuilt = createRequire(resolve(process.cwd(), 'package.json'));
    const built = requireBuilt('./dist/modules/ai/ai-worker.service.js') as {
      AiWorkerService: new () => AiWorkerService;
    };
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AiWorkerService)
      .useValue(new built.AiWorkerService())
      .compile();
    app = configureApp(module.createNestApplication());
    app.useLogger(false);
    db = app.get(PrismaService);
    await app.listen(0);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterEach(() => {
    for (const socket of sockets) socket.close();
    sockets.clear();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app?.close();
  });

  async function guest() {
    const response = await fetch(`${baseUrl}/api/guest-session`, { method: 'POST' });
    expect(response.status).toBe(201);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    if (!cookie) throw new Error('Guest session did not set a cookie');
    const { guestId } = (await response.json()) as { guestId: string };
    const socket = io(baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { cookie },
    });
    sockets.add(socket);

    const matchEvents: string[] = [];
    socket.on(ServerEvent.AIThinking, () => matchEvents.push(ServerEvent.AIThinking));
    socket.on(ServerEvent.MoveAccepted, () => matchEvents.push(ServerEvent.MoveAccepted));
    return { guestId, socket, matchEvents };
  }

  function request<E extends keyof ClientEventContracts>(
    socket: Socket,
    event: E,
    body: ClientEventContracts[E]['request'],
  ): Promise<Ack<ClientEventContracts[E]['ack']>> {
    return socket.timeout(5_000).emitWithAck(event, body);
  }

  function accepted<T>(ack: Ack<T>): T {
    if (!ack.ok) throw new Error(`Expected successful Ack, received ${ack.error.code}`);
    return ack.data;
  }

  function rowCounts() {
    return Promise.all([db.match.count(), db.move.count(), db.room.count()]);
  }

  it.each(matrix)(
    'opens a PVE match as $preferredSide at $difficulty',
    async (options) => {
      const { guestId, socket, matchEvents } = await guest();
      const { preferredSide: humanSide, difficulty, timeControl } = options;
      const aiSide = humanSide === 'RED' ? 'BLACK' : 'RED';
      const openingPly = humanSide === 'BLACK' ? 1 : 0;
      const search = vi.spyOn(app.get(AiWorkerService), 'chooseMove');

      const snapshot = accepted(await request(socket, ClientEvent.CreateAIMatch, options));
      const { matchId } = snapshot;
      const initial = createInitialPosition();
      expect(search).toHaveBeenCalledTimes(1);
      expect(search).toHaveBeenCalledWith(initial, openingPly ? difficulty : 'EASY');

      // Read from PostgreSQL as soon as the Ack returns, before subscribing to the match.
      const match = await db.match.findUniqueOrThrow({
        where: { matchId },
        include: { moves: { orderBy: { ply: 'asc' } } },
      });
      expect(match).toMatchObject({
        mode: 'PVE',
        status: 'IN_PROGRESS',
        roomId: null,
        redGuestId: humanSide === 'RED' ? guestId : null,
        blackGuestId: humanSide === 'BLACK' ? guestId : null,
        aiSide,
        aiDifficulty: difficulty,
        turn: humanSide,
        version: openingPly,
        timeControl,
      });
      expect(match.moves).toHaveLength(openingPly);

      const initialMs = timeControl.initialMinutes * 60_000;
      const clocks = { redMs: initialMs, blackMs: initialMs };
      let position: Position = initial;
      let turnStartedAt = match.createdAt.toISOString();

      if (openingPly) {
        const lastMove = snapshot.lastMove;
        if (!lastMove) throw new Error('Expected the opening move before the Ack');
        const { from, to } = lastMove;
        const piece = getPiece(initial.board, from);
        expect(piece?.side).toBe('RED');
        expect(generateLegalMoves(initial.board, from)).toContainEqual(to);
        position = {
          board: setPiece(setPiece(initial.board, from, null), to, piece),
          turn: 'BLACK',
        };

        const opening = match.moves[0];
        turnStartedAt = opening.createdAt.toISOString();
        const searchMs = opening.createdAt.getTime() - match.createdAt.getTime();
        expect(searchMs).toBeGreaterThanOrEqual(0);
        clocks.redMs = initialMs - searchMs + timeControl.incrementSeconds * 1000;
        expect(opening).toMatchObject({
          ply: 1,
          version: 1,
          actorType: 'AI',
          guestId: null,
          fromSquare: from,
          toSquare: to,
          fen: toFen(position),
          stateHash: stateHash(position),
          clockAfter: { ...clocks, turnStartedAt },
        });
      } else {
        expect(snapshot.lastMove).toBeNull();
      }

      expect(match.snapshot).toEqual(position);
      expect(match.clocks).toMatchObject({ ...clocks, turnStartedAt });
      expect(snapshot).toMatchObject({
        mode: 'PVE',
        status: 'IN_PROGRESS',
        turn: humanSide,
        ply: openingPly,
        version: openingPly,
        timeControl,
        fen: toFen(position),
        stateHash: stateHash(position),
        checkState: evaluateGameEnd(position).checkState,
        clocks,
        result: null,
        ai: { side: aiSide, difficulty },
        players: {
          [humanSide]: { guestId },
          [aiSide]: { nickname: expect.any(String) },
        },
      });

      const resumed = accepted(
        await request(socket, ClientEvent.JoinMatch, { matchId, afterPly: 0 }),
      );
      expect(resumed).toMatchObject({
        matchId,
        mode: 'PVE',
        turn: humanSide,
        version: openingPly,
        ply: openingPly,
        ai: snapshot.ai,
        fen: snapshot.fen,
        lastMove: snapshot.lastMove,
      });
      expect(resumed.history).toHaveLength(openingPly);
      if (openingPly) {
        expect(resumed.history[0]).toMatchObject({
          moveId: match.moves[0].moveId,
          actorType: 'AI',
          side: 'RED',
          turn: 'BLACK',
          ply: 1,
          version: 1,
          fen: snapshot.fen,
        });
      }
      await socket.timeout(5_000).emitWithAck(SystemEvent.Ping, {});
      expect(matchEvents).toEqual([]);
    },
    15_000,
  );

  it.each(['RED', 'BLACK'] as const)(
    'leaves no match or move when AI is unavailable for %s',
    async (preferredSide) => {
      const { socket } = await guest();
      const before = await rowCounts();
      vi.spyOn(app.get(AiWorkerService), 'chooseMove').mockRejectedValueOnce(new Error('AI_BUSY'));

      const ack = await request(socket, ClientEvent.CreateAIMatch, {
        preferredSide,
        difficulty: 'HARD',
        timeControl: { initialMinutes: 5, incrementSeconds: 0 },
      });
      expect(ack).toMatchObject({ ok: false, error: { code: 'AI_UNAVAILABLE' } });
      expect(ack).not.toHaveProperty('data');
      expect(await rowCounts()).toEqual(before);
    },
  );

  it('rolls back match creation when PostgreSQL rejects the opening move', async () => {
    const { socket } = await guest();
    const before = await rowCounts();
    const options = {
      preferredSide: 'BLACK',
      difficulty: 'EASY',
      timeControl: { initialMinutes: 5, incrementSeconds: 0 },
    } as const;

    // The isolated test DB enforces this only on new writes, including the nested opening insert.
    await db.$executeRaw`
      ALTER TABLE "move" ADD CONSTRAINT scrum190_reject_ai_opening
      CHECK (actor_type <> 'AI') NOT VALID
    `;
    try {
      const ack = await request(socket, ClientEvent.CreateAIMatch, options);
      expect(ack).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
      expect(ack).not.toHaveProperty('data');
      expect(await rowCounts()).toEqual(before);
    } finally {
      await db.$executeRaw`ALTER TABLE "move" DROP CONSTRAINT scrum190_reject_ai_opening`;
    }

    const retry = accepted(await request(socket, ClientEvent.CreateAIMatch, options));
    expect(retry).toMatchObject({ mode: 'PVE', turn: 'BLACK', ply: 1, version: 1 });
    expect(await rowCounts()).toEqual([before[0] + 1, before[1] + 1, before[2]]);
  }, 15_000);
});
