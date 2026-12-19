import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createInitialPosition, parseFen } from '@xiangqi/rules';
import {
  ClientEvent,
  RANKED_TIME_CONTROL,
  ServerEvent,
  SystemEvent,
  calculateEloSettlement,
  type Ack,
  type DrawOfferPayload,
  type GameEndedPayload,
  type JoinMatchResult,
  type MoveAcceptedPayload,
  type RatingUpdatedPayload,
  type RoomView,
  type Side,
} from '@xiangqi/shared';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../app.module';
import { configureApp } from '../../bootstrap';
import { PrismaService } from '../../database/prisma.service';
import { TEST_DATABASE_URL, hasTestDb, resetTestDatabase } from '../../test/test-db';
import { AiWorkerService } from '../ai/ai-worker.service';
import { ACCESS_COOKIE, AccountClock, AccountTokens } from '../auth/account-tokens';
import { ClockScheduler } from '../clock/clock.scheduler';
import { ClockService } from '../clock/clock.service';
import { RankedScheduler } from '../ranked/ranked.scheduler';
import { MatchRepository } from './match.repository';
import { MatchService } from './match.service';
import { settleRankedMatch } from './rating-settlement';

// Double-chariot mate in 1: Red Chariot at (0,8) guards rank 8, Red Chariot at (1,7) moves to (1,9) -> CHECKMATE.
const MATE_IN_ONE_FEN = '4k4/R8/1R7/9/9/9/9/9/9/3K5 w';

