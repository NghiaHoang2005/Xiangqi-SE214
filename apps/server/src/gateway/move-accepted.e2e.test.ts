import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createInitialPosition, generateLegalMoves, parseFen, stateHash } from '@xiangqi/rules';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import {
  ClientEvent,
  ServerEvent,
  SystemEvent,
  type Ack,
  type ClockState,
  type GameEndedPayload,
  type MatchSnapshot,
  type JoinMatchResult,
  type RoomView,
  type MoveAcceptedPayload,
  type SubmitMoveRequest,
} from '@xiangqi/shared';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../app.module';
import { configureApp } from '../bootstrap';
import { PrismaService } from '../database/prisma.service';
import { MatchRepository } from '../modules/match/match.repository';
import { MatchService } from '../modules/match/match.service';
import { ClockService } from '../modules/clock/clock.service';
import { AiWorkerService } from '../modules/ai/ai-worker.service';
import { RoomService } from '../modules/room/room.service';
import { TEST_DATABASE_URL, hasTestDb, resetTestDatabase } from '../test/test-db';

describe.skipIf(!hasTestDb)('MoveAccepted room delivery (e2e)', () => {
  let app: INestApplication;
  let baseUrl: string;
  let db: PrismaService;
  const sockets: Socket[] = [];
  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = configureApp(moduleRef.createNestApplication());
    app.useLogger(false);
    await app.listen(0);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    db = app.get(PrismaService);
  });
  afterAll(async () => {
    sockets.forEach((socket) => socket.close());
    await app?.close();
  });
  async function guest() {
    const response = await fetch(`${baseUrl}/api/guest-session`, { method: 'POST' });
    const { guestId } = await response.json();
    const socket = io(baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { cookie: response.headers.get('set-cookie')!.split(';')[0] },
    });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    return { guestId: guestId as string, socket };
  }
  async function match(position = createInitialPosition()) {
    const red = await guest();
    const black = await guest();
    const stored = await db.match.create({
      data: {
        mode: 'PVP',
        redGuestId: red.guestId,
        blackGuestId: black.guestId,
        timeControl: { initialMinutes: 10, incrementSeconds: 0 },
        turn: position.turn,
        snapshot: { ...position },
        clocks: { redMs: 600000, blackMs: 600000, turnStartedAt: new Date().toISOString() },
      },
    });
    return { red, black, stored };
  }
  const ack = <T>(socket: Socket, event: string, body: unknown): Promise<Ack<T>> =>
    socket.timeout(2000).emitWithAck(event, body);
  const move = (matchId: string): SubmitMoveRequest => ({
    matchId,
    moveId: randomUUID(),
    version: 0,
    from: { file: 0, rank: 3 },
    to: { file: 0, rank: 4 },
  });
  async function barrier(socket: Socket) {
    await ack(socket, SystemEvent.Ping, {});
  }

  it.skipIf(process.env.AI_TURN_BENCHMARK !== '1')(
    'measures human submission to AI publication with real PostgreSQL, Socket.IO and workers',
    async () => {
      const requireBuilt = createRequire(resolve(process.cwd(), 'package.json'));
      const BuiltWorker = (
        requireBuilt('./dist/modules/ai/ai-worker.service.js') as {
          AiWorkerService: new () => AiWorkerService;
        }
      ).AiWorkerService;
      const worker = new BuiltWorker();
      const search = vi
        .spyOn(app.get(AiWorkerService), 'chooseMove')
        .mockImplementation((position, difficulty) => worker.chooseMove(position, difficulty));
      const human = await guest();
      try {
        for (const [name, position] of [
          ['opening', createInitialPosition()],
          ['midgame', parseFen('3k5/9/r8/9/r8/9/R1p6/9/9/4K4 w')],
          ['endgame', parseFen('3k5/9/9/9/6p2/2P6/9/9/9/4K4 w')],
        ] as const) {
          const fromIndex = position.board.findIndex(
            (piece, index) =>
              piece?.side === 'RED' &&
              generateLegalMoves(position.board, { file: index % 9, rank: Math.floor(index / 9) })
                .length > 0,
          );
          const from = { file: fromIndex % 9, rank: Math.floor(fromIndex / 9) };
          const to = generateLegalMoves(position.board, from)[0];
          for (const difficulty of ['EASY', 'MEDIUM', 'HARD'] as const) {
            const durations: number[] = [];
            for (let sample = 0; sample < 105; sample++) {
              const stored = await db.match.create({
                data: {
                  mode: 'PVE',
                  redGuestId: human.guestId,
                  aiSide: 'BLACK',
                  aiDifficulty: difficulty,
                  snapshot: { ...position },
                  turn: 'RED',
                  timeControl: { initialMinutes: 10, incrementSeconds: 0 },
                  clocks: {
                    redMs: 600000,
                    blackMs: 600000,
                    turnStartedAt: new Date().toISOString(),
                  },
                },
              });
              const matchId = stored.matchId;
              await ack(human.socket, ClientEvent.JoinMatch, { matchId });
              let finish!: (time: number) => void;
              const received = new Promise<number>((r) => {
                finish = r;
              });
              const listener = (payload: MoveAcceptedPayload) => {
                if (payload.matchId === matchId && payload.actorType === 'AI')
                  finish(performance.now());
              };
              human.socket.on(ServerEvent.MoveAccepted, listener);
              try {
                const start = performance.now();
                expect(
                  await ack(human.socket, ClientEvent.SubmitMove, {
                    matchId,
                    version: 0,
                    moveId: randomUUID(),
                    from,
                    to,
                  }),
                ).toMatchObject({ ok: true });
                const completed = await Promise.race([
                  received,
                  new Promise<never>((_, reject) => {
                    const timer = setTimeout(
                      () => reject(new Error('AI benchmark timed out')),
                      35000,
                    ).unref();
                    void received.then(() => clearTimeout(timer));
                  }),
                ]);
                if (sample >= 5) durations.push(completed - start);
                expect(await db.move.count({ where: { matchId, actorType: 'AI' } })).toBe(1);
              } finally {
                human.socket.off(ServerEvent.MoveAccepted, listener);
              }
            }
            durations.sort((a, b) => a - b);
            console.info(
              `SCRUM-191 human-to-AI socket benchmark ${name} ${difficulty} warmup=5 n=100 p50=${durations[49].toFixed(1)}ms p95=${durations[94].toFixed(1)}ms max=${durations[99].toFixed(1)}ms`,
            );
            expect(durations[94]).toBeLessThanOrEqual(2000);
          }
        }
      } finally {
        search.mockRestore();
        await worker.onModuleDestroy();
      }
    },
    900000,
  );

  it('orchestrates PVE through sockets without holding the PostgreSQL row lock during search', async () => {
    const game = await match();
    const matchId = game.stored.matchId;
    await db.match.update({
      where: { matchId },
      data: {
        mode: 'PVE',
        blackGuestId: null,
        aiSide: 'BLACK',
        aiDifficulty: 'EASY',
      },
    });
    await ack(game.red.socket, ClientEvent.JoinMatch, { matchId });
    const second = io(baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: game.red.socket.io.opts.extraHeaders,
    });
    sockets.push(second);
    await new Promise<void>((resolve, reject) => {
      second.once('connect', resolve);
      second.once('connect_error', reject);
    });
    expect(await ack(second, ClientEvent.JoinMatch, { matchId })).toMatchObject({ ok: true });
    let release!: () => void;
    const events: string[] = [];
    for (const event of [ServerEvent.AIThinking, ServerEvent.MoveAccepted, ServerEvent.GameEnded])
      game.red.socket.on(event, () => events.push(event));
    const worker = vi
      .spyOn(app.get(AiWorkerService), 'chooseMove')
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          move: { from: { file: 0, rank: 6 }, to: { file: 0, rank: 5 } },
          completedDepth: 0,
          elapsedMs: 1,
          source: 'fallback',
        };
      });
    try {
      const request = move(matchId);
      const responses = await Promise.all([
        ack(second, ClientEvent.SubmitMove, request),
        ack(game.red.socket, ClientEvent.SubmitMove, request),
      ]);
      expect(responses).toEqual([
        expect.objectContaining({ ok: true }),
        expect.objectContaining({ ok: true }),
      ]);
      await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(1));
      // This independent transaction must acquire the same row lock while the worker waits.
      await app.get(MatchRepository).withLockedMatch(matchId, async (_tx, current) => {
        expect(current.version).toBe(1);
      });
      await ack(game.red.socket, ClientEvent.JoinMatch, { matchId });
      release();
      await vi.waitFor(async () => expect(await db.move.count({ where: { matchId } })).toBe(2));
      await barrier(game.red.socket);
      const rows = await db.move.findMany({ where: { matchId }, orderBy: { ply: 'asc' } });
      expect(rows.map((row) => row.actorType)).toEqual(['HUMAN', 'AI']);
      expect(rows[1].guestId).toBeNull();
      expect(worker).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(events).toEqual(['MoveAccepted', 'AIThinking', 'MoveAccepted']),
      );
    } finally {
      release?.();
      worker.mockRestore();
    }
  });

  it.each(['recover', 'unavailable', 'busy', 'null', 'illegal'] as const)(
    'keeps authoritative PVE state consistent after search result %s',
    async (failure) => {
      const game = await match();
      const matchId = game.stored.matchId;
      await db.match.update({
        where: { matchId },
        data: {
          mode: 'PVE',
          blackGuestId: null,
          aiSide: 'BLACK',
          aiDifficulty: 'EASY',
        },
      });
      await ack(game.red.socket, ClientEvent.JoinMatch, { matchId });
      const events: Array<{ event: string; payload: Record<string, unknown> }> = [];
      for (const event of [ServerEvent.AIThinking, ServerEvent.AIError, ServerEvent.MoveAccepted])
        game.red.socket.on(event, (payload) => events.push({ event, payload }));
      const valid = {
        move: { from: { file: 0, rank: 6 }, to: { file: 0, rank: 5 } },
        source: 'fallback',
        elapsedMs: 0,
        completedDepth: 0,
      } as const;
      const worker = vi.spyOn(app.get(AiWorkerService), 'chooseMove');
      if (failure === 'recover')
        worker.mockRejectedValueOnce(new Error('AI_UNAVAILABLE')).mockResolvedValueOnce(valid);
      else if (failure === 'null')
        worker.mockResolvedValue({ ...valid, move: null, source: 'no-legal-move' });
      else if (failure === 'illegal')
        worker.mockResolvedValue({
          ...valid,
          move: { from: { file: 0, rank: 0 }, to: { file: 0, rank: 1 } },
        });
      else worker.mockRejectedValue(new Error(failure === 'busy' ? 'AI_BUSY' : 'AI_UNAVAILABLE'));
      try {
        const human = await ack<MoveAcceptedPayload>(
          game.red.socket,
          ClientEvent.SubmitMove,
          move(matchId),
        );
        expect(human).toMatchObject({ ok: true, data: { actorType: 'HUMAN', version: 1 } });
        await vi.waitFor(() =>
          expect(
            events.some(({ event, payload }) =>
              failure === 'recover'
                ? event === 'MoveAccepted' && payload.actorType === 'AI'
                : event === 'AIError',
            ),
          ).toBe(true),
        );
        expect(worker).toHaveBeenCalledTimes(2);
        expect(
          events.filter((e) => e.event === 'AIThinking').map((e) => e.payload.attempt),
        ).toEqual([1, 2]);
        const current = await db.match.findUniqueOrThrow({ where: { matchId } });
        const rows = await db.move.findMany({ where: { matchId }, orderBy: { ply: 'asc' } });
        if (failure === 'recover') {
          expect(rows.map((row) => row.actorType)).toEqual(['HUMAN', 'AI']);
          expect(rows[1].guestId).toBeNull();
          expect(current).toMatchObject({ version: 2, turn: 'RED', status: 'IN_PROGRESS' });
          expect(current.clocks).toEqual(rows[1].clockAfter);
          expect(events.filter((e) => e.event === 'AIError')).toHaveLength(0);
        } else {
          expect(rows).toHaveLength(1);
          expect(current).toMatchObject({ version: 1, turn: 'BLACK', status: 'IN_PROGRESS' });
          expect(current.clocks).toEqual(rows[0].clockAfter);
          expect(
            stateHash(current.snapshot as unknown as ReturnType<typeof createInitialPosition>),
          ).toBe(rows[0].stateHash);
          expect(events.at(-1)).toEqual({
            event: 'AIError',
            payload: {
              matchId,
              version: 1,
              side: 'BLACK',
              retryable: true,
              reasonCode: 'AI_UNAVAILABLE',
            },
          });
        }
      } finally {
        worker.mockRestore();
      }
    },
  );

  it.each(['stale', 'timeout'] as const)(
    'discards a searched move after a PostgreSQL %s race',
    async (race) => {
      const game = await match();
      const matchId = game.stored.matchId;
      await db.match.update({
        where: { matchId },
        data: { mode: 'PVE', blackGuestId: null, aiSide: 'BLACK', aiDifficulty: 'EASY' },
      });
      await ack(game.red.socket, ClientEvent.JoinMatch, { matchId });
      const events: string[] = [];
      for (const event of [ServerEvent.AIThinking, ServerEvent.MoveAccepted, ServerEvent.GameEnded])
        game.red.socket.on(event, () => events.push(event));
      let release!: () => void;
      const worker = vi
        .spyOn(app.get(AiWorkerService), 'chooseMove')
        .mockImplementationOnce(async () => {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return {
            move: { from: { file: 0, rank: 6 }, to: { file: 0, rank: 5 } },
            source: 'fallback',
            elapsedMs: 0,
            completedDepth: 0,
          };
        });
      try {
        await ack(game.red.socket, ClientEvent.SubmitMove, move(matchId));
        await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(1));
        const pending = app.get(MatchService).startAITurn(
          matchId,
          1,
          (work) => work(),
          () => {},
        );
        await app.get(MatchRepository).withLockedMatch(matchId, async (tx) => {
          await tx.match.update({
            where: { matchId },
            data:
              race === 'stale'
                ? { version: { increment: 1 } }
                : {
                    clocks: { redMs: 600000, blackMs: 0, turnStartedAt: new Date().toISOString() },
                  },
          });
        });
        release();
        await pending;
        expect(await db.move.count({ where: { matchId } })).toBe(1);
        const current = await db.match.findUniqueOrThrow({ where: { matchId } });
        expect(current.version).toBe(2);
        if (race === 'timeout') {
          expect(current).toMatchObject({
            status: 'FINISHED',
            winner: 'RED',
            endReason: 'TIMEOUT',
          });
          await vi.waitFor(() =>
            expect(events).toEqual(['MoveAccepted', 'AIThinking', 'GameEnded']),
          );
        } else {
          expect(current.status).toBe('IN_PROGRESS');
          await barrier(game.red.socket);
          expect(events).toEqual(['MoveAccepted', 'AIThinking']);
        }
      } finally {
        release?.();
        worker.mockRestore();
      }
    },
  );

  it('publishes a terminal AI move before one persisted GameEnded over Socket.IO', async () => {
    const game = await match(parseFen('3k5/9/8R/9/8r/9/9/3r1r3/r8/4K4 w'));
    const matchId = game.stored.matchId;
    await db.match.update({
      where: { matchId },
      data: { mode: 'PVE', blackGuestId: null, aiSide: 'BLACK', aiDifficulty: 'EASY' },
    });
    await ack(game.red.socket, ClientEvent.JoinMatch, { matchId });
    const events: string[] = [];
    for (const event of [ServerEvent.AIThinking, ServerEvent.MoveAccepted, ServerEvent.GameEnded])
      game.red.socket.on(event, () => events.push(event));
    const worker = vi.spyOn(app.get(AiWorkerService), 'chooseMove').mockResolvedValueOnce({
      move: { from: { file: 8, rank: 5 }, to: { file: 4, rank: 5 } },
      source: 'fallback',
      elapsedMs: 0,
      completedDepth: 0,
    });
    try {
      const request = { ...move(matchId), from: { file: 8, rank: 7 }, to: { file: 8, rank: 8 } };
      expect(await ack(game.red.socket, ClientEvent.SubmitMove, request)).toMatchObject({
        ok: true,
      });
      await vi.waitFor(() =>
        expect(events).toEqual(['MoveAccepted', 'AIThinking', 'MoveAccepted', 'GameEnded']),
      );
      expect(await db.match.findUnique({ where: { matchId } })).toMatchObject({
        status: 'FINISHED',
        version: 2,
        winner: 'BLACK',
        endReason: 'CHECKMATE',
      });
      expect(await ack(game.red.socket, ClientEvent.SubmitMove, request)).toMatchObject({
        ok: true,
        data: { version: 1 },
      });
      await barrier(game.red.socket);
      expect(events.filter((event) => event === 'GameEnded')).toHaveLength(1);
      expect(await db.move.count({ where: { matchId } })).toBe(2);
      expect(worker).toHaveBeenCalledTimes(1);
    } finally {
      worker.mockRestore();
    }
  });

  it('discards an AI result after authoritative finalization during search', async () => {
    const game = await match();
    const matchId = game.stored.matchId;
    await db.match.update({
      where: { matchId },
      data: { mode: 'PVE', blackGuestId: null, aiSide: 'BLACK', aiDifficulty: 'EASY' },
    });
    await ack(game.red.socket, ClientEvent.JoinMatch, { matchId });
    let release!: () => void;
    const worker = vi
      .spyOn(app.get(AiWorkerService), 'chooseMove')
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          move: { from: { file: 0, rank: 6 }, to: { file: 0, rank: 5 } },
          completedDepth: 0,
          elapsedMs: 1,
          source: 'fallback',
        };
      });
    try {
      await ack(game.red.socket, ClientEvent.SubmitMove, move(matchId));
      await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(1));
      await ack(game.red.socket, ClientEvent.Resign, { matchId, version: 1 });
      release();
      await app.get(MatchService).startAITurn(
        matchId,
        1,
        (work) => work(),
        () => {},
      );
      expect(await db.move.count({ where: { matchId } })).toBe(1);
      expect(await db.match.findUnique({ where: { matchId } })).toMatchObject({
        status: 'FINISHED',
        endReason: 'RESIGN',
      });
    } finally {
      release?.();
      worker.mockRestore();
    }
  });

  it('returns a full 300-ply resume over Socket.IO within 2 seconds at p95', async () => {
    const red = await guest();
    const black = await guest();
    const rooms = app.get(RoomService);
    const room = await rooms.create(red.guestId, {
      timeControl: { initialMinutes: 15, incrementSeconds: 0 },
      preferredSide: 'RED',
    });
    const joined = await rooms.join(black.guestId, { roomId: room.roomId });
    const matchId = joined.started!.matchId;
    // Reversible legal horse moves seed all 300 rows through the real commit path.
    const cycle = [
      [
        { file: 1, rank: 0 },
        { file: 2, rank: 2 },
      ],
      [
        { file: 1, rank: 9 },
        { file: 2, rank: 7 },
      ],
      [
        { file: 2, rank: 2 },
        { file: 1, rank: 0 },
      ],
      [
        { file: 2, rank: 7 },
        { file: 1, rank: 9 },
      ],
    ];
    for (let version = 0; version < 300; version++) {
      const [from, to] = cycle[version % cycle.length];
      await app.get(MatchService).submitMove(version % 2 ? black.guestId : red.guestId, {
        matchId,
        moveId: randomUUID(),
        version,
        from,
        to,
      });
    }
    const durations: number[] = [];
    for (let sample = 0; sample < 110; sample++) {
      await db.roomSeat.update({
        where: { roomId_side: { roomId: room.roomId, side: 'RED' } },
        data: { connectionState: 'RECONNECTING', disconnectedAt: new Date() },
      });
      const started = performance.now();
      const response: Ack<JoinMatchResult> = await red.socket
        .timeout(5000)
        .emitWithAck(ClientEvent.JoinMatch, { matchId, afterPly: 0 });
      const elapsed = performance.now() - started;
      if (!response.ok) throw new Error(`Resume failed: ${response.error.code}`);
      expect(response.data.history.map((m) => m.ply)).toEqual(
        Array.from({ length: 300 }, (_, i) => i + 1),
      );
      expect(response.data.history.at(-1)!.fen).toBe(response.data.fen);
      expect(response.data).toMatchObject({ ply: 300, version: 300, status: 'IN_PROGRESS' });
      if (sample >= 10) durations.push(elapsed);
    }
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.ceil(durations.length * 0.95) - 1];
    console.info(
      `SCRUM-180 resume benchmark: warmup=10 samples=100 ply=300 afterPly=0 p50=${durations[49].toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${durations.at(-1)!.toFixed(2)}ms`,
    );
    expect(p95).toBeLessThanOrEqual(2000);
  }, 60000);

  it('publishes one committed GameEnded to both seats without client moves and keeps finished snapshots frozen', async () => {
    const game = await match();
    for (const player of [game.red, game.black]) {
      expect(
        await ack(player.socket, ClientEvent.JoinMatch, { matchId: game.stored.matchId }),
      ).toMatchObject({ ok: true });
    }
    const redEvents: unknown[] = [];
    const blackEvents: unknown[] = [];
    game.red.socket.on(ServerEvent.GameEnded, (payload) => redEvents.push(payload));
    game.black.socket.on(ServerEvent.GameEnded, (payload) => blackEvents.push(payload));
    const reference = new Date();
    const now = vi
      .spyOn(app.get(ClockService), 'now')
      .mockReturnValue(new Date(reference.getTime() + 1));
    try {
      await db.match.update({
        where: { matchId: game.stored.matchId },
        data: {
          clocks: { redMs: 1, blackMs: 600000, turnStartedAt: reference.toISOString() },
        },
      });
      await vi.waitFor(() => {
        expect(redEvents).toHaveLength(1);
        expect(blackEvents).toEqual(redEvents);
      });
      expect(redEvents[0]).toEqual({
        matchId: game.stored.matchId,
        version: 1,
        winner: 'BLACK',
        endReason: 'TIMEOUT',
        clocks: { redMs: 0, blackMs: 600000 },
        endedAt: new Date(reference.getTime() + 1).toISOString(),
      });
      now.mockReturnValue(new Date(reference.getTime() + 600000));
      await app.get(MatchService).checkTimeout(game.stored.matchId);
      expect(
        await ack(game.red.socket, ClientEvent.JoinMatch, { matchId: game.stored.matchId }),
      ).toMatchObject({
        ok: true,
        data: { version: 1, status: 'FINISHED', clocks: { redMs: 0, blackMs: 600000 } },
      });
      expect(
        await ack(game.red.socket, ClientEvent.SubmitMove, move(game.stored.matchId)),
      ).toMatchObject({ ok: false, error: { code: 'GAME_FINISHED' } });
      await barrier(game.red.socket);
      expect(redEvents).toHaveLength(1);
      expect(await db.move.count({ where: { matchId: game.stored.matchId } })).toBe(0);
    } finally {
      now.mockRestore();
    }
  });

  describe('SCRUM-154 match end', () => {
    async function watchMatch(fen: string) {
      const game = await match(parseFen(fen));
      const matchId = game.stored.matchId;
      const clients = { RED: game.red.socket, BLACK: game.black.socket };
      const deliveries = await Promise.all(
        Object.values(clients).map(async (socket) => {
          const events: Array<
            | [typeof ServerEvent.MoveAccepted, MoveAcceptedPayload]
            | [typeof ServerEvent.GameEnded, GameEndedPayload]
          > = [];
          socket.on(ServerEvent.MoveAccepted, (payload) =>
            events.push([ServerEvent.MoveAccepted, payload]),
          );
          socket.on(ServerEvent.GameEnded, (payload) =>
            events.push([ServerEvent.GameEnded, payload]),
          );
          expect(
            await ack<MatchSnapshot>(socket, ClientEvent.JoinMatch, { matchId }),
          ).toMatchObject({
            ok: true,
            data: { fen, status: 'IN_PROGRESS', version: 0, result: null },
          });
          return events;
        }),
      );
      return { clients, deliveries, matchId };
    }

    it.each([
      // The rook moves onto the general's file, while the other rook guards the escape and capture.
      {
        reason: 'CHECKMATE',
        winner: 'BLACK',
        before: '3k5/9/9/9/9/9/9/9/r4r3/4K4 b',
        after: '3k5/9/9/9/9/9/9/9/4rr3/4K4 w',
        from: { file: 0, rank: 1 },
        to: { file: 4, rank: 1 },
      },
      // The rook cuts off two escapes without giving check; the final escape would face generals.
      {
        reason: 'STALEMATE',
        winner: 'BLACK',
        before: '3k5/9/9/9/9/9/9/5r3/9/4K4 b',
        after: '3k5/9/9/9/9/9/9/9/5r3/4K4 w',
        from: { file: 5, rank: 2 },
        to: { file: 5, rank: 1 },
      },
      {
        reason: 'CHECKMATE',
        winner: 'RED',
        before: '4k4/R4R3/9/9/9/9/9/9/9/3K5 w',
        after: '4k4/4RR3/9/9/9/9/9/9/9/3K5 b',
        from: { file: 0, rank: 8 },
        to: { file: 4, rank: 8 },
      },
      {
        reason: 'STALEMATE',
        winner: 'RED',
        before: '4k4/9/5R3/9/9/9/9/9/9/3K5 w',
        after: '4k4/5R3/9/9/9/9/9/9/9/3K5 b',
        from: { file: 5, rank: 7 },
        to: { file: 5, rank: 8 },
      },
    ] as const)('finishes on $reason and awards the win to $winner', async (testCase) => {
      const { clients, deliveries, matchId } = await watchMatch(testCase.before);
      const { winner, reason, from, to } = testCase;
      const loser = winner === 'RED' ? 'BLACK' : 'RED';
      const request = { ...move(matchId), from, to };
      const accepted = await ack<MoveAcceptedPayload>(
        clients[winner],
        ClientEvent.SubmitMove,
        request,
      );
      if (!accepted.ok)
        throw new Error(`Expected terminal move to succeed: ${accepted.error.code}`);

      expect(accepted.data).toMatchObject({
        matchId,
        moveId: request.moveId,
        from,
        to,
        side: winner,
        turn: loser,
        checkState: reason,
        fen: testCase.after,
        version: 1,
        ply: 1,
      });
      const result = { winner, endReason: reason };
      const stored = await db.match.findUniqueOrThrow({ where: { matchId } });
      expect(stored).toMatchObject({
        ...result,
        status: 'FINISHED',
        version: 1,
        turn: loser,
        endedAt: expect.any(Date),
      });
      const terminalEvents = [
        [ServerEvent.MoveAccepted, accepted.data],
        [
          ServerEvent.GameEnded,
          {
            matchId,
            version: 1,
            ...result,
            clocks: accepted.data.clocks,
            endedAt: stored.endedAt!.toISOString(),
          },
        ],
      ];
      await vi.waitFor(() => {
        for (const events of deliveries) expect(events).toEqual(terminalEvents);
      });

      const snapshot = {
        status: 'FINISHED',
        checkState: reason,
        result,
        fen: testCase.after,
        turn: loser,
        version: 1,
        ply: 1,
        lastMove: { from, to },
      };
      expect(
        await ack<MatchSnapshot>(clients[loser], ClientEvent.JoinMatch, { matchId }),
      ).toMatchObject({ ok: true, data: snapshot });
      expect(await ack(clients[winner], ClientEvent.SubmitMove, request)).toMatchObject({
        ok: true,
        data: accepted.data,
      });
      const rank = loser === 'RED' ? 0 : 9;
      const extraMove = {
        ...move(matchId),
        version: 1,
        from: { file: 4, rank },
        to: { file: 3, rank },
      };
      expect(await ack(clients[loser], ClientEvent.SubmitMove, extraMove)).toMatchObject({
        ok: false,
        error: { code: 'GAME_FINISHED', details: { moveId: extraMove.moveId, snapshot } },
      });
      await Promise.all(Object.values(clients).map(barrier));
      for (const events of deliveries) expect(events).toEqual(terminalEvents);
      expect(await db.move.count({ where: { matchId } })).toBe(1);
    });

    it('keeps the match active and accepts an escape from ordinary check', async () => {
      const { clients, deliveries, matchId } = await watchMatch('3k5/9/9/9/9/9/9/9/r8/4K4 b');
      expect(
        await ack<MoveAcceptedPayload>(clients.BLACK, ClientEvent.SubmitMove, {
          ...move(matchId),
          from: { file: 0, rank: 1 },
          to: { file: 4, rank: 1 },
        }),
      ).toMatchObject({ ok: true, data: { checkState: 'CHECK', turn: 'RED', version: 1 } });
      expect(
        await ack<MatchSnapshot>(clients.RED, ClientEvent.JoinMatch, { matchId }),
      ).toMatchObject({
        ok: true,
        data: { status: 'IN_PROGRESS', result: null, checkState: 'CHECK', version: 1 },
      });
      expect(
        await ack<MoveAcceptedPayload>(clients.RED, ClientEvent.SubmitMove, {
          ...move(matchId),
          version: 1,
          from: { file: 4, rank: 0 },
          to: { file: 5, rank: 0 },
        }),
      ).toMatchObject({ ok: true, data: { checkState: 'NONE', turn: 'BLACK', version: 2 } });
      await Promise.all(Object.values(clients).map(barrier));
      for (const events of deliveries) {
        expect(events.map(([event]) => event)).toEqual([
          ServerEvent.MoveAccepted,
          ServerEvent.MoveAccepted,
        ]);
      }
    });
  });

  it('delivers identical persisted payloads to both seats, isolates matches and suppresses retries', async () => {
    const a = await match();
    const b = await match();
    const outsider = await guest();
    const received = new Map<Socket, MoveAcceptedPayload[]>();
    for (const player of [a.red, a.black, b.red, b.black, outsider]) {
      received.set(player.socket, []);
      player.socket.on(ServerEvent.MoveAccepted, (payload) =>
        received.get(player.socket)!.push(payload),
      );
    }
    for (const [player, stored] of [
      [a.red, a.stored],
      [a.black, a.stored],
      [b.red, b.stored],
      [b.black, b.stored],
    ] as const) {
      const joined = await ack<MatchSnapshot>(player.socket, ClientEvent.JoinMatch, {
        matchId: stored.matchId,
      });
      expect(joined).toMatchObject({
        ok: true,
        data: {
          matchId: stored.matchId,
          version: 0,
          ply: 0,
          lastMove: null,
          result: null,
          checkState: 'NONE',
          clocks: { redMs: expect.any(Number), blackMs: 600000 },
        },
      });
      if (joined.ok) {
        expect(joined.data.stateHash).toBe(stateHash(parseFen(joined.data.fen)));
        const reference = (stored.clocks as { turnStartedAt: string }).turnStartedAt;
        expect(joined.data.clocks.redMs).toBe(
          600000 - (Date.parse(joined.data.serverTime) - Date.parse(reference)),
        );
      }
    }
    expect(
      await ack(outsider.socket, ClientEvent.JoinMatch, { matchId: a.stored.matchId }),
    ).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
    const request = move(a.stored.matchId);
    const started = performance.now();
    const accepted = await ack<MoveAcceptedPayload>(a.red.socket, ClientEvent.SubmitMove, request);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) throw new Error('Expected successful move');
    await vi.waitFor(() => {
      expect(received.get(a.red.socket)).toEqual([accepted.data]);
      expect(received.get(a.black.socket)).toEqual([accepted.data]);
    });
    expect(performance.now() - started).toBeLessThan(1000);
    const persisted = await db.move.findUniqueOrThrow({
      where: { matchId_moveId: { matchId: request.matchId, moveId: request.moveId } },
    });
    expect(accepted.data).toEqual({
      matchId: persisted.matchId,
      moveId: persisted.moveId,
      ply: persisted.ply,
      version: persisted.version,
      actorType: 'HUMAN',
      side: 'RED',
      from: persisted.fromSquare,
      to: persisted.toSquare,
      capture: persisted.capture,
      turn: 'BLACK',
      checkState: persisted.checkState,
      fen: persisted.fen,
      stateHash: persisted.stateHash,
      clocks: {
        redMs: (persisted.clockAfter as unknown as ClockState).redMs,
        blackMs: (persisted.clockAfter as unknown as ClockState).blackMs,
      },
      committedAt: persisted.createdAt.toISOString(),
    });
    expect(await ack(a.red.socket, ClientEvent.SubmitMove, request)).toMatchObject({
      ok: true,
      data: accepted.data,
    });
    const next = await ack<MoveAcceptedPayload>(a.black.socket, ClientEvent.SubmitMove, {
      ...move(a.stored.matchId),
      version: 1,
      from: { file: 0, rank: 6 },
      to: { file: 0, rank: 5 },
    });
    expect(next.ok).toBe(true);
    await Promise.all([...received.keys()].map(barrier));
    expect(received.get(a.red.socket)!.map((p) => p.version)).toEqual([1, 2]);
    expect(received.get(a.black.socket)).toEqual(received.get(a.red.socket));
    for (const socket of [b.red.socket, b.black.socket, outsider.socket])
      expect(received.get(socket)).toEqual([]);
    expect(await ack(a.red.socket, ClientEvent.SubmitMove, request)).toMatchObject({
      ok: true,
      data: accepted.data,
    });
    const snapshot = await ack<MatchSnapshot>(a.red.socket, ClientEvent.JoinMatch, {
      matchId: a.stored.matchId,
    });
    expect(snapshot).toMatchObject({
      ok: true,
      data: {
        version: 2,
        ply: 2,
        lastMove: { from: { file: 0, rank: 6 }, to: { file: 0, rank: 5 } },
      },
    });
    await barrier(a.red.socket);
    expect(received.get(a.red.socket)).toHaveLength(2);
  });

  it('keeps SubmitMove to both MoveAccepted deliveries within 500 ms p95 across 20 matches', async () => {
    const concurrency = 20;
    const warmupMoves = 4;
    const measuredMoves = 20;
    const games = await Promise.all(Array.from({ length: concurrency }, () => match()));
    for (const game of games) {
      for (const player of [game.red, game.black]) {
        expect(
          await ack(player.socket, ClientEvent.JoinMatch, { matchId: game.stored.matchId }),
        ).toMatchObject({ ok: true });
      }
    }
    const samples: number[] = [];
    const cycle = [
      { from: { file: 1, rank: 0 }, to: { file: 2, rank: 2 } },
      { from: { file: 1, rank: 9 }, to: { file: 2, rank: 7 } },
      { from: { file: 2, rank: 2 }, to: { file: 1, rank: 0 } },
      { from: { file: 2, rank: 7 }, to: { file: 1, rank: 9 } },
    ];
    const receive = (socket: Socket, moveId: string, started: number) =>
      new Promise<{ payload: MoveAcceptedPayload; elapsedMs: number }>((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.off(ServerEvent.MoveAccepted, onMove);
          reject(new Error('Timed out waiting for measured MoveAccepted'));
        }, 2000);
        function onMove(payload: MoveAcceptedPayload) {
          if (payload.moveId !== moveId) return;
          clearTimeout(timer);
          socket.off(ServerEvent.MoveAccepted, onMove);
          resolve({ payload, elapsedMs: performance.now() - started });
        }
        socket.on(ServerEvent.MoveAccepted, onMove);
      });
    const runMove = async (game: (typeof games)[number], version: number, measured: boolean) => {
      const request = { ...move(game.stored.matchId), version, ...cycle[version % cycle.length] };
      const started = performance.now();
      const redDelivery = receive(game.red.socket, request.moveId, started);
      const blackDelivery = receive(game.black.socket, request.moveId, started);
      const response = ack<MoveAcceptedPayload>(
        version % 2 === 0 ? game.red.socket : game.black.socket,
        ClientEvent.SubmitMove,
        request,
      );
      const [red, black, accepted] = await Promise.all([redDelivery, blackDelivery, response]);
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) throw new Error('Measured move was rejected');
      expect(red.payload).toEqual(accepted.data);
      expect(black.payload).toEqual(accepted.data);
      expect(red.payload.version).toBe(version + 1);
      expect(red.payload.stateHash).toBe(stateHash(parseFen(red.payload.fen)));
      if (measured) samples.push(Math.max(red.elapsedMs, black.elapsedMs));
    };
    // Synchronized rounds maintain 20 concurrent submissions, one per independent match.
    for (let version = 0; version < warmupMoves + measuredMoves; version++) {
      await Promise.all(games.map((game) => runMove(game, version, version >= warmupMoves)));
    }
    samples.sort((a, b) => a - b);
    const percentile = (fraction: number) => samples[Math.ceil(samples.length * fraction) - 1];
    const result = {
      concurrency,
      warmupSamples: concurrency * warmupMoves,
      samples: samples.length,
      p50Ms: Number(percentile(0.5).toFixed(2)),
      p95Ms: Number(percentile(0.95).toFixed(2)),
      p99Ms: Number(percentile(0.99).toFixed(2)),
      maxMs: Number(samples[samples.length - 1].toFixed(2)),
    };
    console.info(`MoveAccepted latency (both sockets): ${JSON.stringify(result)}`);
    expect(samples).toHaveLength(concurrency * measuredMoves);
    expect(percentile(0.95)).toBeLessThanOrEqual(500);
  }, 60_000);

  it('publishes nothing when validation or the database commit fails', async () => {
    const a = await match();
    await ack(a.red.socket, ClientEvent.JoinMatch, { matchId: a.stored.matchId });
    const received: unknown[] = [];
    a.red.socket.on(ServerEvent.MoveAccepted, (payload) => received.push(payload));
    expect(
      await ack(a.red.socket, ClientEvent.SubmitMove, {
        ...move(a.stored.matchId),
        to: { file: 8, rank: 9 },
      }),
    ).toMatchObject({ ok: false, error: { code: 'MOVE_ILLEGAL' } });
    const repository = app.get(MatchRepository);
    const commit = vi
      .spyOn(repository, 'commitMove')
      .mockRejectedValueOnce(new Error('Commit failed'));
    try {
      expect(await ack(a.red.socket, ClientEvent.SubmitMove, move(a.stored.matchId))).toMatchObject(
        { ok: false, error: { code: 'INTERNAL_ERROR' } },
      );
      await barrier(a.red.socket);
      expect(received).toEqual([]);
      expect(await db.move.count({ where: { matchId: a.stored.matchId } })).toBe(0);
    } finally {
      commit.mockRestore();
    }
  });

  it('returns a finished snapshot without publishing match events', async () => {
    const a = await match();
    await db.match.update({
      where: { matchId: a.stored.matchId },
      data: { status: 'FINISHED', winner: 'BLACK', endReason: 'RESIGN', endedAt: new Date() },
    });
    expect(
      await ack(a.red.socket, ClientEvent.JoinMatch, { matchId: a.stored.matchId }),
    ).toMatchObject({
      ok: true,
      data: { status: 'FINISHED', result: { winner: 'BLACK', endReason: 'RESIGN' } },
    });
  });

  it('resumes a room seat using the cookie, preserves JoinRoom deadlines and publishes CONNECTED once', async () => {
    const red = await guest();
    const black = await guest();
    const created = await ack<RoomView>(red.socket, ClientEvent.CreateRoom, {
      timeControl: { initialMinutes: 15, incrementSeconds: 0 },
      preferredSide: 'RED',
    });
    if (!created.ok) throw new Error('Expected room');
    const joined = await ack<RoomView>(black.socket, ClientEvent.JoinRoom, {
      roomId: created.data.roomId,
    });
    if (!joined.ok) throw new Error('Expected started room');
    const { roomId, matchId } = joined.data;
    const disconnectedAt = new Date(Date.now() - 1000);
    await db.roomSeat.update({
      where: { roomId_side: { roomId, side: 'RED' } },
      data: { connectionState: 'RECONNECTING', disconnectedAt },
    });
    await ack(red.socket, ClientEvent.JoinRoom, { roomId });
    expect(
      await db.roomSeat.findUniqueOrThrow({ where: { roomId_side: { roomId, side: 'RED' } } }),
    ).toMatchObject({ connectionState: 'RECONNECTING', disconnectedAt });
    const events: unknown[] = [];
    black.socket.on(ServerEvent.ConnectionState, (payload) => events.push(payload));
    const resumed = await ack<JoinMatchResult>(red.socket, ClientEvent.JoinMatch, {
      matchId,
      afterPly: 0,
      guestId: black.guestId,
      side: 'BLACK',
    });
    expect(resumed).toMatchObject({ ok: true, data: { history: [], ply: 0, version: 0 } });
    expect(
      await db.roomSeat.findUniqueOrThrow({ where: { roomId_side: { roomId, side: 'RED' } } }),
    ).toMatchObject({ connectionState: 'CONNECTED', disconnectedAt: null });
    await vi.waitFor(() =>
      expect(events).toEqual([
        {
          matchId,
          side: 'RED',
          connectionState: 'CONNECTED',
          disconnectedAt: null,
          policyDeadline: null,
        },
      ]),
    );
    await ack(red.socket, ClientEvent.JoinMatch, { matchId });
    await barrier(black.socket);
    expect(events).toHaveLength(1);
  });

  it('keeps NOT_FOUND and ACCESS_DENIED for bad match IDs and credentials', async () => {
    const a = await match();
    for (const matchId of ['invalid', randomUUID()])
      expect(await ack(a.red.socket, ClientEvent.JoinMatch, { matchId })).toMatchObject({
        ok: false,
        error: { code: 'NOT_FOUND' },
      });
    await db.guestSession.update({
      where: { guestId: a.red.guestId },
      data: { expiresAt: new Date(0) },
    });
    expect(
      await ack(a.red.socket, ClientEvent.JoinMatch, { matchId: a.stored.matchId }),
    ).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
    const anonymous = io(baseUrl, { transports: ['websocket'], reconnection: false });
    sockets.push(anonymous);
    expect(
      await ack(anonymous, ClientEvent.JoinMatch, { matchId: a.stored.matchId }),
    ).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
    const invalidToken = io(baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { cookie: `xq_rt=${'x'.repeat(43)}` },
    });
    sockets.push(invalidToken);
    expect(
      await ack(invalidToken, ClientEvent.JoinMatch, { matchId: a.stored.matchId }),
    ).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
  });
});