describe.skipIf(!hasTestDb)('SCRUM-216 Elo settlement formula, idempotency and draw (E2E)', () => {
  let app: INestApplication;
  let db: PrismaService;
  let matchService: MatchService;
  let baseUrl: string;
  let now = new Date('2026-12-19T10:00:00.000Z');
  const origin = 'https://elo-qa216.example.test';
  const clock = { now: () => new Date(now) };
  const originalEnv = { ...process.env };
  const openSockets: Socket[] = [];

  async function createAccount(elo = 1200, nickname: string | null = null, achievedAt?: Date) {
    return db.account.create({
      data: {
        emailNormalized: `${randomUUID()}@example.test`,
        passwordHash: 'qa216-test-hash',
        elo,
        nickname,
        ...(achievedAt ? { eloAchievedAt: achievedAt } : {}),
      },
    });
  }

  function accessCookie(accountId: string): string {
    return `${ACCESS_COOKIE}=${app.get(AccountTokens).sign(accountId)}`;
  }

  async function createGuestCookie(nickname: string): Promise<{ guestId: string; cookie: string }> {
    const res = await fetch(`${baseUrl}/api/guest-session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname }),
    });
    expect(res.status).toBe(201);
    const cookie = res.headers.get('set-cookie')!.split(';')[0];
    const { guestId } = (await res.json()) as { guestId: string };
    return { guestId, cookie };
  }

  async function connectSocket(cookie: string) {
    const socket = io(baseUrl, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: { cookie, origin },
    });
    openSockets.push(socket);
    const endedEvents: GameEndedPayload[] = [];
    const ratingEvents: RatingUpdatedPayload[] = [];
    socket.on(ServerEvent.GameEnded, (payload: GameEndedPayload) => endedEvents.push(payload));
    socket.on(ServerEvent.RatingUpdated, (payload: RatingUpdatedPayload) =>
      ratingEvents.push(payload),
    );
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    return { socket, endedEvents, ratingEvents };
  }

  async function emitAck<T>(socket: Socket, event: string, payload: object): Promise<Ack<T>> {
    return socket.timeout(3000).emitWithAck(event, {
      requestId: `qa216_${randomUUID().slice(0, 8)}`,
      ...payload,
    });
  }

  function accepted<T>(ack: Ack<T>, label: string): T {
    if (!ack.ok) throw new Error(`${label} failed with ${ack.error.code}: ${ack.error.message}`);
    return ack.data;
  }

  async function flush(sockets: Socket[]) {
    await Promise.all(
      sockets.map((socket) =>
        socket.connected ? socket.timeout(3000).emitWithAck(SystemEvent.Ping, {}) : 0,
      ),
    );
  }

  async function createRankedMatch(
    redElo: number,
    blackElo: number,
    options: {
      fen?: string;
      redAchievedAt?: Date;
      blackAchievedAt?: Date;
      redMs?: number;
      blackMs?: number;
    } = {},
  ) {
    const redAccount = await createAccount(redElo, 'RedRanked', options.redAchievedAt);
    const blackAccount = await createAccount(blackElo, 'BlackRanked', options.blackAchievedAt);
    const position = options.fen ? parseFen(options.fen) : createInitialPosition();
    const match = await db.match.create({
      data: {
        mode: 'PVP_RANKED',
        status: 'IN_PROGRESS',
        redAccountId: redAccount.accountId,
        blackAccountId: blackAccount.accountId,
        timeControl: RANKED_TIME_CONTROL,
        turn: position.turn,
        snapshot: {
          board: position.board.map((cell) => (cell ? { ...cell } : null)),
          turn: position.turn,
        },
        clocks: {
          redMs: options.redMs ?? 600_000,
          blackMs: options.blackMs ?? 600_000,
          turnStartedAt: now.toISOString(),
        },
        createdAt: now,
      },
    });
    const red = await connectSocket(accessCookie(redAccount.accountId));
    const black = await connectSocket(accessCookie(blackAccount.accountId));
    accepted(
      await emitAck<JoinMatchResult>(red.socket, ClientEvent.JoinMatch, {
        matchId: match.matchId,
        afterPly: 0,
      }),
      'JoinMatch RED',
    );
    accepted(
      await emitAck<JoinMatchResult>(black.socket, ClientEvent.JoinMatch, {
        matchId: match.matchId,
        afterPly: 0,
      }),
      'JoinMatch BLACK',
    );
    return { match, redAccount, blackAccount, red, black };
  }

  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.ACCOUNT_ORIGIN = origin;
    process.env.ACCOUNT_TOKEN_SECRET = 'scrum216-elo-test-secret-at-least-32-bytes';
    process.env.ACCOUNT_COOKIE_INSECURE_LOCAL = 'false';

    const requireBuilt = createRequire(resolve(process.cwd(), 'package.json'));
    const builtAi = requireBuilt('./dist/modules/ai/ai-worker.service.js') as {
      AiWorkerService: new () => AiWorkerService;
    };

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AiWorkerService)
      .useValue(new builtAi.AiWorkerService())
      .overrideProvider(ClockService)
      .useValue(Object.assign(new ClockService(), clock))
      .overrideProvider(AccountClock)
      .useValue(clock)
      .overrideProvider(ClockScheduler)
      .useValue({ start() {}, async onModuleDestroy() {} })
      .overrideProvider(RankedScheduler)
      .useValue({})
      .compile();

    app = configureApp(moduleRef.createNestApplication());
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    db = app.get(PrismaService);
    matchService = app.get(MatchService);
  }, 30_000);

  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const socket of openSockets.splice(0)) socket.disconnect();
    now = new Date('2026-12-19T10:00:00.000Z');
    await db.ratingSettlement.deleteMany();
    await db.rankedQueueTicket.deleteMany();
    await db.move.deleteMany();
    await db.match.deleteMany();
    await db.roomSeat.deleteMany();
    await db.room.deleteMany();
    await db.account.deleteMany();
    await db.guestSession.deleteMany();
  });

  afterAll(async () => {
    for (const socket of openSockets.splice(0)) socket.disconnect();
    await app?.close();
    for (const key of [
      'DATABASE_URL',
      'ACCOUNT_ORIGIN',
      'ACCOUNT_TOKEN_SECRET',
      'ACCOUNT_COOKIE_INSECURE_LOCAL',
    ]) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  describe('1. Elo formula accuracy (BR-26..BR-29: E=1/(1+10^((Rb-Ra)/400)), K=32, S=1/0.5/0)', () => {
    it.each([
      // Equal ratings (1200 vs 1200): E = 0.5
      { redElo: 1200, blackElo: 1200, winner: 'RED' as Side | null, redDelta: 16, blackDelta: -16 },
      {
        redElo: 1200,
        blackElo: 1200,
        winner: 'BLACK' as Side | null,
        redDelta: -16,
        blackDelta: 16,
      },
      { redElo: 1200, blackElo: 1200, winner: null, redDelta: 0, blackDelta: 0 },
      // Gap 200 (1200 vs 1400): Ea ≈ 0.240253, Eb ≈ 0.759747
      { redElo: 1200, blackElo: 1400, winner: 'RED' as Side | null, redDelta: 24, blackDelta: -24 },
      { redElo: 1200, blackElo: 1400, winner: 'BLACK' as Side | null, redDelta: -8, blackDelta: 8 },
      { redElo: 1200, blackElo: 1400, winner: null, redDelta: 8, blackDelta: -8 },
      // Gap 400 (1200 vs 1600): Ea = 1/11 ≈ 0.090909, Eb = 10/11 ≈ 0.909091
      { redElo: 1200, blackElo: 1600, winner: 'RED' as Side | null, redDelta: 29, blackDelta: -29 },
      { redElo: 1200, blackElo: 1600, winner: 'BLACK' as Side | null, redDelta: -3, blackDelta: 3 },
      { redElo: 1200, blackElo: 1600, winner: null, redDelta: 13, blackDelta: -13 },
      // Reversed favorite (1600 vs 1200): exact mirror symmetry
      { redElo: 1600, blackElo: 1200, winner: 'RED' as Side | null, redDelta: 3, blackDelta: -3 },
      {
        redElo: 1600,
        blackElo: 1200,
        winner: 'BLACK' as Side | null,
        redDelta: -29,
        blackDelta: 29,
      },
      { redElo: 1600, blackElo: 1200, winner: null, redDelta: -13, blackDelta: 13 },
    ])(
      'computes exact rounded Elo changes for $redElo vs $blackElo (winner=$winner -> $redDelta / $blackDelta)',
      ({ redElo, blackElo, winner, redDelta, blackDelta }) => {
        const result = calculateEloSettlement(redElo, blackElo, winner);
        expect(result).toEqual({
          RED: { ratingBefore: redElo, ratingAfter: redElo + redDelta, delta: redDelta },
          BLACK: { ratingBefore: blackElo, ratingAfter: blackElo + blackDelta, delta: blackDelta },
        });
        expect(result.RED.delta + result.BLACK.delta).toBe(0);
      },
    );
  });

  describe('2. Draw settlement (S=0.5), RatingUpdated broadcast and eloAchievedAt (UC-19, FR-37, AC-27)', () => {
    it('settles an equal-Elo draw (1200 vs 1200) via DrawOffer/DrawResponse with delta 0, preserves eloAchievedAt, and broadcasts RatingUpdated once', async () => {
      const priorAchievedAt = new Date('2026-12-01T00:00:00.000Z');
      const { match, redAccount, blackAccount, red, black } = await createRankedMatch(1200, 1200, {
        redAchievedAt: priorAchievedAt,
        blackAchievedAt: priorAchievedAt,
      });

      const offer = accepted(
        await emitAck<DrawOfferPayload>(red.socket, ClientEvent.DrawOffer, {
          matchId: match.matchId,
          version: 0,
        }),
        'DrawOffer',
      );
      now = new Date('2026-12-19T10:01:00.000Z');
      const closed = accepted(
        await emitAck<DrawOfferPayload>(black.socket, ClientEvent.DrawResponse, {
          matchId: match.matchId,
          offerId: offer.offerId,
          action: 'ACCEPT',
        }),
        'DrawResponse ACCEPT',
      );
      expect(closed.status).toBe('ACCEPTED');
      await flush([red.socket, black.socket]);

      const expectedRating: RatingUpdatedPayload = {
        matchId: match.matchId,
        settledAt: now.toISOString(),
        players: {
          RED: { accountId: redAccount.accountId, ratingBefore: 1200, ratingAfter: 1200, delta: 0 },
          BLACK: {
            accountId: blackAccount.accountId,
            ratingBefore: 1200,
            ratingAfter: 1200,
            delta: 0,
          },
        },
      };

      for (const client of [red, black]) {
        expect(client.endedEvents).toHaveLength(1);
        expect(client.endedEvents[0]).toMatchObject({
          matchId: match.matchId,
          winner: null,
          endReason: 'DRAW_AGREEMENT',
        });
        expect(client.ratingEvents).toEqual([expectedRating]);
      }

      // Verify persisted RatingSettlement and account counters (eloAchievedAt unchanged when delta=0).
      expect(
        await db.ratingSettlement.findUniqueOrThrow({ where: { matchId: match.matchId } }),
      ).toMatchObject({
        redBefore: 1200,
        redAfter: 1200,
        blackBefore: 1200,
        blackAfter: 1200,
        winner: null,
        settledAt: now,
      });
      for (const acc of [redAccount, blackAccount]) {
        expect(
          await db.account.findUniqueOrThrow({ where: { accountId: acc.accountId } }),
        ).toMatchObject({
          elo: 1200,
          eloAchievedAt: priorAchievedAt,
          rankedWins: 0,
          rankedDraws: 1,
          rankedLosses: 0,
        });
      }

      // Rejoining finished match exposes ratingChanges in MatchSnapshot.
      const snapshot = accepted(
        await emitAck<JoinMatchResult>(red.socket, ClientEvent.JoinMatch, {
          matchId: match.matchId,
        }),
        'JoinMatch finished draw',
      );
      expect(snapshot.ratingChanges).toEqual(expectedRating.players);
    });

    it('settles an unequal-Elo draw (1200 vs 1400 -> +8 / -8) via DrawOffer/DrawResponse and updates eloAchievedAt', async () => {
      const priorAchievedAt = new Date('2026-12-01T00:00:00.000Z');
      const { match, redAccount, blackAccount, red, black } = await createRankedMatch(1200, 1400, {
        redAchievedAt: priorAchievedAt,
        blackAchievedAt: priorAchievedAt,
      });

      const offer = accepted(
        await emitAck<DrawOfferPayload>(red.socket, ClientEvent.DrawOffer, {
          matchId: match.matchId,
          version: 0,
        }),
        'DrawOffer unequal',
      );
      now = new Date('2026-12-19T10:02:00.000Z');
      accepted(
        await emitAck<DrawOfferPayload>(black.socket, ClientEvent.DrawResponse, {
          matchId: match.matchId,
          offerId: offer.offerId,
          action: 'ACCEPT',
        }),
        'DrawResponse unequal ACCEPT',
      );
      await flush([red.socket, black.socket]);

      const expectedRating: RatingUpdatedPayload = {
        matchId: match.matchId,
        settledAt: now.toISOString(),
        players: {
          RED: { accountId: redAccount.accountId, ratingBefore: 1200, ratingAfter: 1208, delta: 8 },
          BLACK: {
            accountId: blackAccount.accountId,
            ratingBefore: 1400,
            ratingAfter: 1392,
            delta: -8,
          },
        },
      };
      expect(red.ratingEvents).toEqual([expectedRating]);
      expect(black.ratingEvents).toEqual([expectedRating]);

      expect(
        await db.account.findUniqueOrThrow({ where: { accountId: redAccount.accountId } }),
      ).toMatchObject({
        elo: 1208,
        eloAchievedAt: now,
        rankedWins: 0,
        rankedDraws: 1,
        rankedLosses: 0,
      });
      expect(
        await db.account.findUniqueOrThrow({ where: { accountId: blackAccount.accountId } }),
      ).toMatchObject({
        elo: 1392,
        eloAchievedAt: now,
        rankedWins: 0,
        rankedDraws: 1,
        rankedLosses: 0,
      });
    });
  });

  describe('3. Endings (Checkmate, Timeout, Resign) & Idempotency / Single Transaction (BR-32, NFR-20)', () => {
    it('settles checkmate (1200 vs 1600 -> +29 / -29) via SubmitMove once and ignores moveId replay / repeat finalize', async () => {
      const { match, redAccount, blackAccount, red, black } = await createRankedMatch(1200, 1600, {
        fen: MATE_IN_ONE_FEN,
      });

      const moveId = randomUUID();
      now = new Date('2026-12-19T10:03:00.000Z');
      const mateMove = {
        matchId: match.matchId,
        moveId,
        version: 0,
        from: { file: 1, rank: 7 },
        to: { file: 1, rank: 9 },
      };

      const committed = accepted(
        await emitAck<MoveAcceptedPayload>(red.socket, ClientEvent.SubmitMove, mateMove),
        'Checkmate SubmitMove',
      );
      expect(committed.checkState).toBe('CHECKMATE');
      await flush([red.socket, black.socket]);

      // Retry exact same moveId (UC-06 E3) and call finalizeMatch + checkTimeout again -> strictly idempotent!
      const replayed = accepted(
        await emitAck<MoveAcceptedPayload>(red.socket, ClientEvent.SubmitMove, mateMove),
        'Checkmate replay',
      );
      expect(replayed).toEqual(committed);
      expect(
        await matchService.finalizeMatch(match.matchId, { winner: 'RED', endReason: 'CHECKMATE' }),
      ).toMatchObject({ finalized: false });
      await matchService.checkTimeout(match.matchId);
      await flush([red.socket, black.socket]);

      const expectedRating: RatingUpdatedPayload = {
        matchId: match.matchId,
        settledAt: now.toISOString(),
        players: {
          RED: {
            accountId: redAccount.accountId,
            ratingBefore: 1200,
            ratingAfter: 1229,
            delta: 29,
          },
          BLACK: {
            accountId: blackAccount.accountId,
            ratingBefore: 1600,
            ratingAfter: 1571,
            delta: -29,
          },
        },
      };
      expect(red.endedEvents).toHaveLength(1);
      expect(black.endedEvents).toHaveLength(1);
      expect(red.endedEvents[0]).toMatchObject({ winner: 'RED', endReason: 'CHECKMATE' });
      expect(red.ratingEvents).toEqual([expectedRating]);
      expect(black.ratingEvents).toEqual([expectedRating]);

      expect(await db.ratingSettlement.count({ where: { matchId: match.matchId } })).toBe(1);
      expect(
        await db.account.findUniqueOrThrow({ where: { accountId: redAccount.accountId } }),
      ).toMatchObject({ elo: 1229, rankedWins: 1, rankedDraws: 0, rankedLosses: 0 });
      expect(
        await db.account.findUniqueOrThrow({ where: { accountId: blackAccount.accountId } }),
      ).toMatchObject({ elo: 1571, rankedWins: 0, rankedDraws: 0, rankedLosses: 1 });

      // Direct DB check: Unique(matchId) PK rejects duplicate RatingSettlement inserts with P2002.
      await expect(
        db.ratingSettlement.create({
          data: {
            matchId: match.matchId,
            redAccountId: redAccount.accountId,
            blackAccountId: blackAccount.accountId,
            redBefore: 1229,
            redAfter: 1258,
            blackBefore: 1571,
            blackAfter: 1542,
            winner: 'RED',
            settledAt: now,
          },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });

      // Direct helper idempotency: calling settleRankedMatch again returns undefined without mutating Elo.
      const finishedMatch = await db.match.findUniqueOrThrow({ where: { matchId: match.matchId } });
      const repeatSettlement = await db.$transaction((tx) =>
        settleRankedMatch(tx, finishedMatch, 'RED', now),
      );
      expect(repeatSettlement).toBeUndefined();
      expect(
        (await db.account.findUniqueOrThrow({ where: { accountId: redAccount.accountId } })).elo,
      ).toBe(1229);
    });

    it('settles Resign and Timeout only once under competing triggers and repeat Resign (E3)', async () => {
      // Subcase A: Favorite BLACK (1400) wins when RED (1200) resigns -> -8 / +8, repeat Resign never double-counts.
      const gameA = await createRankedMatch(1200, 1400);
      now = new Date('2026-12-19T10:04:00.000Z');
      const [firstResign, secondResign] = await Promise.all([
        emitAck<GameEndedPayload>(gameA.red.socket, ClientEvent.Resign, {
          matchId: gameA.match.matchId,
          version: 0,
        }),
        emitAck<GameEndedPayload>(gameA.red.socket, ClientEvent.Resign, {
          matchId: gameA.match.matchId,
          version: 0,
        }),
      ]);
      const endedA = accepted(firstResign, 'First resign');
      expect(accepted(secondResign, 'Repeat resign')).toEqual(endedA);
      await flush([gameA.red.socket, gameA.black.socket]);

      expect(gameA.red.ratingEvents).toHaveLength(1);
      expect(gameA.black.ratingEvents).toHaveLength(1);
      expect(gameA.red.ratingEvents[0].players).toEqual({
        RED: {
          accountId: gameA.redAccount.accountId,
          ratingBefore: 1200,
          ratingAfter: 1192,
          delta: -8,
        },
        BLACK: {
          accountId: gameA.blackAccount.accountId,
          ratingBefore: 1400,
          ratingAfter: 1408,
          delta: 8,
        },
      });
      expect(await db.ratingSettlement.count({ where: { matchId: gameA.match.matchId } })).toBe(1);

      // Subcase B: Timeout settles once and broadcasts RatingUpdated once.
      const gameB = await createRankedMatch(1200, 1200, { redMs: 1000, blackMs: 600_000 });
      now = new Date(now.getTime() + 1500);
      await Promise.all([
        matchService.checkTimeout(gameB.match.matchId),
        matchService.checkTimeout(gameB.match.matchId),
      ]);
      await flush([gameB.red.socket, gameB.black.socket]);

      expect(gameB.red.endedEvents).toHaveLength(1);
      expect(gameB.red.endedEvents[0]).toMatchObject({ winner: 'BLACK', endReason: 'TIMEOUT' });
      expect(gameB.red.ratingEvents).toHaveLength(1);
      expect(gameB.black.ratingEvents).toHaveLength(1);
      expect(gameB.red.ratingEvents[0].players).toEqual({
        RED: {
          accountId: gameB.redAccount.accountId,
          ratingBefore: 1200,
          ratingAfter: 1184,
          delta: -16,
        },
        BLACK: {
          accountId: gameB.blackAccount.accountId,
          ratingBefore: 1200,
          ratingAfter: 1216,
          delta: 16,
        },
      });
    });

    it('serializes concurrent settlements sharing an account without lost Elo updates and rolls back atomically on transaction failure', async () => {
      // Part 1: Account A finishes 2 concurrent ranked matches against B and C (all start at 1200, A wins both).
      const accA = await createAccount(1200, 'SharedA');
      const accB = await createAccount(1200, 'OppB');
      const accC = await createAccount(1200, 'OppC');
      const init = createInitialPosition();
      const snapshot = {
        board: init.board.map((cell) => (cell ? { ...cell } : null)),
        turn: init.turn,
      };
      const clocks = { redMs: 600_000, blackMs: 600_000, turnStartedAt: now.toISOString() };

      const [match1, match2] = await Promise.all([
        db.match.create({
          data: {
            mode: 'PVP_RANKED',
            redAccountId: accA.accountId,
            blackAccountId: accB.accountId,
            timeControl: RANKED_TIME_CONTROL,
            snapshot,
            clocks,
          },
        }),
        db.match.create({
          data: {
            mode: 'PVP_RANKED',
            redAccountId: accC.accountId,
            blackAccountId: accA.accountId,
            timeControl: RANKED_TIME_CONTROL,
            snapshot,
            clocks,
          },
        }),
      ]);

      await Promise.all([
        matchService.finalizeMatch(match1.matchId, { winner: 'RED', endReason: 'RESIGN' }),
        matchService.finalizeMatch(match2.matchId, { winner: 'BLACK', endReason: 'RESIGN' }),
      ]);

      // First win moves A from 1200 -> 1216 (+16); second win against 1200 moves A from 1216 -> 1231 (+15).
      const finalA = await db.account.findUniqueOrThrow({ where: { accountId: accA.accountId } });
      expect(finalA).toMatchObject({
        elo: 1231,
        rankedWins: 2,
        rankedDraws: 0,
        rankedLosses: 0,
      });
      expect(
        await db.ratingSettlement.count({
          where: { matchId: { in: [match1.matchId, match2.matchId] } },
        }),
      ).toBe(2);

      // Part 2: Atomic rollback — if a failure happens inside the finalization transaction after settling,
      // match status, RatingSettlement, and account Elo all roll back together.
      const accD = await createAccount(1200, 'RollbackD');
      const accE = await createAccount(1200, 'RollbackE');
      const rollbackMatch = await db.match.create({
        data: {
          mode: 'PVP_RANKED',
          redAccountId: accD.accountId,
          blackAccountId: accE.accountId,
          timeControl: RANKED_TIME_CONTROL,
          snapshot,
          clocks,
        },
      });
      const repo = app.get(MatchRepository);
      await expect(
        db.$transaction(async (tx) => {
          const locked = await tx.match.findUniqueOrThrow({
            where: { matchId: rollbackMatch.matchId },
          });
          await repo.finalizeLocked(tx, locked, { winner: 'RED', endReason: 'RESIGN' }, now);
          throw new Error('Simulated transaction failure after settlement');
        }),
      ).rejects.toThrow('Simulated transaction failure after settlement');

      expect(
        await db.match.findUniqueOrThrow({ where: { matchId: rollbackMatch.matchId } }),
      ).toMatchObject({ status: 'IN_PROGRESS', winner: null });
      expect(await db.ratingSettlement.count({ where: { matchId: rollbackMatch.matchId } })).toBe(
        0,
      );
      expect(
        (await db.account.findUniqueOrThrow({ where: { accountId: accD.accountId } })).elo,
      ).toBe(1200);
      expect(
        (await db.account.findUniqueOrThrow({ where: { accountId: accE.accountId } })).elo,
      ).toBe(1200);
    });
  });

  describe('4. Casual PVP and PVE matches never change Elo or emit RatingUpdated (FR-40, BR-32)', () => {
    it('does not create RatingSettlement, mutate account Elo, or emit RatingUpdated for casual PVP matches', async () => {
      // Signed-in account also holding a guest session cookie to prove mode governs settlement.
      const signedIn = await createAccount(1350, 'CasualOwner');
      const hostGuest = await createGuestCookie('CasualRed');
      const joinGuest = await createGuestCookie('CasualBlack');

      const red = await connectSocket(`${hostGuest.cookie}; ${accessCookie(signedIn.accountId)}`);
      const black = await connectSocket(joinGuest.cookie);

      const room = accepted(
        await emitAck<RoomView>(red.socket, ClientEvent.CreateRoom, {
          timeControl: { initialMinutes: 10, incrementSeconds: 0 },
          preferredSide: 'RED',
        }),
        'CreateRoom casual',
      );
      const started = accepted(
        await emitAck<RoomView>(black.socket, ClientEvent.JoinRoom, { roomId: room.roomId }),
        'JoinRoom casual',
      );
      const matchId = started.matchId!;
      accepted(
        await emitAck<JoinMatchResult>(red.socket, ClientEvent.JoinMatch, { matchId, afterPly: 0 }),
        'JoinMatch casual RED',
      );
      accepted(
        await emitAck<JoinMatchResult>(black.socket, ClientEvent.JoinMatch, {
          matchId,
          afterPly: 0,
        }),
        'JoinMatch casual BLACK',
      );

      accepted(
        await emitAck<GameEndedPayload>(red.socket, ClientEvent.Resign, { matchId, version: 0 }),
        'Resign casual PVP',
      );
      await flush([red.socket, black.socket]);

      expect(red.endedEvents).toHaveLength(1);
      expect(black.endedEvents).toHaveLength(1);
      expect(red.ratingEvents).toHaveLength(0);
      expect(black.ratingEvents).toHaveLength(0);
      expect(await db.ratingSettlement.count()).toBe(0);
      expect(
        await db.account.findUniqueOrThrow({ where: { accountId: signedIn.accountId } }),
      ).toMatchObject({ elo: 1350, rankedWins: 0, rankedDraws: 0, rankedLosses: 0 });

      const snapshot = accepted(
        await emitAck<JoinMatchResult>(red.socket, ClientEvent.JoinMatch, { matchId }),
        'JoinMatch finished casual',
      );
      expect(snapshot.status).toBe('FINISHED');
      expect(snapshot.ratingChanges).toBeUndefined();
    });

    it('does not create RatingSettlement, mutate account Elo, or emit RatingUpdated for PVE matches', async () => {
      const signedIn = await createAccount(1420, 'PveOwner');
      const humanGuest = await createGuestCookie('HumanPve');
      const human = await connectSocket(
        `${humanGuest.cookie}; ${accessCookie(signedIn.accountId)}`,
      );

      const created = accepted(
        await emitAck<JoinMatchResult>(human.socket, ClientEvent.CreateAIMatch, {
          timeControl: { initialMinutes: 10, incrementSeconds: 0 },
          preferredSide: 'RED',
          difficulty: 'EASY',
        }),
        'CreateAIMatch',
      );
      const matchId = created.matchId;
      accepted(
        await emitAck<JoinMatchResult>(human.socket, ClientEvent.JoinMatch, {
          matchId,
          afterPly: 0,
        }),
        'JoinMatch PVE',
      );
      accepted(
        await emitAck<GameEndedPayload>(human.socket, ClientEvent.Resign, { matchId, version: 0 }),
        'Resign PVE',
      );
      await flush([human.socket]);

      expect(human.endedEvents).toHaveLength(1);
      expect(human.ratingEvents).toHaveLength(0);
      expect(await db.ratingSettlement.count()).toBe(0);
      expect(
        await db.account.findUniqueOrThrow({ where: { accountId: signedIn.accountId } }),
      ).toMatchObject({ elo: 1420, rankedWins: 0, rankedDraws: 0, rankedLosses: 0 });

      const snapshot = accepted(
        await emitAck<JoinMatchResult>(human.socket, ClientEvent.JoinMatch, { matchId }),
        'JoinMatch finished PVE',
      );
      expect(snapshot.status).toBe('FINISHED');
      expect(snapshot.ratingChanges).toBeUndefined();
    });
  });
});
