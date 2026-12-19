import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  ClientEvent,
  RANKED_TIME_CONTROL,
  ServerEvent,
  type Ack,
  type CancelRankedQueueResult,
  type MatchFoundPayload,
  type RankedTicketView,
} from '@xiangqi/shared';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../app.module';
import { configureApp } from '../../bootstrap';
import { PrismaService } from '../../database/prisma.service';
import { TEST_DATABASE_URL, hasTestDb, resetTestDatabase } from '../../test/test-db';
import { ACCESS_COOKIE, AccountClock, AccountTokens } from '../auth/account-tokens';
import { ClockService } from '../clock/clock.service';
import { RankedMatch } from './ranked.match';
import { RankedScheduler } from './ranked.scheduler';
import { RankedService } from './ranked.service';

describe.skipIf(!hasTestDb)('SCRUM-211 ranked matchmaking concurrency and Elo window (E2E)', () => {
  let app: INestApplication;
  let db: PrismaService;
  let rankedService: RankedService;
  let rankedMatch: RankedMatch;
  let baseUrl: string;
  let now = new Date('2026-12-19T00:00:00.000Z');
  const origin = 'https://ranked-qa211.example.test';
  const clock = { now: () => new Date(now) };
  const originalEnv = { ...process.env };
  const openSockets: Socket[] = [];

  const advanceMs = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };

  async function createAccount(elo = 1200, nickname: string | null = null) {
    return db.account.create({
      data: {
        emailNormalized: `${randomUUID()}@example.test`,
        passwordHash: 'qa211-test-hash',
        elo,
        nickname,
      },
    });
  }

  function accessCookie(accountId: string): string {
    return `${ACCESS_COOKIE}=${app.get(AccountTokens).sign(accountId)}`;
  }

  async function connectClient(cookie = '', clientOrigin = origin) {
    const socket = io(baseUrl, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: { cookie, origin: clientOrigin },
    });
    openSockets.push(socket);
    const matchFoundEvents: MatchFoundPayload[] = [];
    socket.on(ServerEvent.MatchFound, (payload: MatchFoundPayload) => {
      matchFoundEvents.push(payload);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    return { socket, matchFoundEvents };
  }

  async function createSignedInClient(elo = 1200, nickname: string | null = null) {
    const account = await createAccount(elo, nickname);
    const cookie = accessCookie(account.accountId);
    const client = await connectClient(cookie);
    return { account, cookie, ...client };
  }

  function emitJoin(
    socket: Socket,
    payload: Record<string, unknown> = {},
  ): Promise<Ack<RankedTicketView>> {
    return socket.timeout(3000).emitWithAck(ClientEvent.JoinRankedQueue, {
      requestId: `qa211_${randomUUID().slice(0, 8)}`,
      ...payload,
    });
  }

  function emitCancel(
    socket: Socket,
    payload: Record<string, unknown> = {},
  ): Promise<Ack<CancelRankedQueueResult>> {
    return socket.timeout(3000).emitWithAck(ClientEvent.CancelRankedQueue, {
      requestId: `qa211_${randomUUID().slice(0, 8)}`,
      ...payload,
    });
  }

  function accepted<T>(ack: Ack<T>, label: string): T {
    if (!ack.ok) throw new Error(`${label} failed with ${ack.error.code}: ${ack.error.message}`);
    return ack.data;
  }

  async function flushEvents(sockets: Socket[]) {
    await Promise.all(
      sockets.map((socket) =>
        socket.connected ? socket.timeout(3000).emitWithAck('Ping', {}) : 0,
      ),
    );
  }

  function makeGate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  async function waitForTicketLockWaiter() {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const [row] = await db.$queryRaw<Array<{ waiting: number }>>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock' AND query LIKE '%ranked_queue_ticket%'`;
      if (row.waiting > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for PostgreSQL row-lock contention on ranked_queue_ticket');
  }

  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.ACCOUNT_ORIGIN = origin;
    process.env.ACCOUNT_TOKEN_SECRET = 'scrum211-ranked-test-secret-at-least-32-bytes';
    process.env.ACCOUNT_COOKIE_INSECURE_LOCAL = 'false';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ClockService)
      .useValue(Object.assign(new ClockService(), clock))
      .overrideProvider(AccountClock)
      .useValue(clock)
      .overrideProvider(RankedScheduler)
      .useValue({})
      .compile();

    app = configureApp(moduleRef.createNestApplication());
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    db = app.get(PrismaService);
    rankedService = app.get(RankedService);
    rankedMatch = app.get(RankedMatch);
  }, 30_000);

  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const socket of openSockets.splice(0)) socket.disconnect();
    now = new Date('2026-12-19T00:00:00.000Z');
    await db.rankedQueueTicket.deleteMany();
    await db.match.deleteMany();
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

  describe('1. Account-only admission and 1 ACTIVE ticket per account (FR-35, BR-31)', () => {
    it('rejects guest-only sessions and invalid/wrong-Origin credentials on both Join and Cancel', async () => {
      const guestRes = await fetch(`${baseUrl}/api/guest-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname: 'GuestPlayer' }),
      });
      expect(guestRes.status).toBe(201);
      const guestCookie = guestRes.headers.get('set-cookie')!.split(';')[0];

      const realAccount = await createAccount(1350, 'RealRanked');
      const guestClient = await connectClient(guestCookie, origin);
      const foreignOriginClient = await connectClient(
        accessCookie(realAccount.accountId),
        'https://attacker.example.test',
      );
      const anonymousClient = await connectClient('', origin);

      for (const client of [guestClient, foreignOriginClient, anonymousClient]) {
        expect(await emitJoin(client.socket, { accountId: realAccount.accountId })).toMatchObject({
          ok: false,
          error: { code: 'ACCESS_DENIED' },
        });
        expect(await emitCancel(client.socket)).toMatchObject({
          ok: false,
          error: { code: 'ACCESS_DENIED' },
        });
      }

      expect(await db.rankedQueueTicket.count()).toBe(0);
      expect(await db.match.count()).toBe(0);
    });

    it('admits strictly 1 ticket across 6 concurrent tabs of the same account and snapshots DB Elo', async () => {
      const account = await createAccount(1485, 'MultiTab');
      const cookie = accessCookie(account.accountId);
      const tabs = await Promise.all(Array.from({ length: 6 }, () => connectClient(cookie)));

      const results = await Promise.all(
        tabs.map((tab, idx) =>
          emitJoin(tab.socket, {
            accountId: randomUUID(),
            elo: 3000 + idx,
            queuedAt: '2020-01-01T00:00:00.000Z',
          }),
        ),
      );

      const successes = results.filter((ack) => ack.ok);
      const rejections = results.filter((ack) => !ack.ok);
      expect(successes).toHaveLength(1);
      expect(rejections).toHaveLength(5);
      for (const rejected of rejections) {
        expect(rejected).toMatchObject({
          ok: false,
          error: { code: 'QUEUE_ALREADY_ACTIVE' },
        });
      }

      const admitted = accepted(successes[0], 'Admitted ticket');
      expect(admitted).toMatchObject({
        accountId: account.accountId,
        elo: 1485,
        status: 'ACTIVE',
        queuedAt: now.toISOString(),
        windowRadius: 200,
      });

      // Later DB Elo edits must not mutate the already-snapshotted queue ticket Elo.
      await db.account.update({ where: { accountId: account.accountId }, data: { elo: 1999 } });
      const stored = await db.rankedQueueTicket.findMany({
        where: { accountId: account.accountId },
      });
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        ticketId: admitted.ticketId,
        elo: 1485,
        status: 'ACTIVE',
        expiresAt: null,
      });
    });
  });

  describe('2. Elo window expansion (±200, +50/10s, max ±400) in PostgreSQL SQL (BR-30, AC-25)', () => {
    it.each([
      { gap: 200, openAtMs: 0, closedBeforeMs: null },
      { gap: 250, openAtMs: 10_000, closedBeforeMs: 9_999 },
      { gap: 300, openAtMs: 20_000, closedBeforeMs: 19_999 },
      { gap: 350, openAtMs: 30_000, closedBeforeMs: 29_999 },
      { gap: 400, openAtMs: 40_000, closedBeforeMs: 39_999 },
    ])(
      'matches Elo gap $gap strictly at $openAtMs ms (not at $closedBeforeMs ms) via real PostgreSQL sweep and MatchFound',
      async ({ gap, openAtMs, closedBeforeMs }) => {
        const playerA = await createSignedInClient(1200, 'Alpha');
        const playerB = await createSignedInClient(1200 + gap, 'Beta');

        const ticketA = accepted(await emitJoin(playerA.socket), 'Join A');
        const ticketB = accepted(await emitJoin(playerB.socket), 'Join B');
        expect(ticketA.windowRadius).toBe(200);
        expect(ticketB.windowRadius).toBe(200);

        if (closedBeforeMs !== null) {
          advanceMs(closedBeforeMs);
          await rankedService.sweep();
          await flushEvents([playerA.socket, playerB.socket]);
          expect(await db.match.count()).toBe(0);
          expect(playerA.matchFoundEvents).toHaveLength(0);
          expect(playerB.matchFoundEvents).toHaveLength(0);
          advanceMs(openAtMs - closedBeforeMs);
        }

        await rankedService.sweep();
        await flushEvents([playerA.socket, playerB.socket]);

        expect(await db.match.count()).toBe(1);
        const match = await db.match.findFirstOrThrow();
        expect(match).toMatchObject({
          mode: 'PVP_RANKED',
          status: 'IN_PROGRESS',
          timeControl: RANKED_TIME_CONTROL,
        });
        expect(new Set([match.redAccountId, match.blackAccountId])).toEqual(
          new Set([playerA.account.accountId, playerB.account.accountId]),
        );

        const tickets = await db.rankedQueueTicket.findMany({
          where: { ticketId: { in: [ticketA.ticketId, ticketB.ticketId] } },
        });
        expect(tickets).toHaveLength(2);
        for (const t of tickets) {
          expect(t).toMatchObject({ status: 'MATCHED', matchId: match.matchId });
        }

        expect(playerA.matchFoundEvents).toHaveLength(1);
        expect(playerB.matchFoundEvents).toHaveLength(1);
        expect(playerA.matchFoundEvents[0]).toMatchObject({
          matchId: match.matchId,
          ticketId: ticketA.ticketId,
          timeControl: RANKED_TIME_CONTROL,
          opponent: { nickname: 'Beta', elo: 1200 + gap },
        });
        expect(playerB.matchFoundEvents[0]).toMatchObject({
          matchId: match.matchId,
          ticketId: ticketB.ticketId,
          timeControl: RANKED_TIME_CONTROL,
          opponent: { nickname: 'Alpha', elo: 1200 },
        });
        expect(
          new Set([playerA.matchFoundEvents[0].mySide, playerB.matchFoundEvents[0].mySide]),
        ).toEqual(new Set(['RED', 'BLACK']));
      },
    );

    it('enforces symmetric acceptance (both windows must cover the gap) and caps strictly at ±400', async () => {
      const veteran = await createSignedInClient(1200, 'Veteran');
      // 799 is 401 Elo below veteran (1200) and 651 below newcomer (1450), so it stays outside both caps.
      const farOpponent = await createSignedInClient(799, 'TooFar');

      const veteranTicket = accepted(await emitJoin(veteran.socket), 'Join veteran');
      const farTicket = accepted(await emitJoin(farOpponent.socket), 'Join far');

      // Advance 40s: both reach the ±400 ceiling, yet gap 401 still cannot pair (nor expire).
      advanceMs(40_000);
      await rankedService.sweep();
      expect(await db.match.count()).toBe(0);

      // Even after 5 minutes (300s), cap stays ±400 -> gap 401 never matches and tickets remain ACTIVE.
      advanceMs(260_000);
      await rankedService.sweep();
      expect(await db.match.count()).toBe(0);
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({
          where: { ticketId: veteranTicket.ticketId },
        }),
      ).toMatchObject({ status: 'ACTIVE', matchId: null });
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({ where: { ticketId: farTicket.ticketId } }),
      ).toMatchObject({ status: 'ACTIVE', matchId: null });

      // Newcomer joins at 1450 (gap = 250 from veteran). Veteran has ±400, but newcomer starts at ±200.
      const newcomer = await createSignedInClient(1450, 'Newcomer');
      const newcomerTicket = accepted(await emitJoin(newcomer.socket), 'Join newcomer');
      await rankedService.sweep();
      expect(await db.match.count()).toBe(0);

      // At newcomer wait = 9.999s, newcomer radius is still ±200 -> still not compatible.
      advanceMs(9_999);
      await rankedService.sweep();
      expect(await db.match.count()).toBe(0);

      // At newcomer wait = 10.000s, newcomer radius widens to ±250 -> symmetric match succeeds!
      advanceMs(1);
      await rankedService.sweep();
      await flushEvents([veteran.socket, newcomer.socket, farOpponent.socket]);

      expect(await db.match.count()).toBe(1);
      const match = await db.match.findFirstOrThrow();
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({
          where: { ticketId: veteranTicket.ticketId },
        }),
      ).toMatchObject({ status: 'MATCHED', matchId: match.matchId });
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({
          where: { ticketId: newcomerTicket.ticketId },
        }),
      ).toMatchObject({ status: 'MATCHED', matchId: match.matchId });
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({ where: { ticketId: farTicket.ticketId } }),
      ).toMatchObject({ status: 'ACTIVE', matchId: null });
      expect(veteran.matchFoundEvents).toHaveLength(1);
      expect(newcomer.matchFoundEvents).toHaveLength(1);
      expect(farOpponent.matchFoundEvents).toHaveLength(0);
    });
  });

  describe('3. Concurrent multi-player pairing and atomic 2-ticket consumption (NFR-21, AC-25)', () => {
    it('pairs 11 concurrent accounts under competing matchmakers into 5 disjoint matches with 1 leftover ACTIVE', async () => {
      const players = await Promise.all(
        Array.from({ length: 11 }, (_, idx) =>
          createSignedInClient(1200 + (idx % 3) * 20, `Ranked_${idx + 1}`),
        ),
      );

      // All 11 accounts join concurrently over real Socket.IO.
      const joinAcks = await Promise.all(players.map((p) => emitJoin(p.socket)));
      const tickets = joinAcks.map((ack, idx) => accepted(ack, `Join player ${idx + 1}`));
      expect(new Set(tickets.map((t) => t.ticketId)).size).toBe(11);

      // Launch 4 competing RankedService workers calling sweep() simultaneously on PostgreSQL.
      const competingWorkers = Array.from(
        { length: 4 },
        () => new RankedService(db, clock, rankedMatch),
      );
      await Promise.all(competingWorkers.map((w) => w.sweep()));
      // Run one clean trailing sweep in case an advisory lock skipped an anchor during contention.
      await rankedService.sweep();
      await flushEvents(players.map((p) => p.socket));

      const matches = await db.match.findMany();
      expect(matches).toHaveLength(5);

      const allTickets = await db.rankedQueueTicket.findMany();
      const matchedTickets = allTickets.filter((t) => t.status === 'MATCHED');
      const activeTickets = allTickets.filter((t) => t.status === 'ACTIVE');
      expect(matchedTickets).toHaveLength(10);
      expect(activeTickets).toHaveLength(1);
      expect(activeTickets[0].matchId).toBeNull();

      // Verify strict disjointness: each match has 2 distinct accounts and 2 linked MATCHED tickets.
      const seenAccounts = new Set<string>();
      for (const match of matches) {
        expect(match.mode).toBe('PVP_RANKED');
        expect(match.status).toBe('IN_PROGRESS');
        expect(match.redAccountId).toBeTruthy();
        expect(match.blackAccountId).toBeTruthy();
        expect(match.redAccountId).not.toBe(match.blackAccountId);
        expect(seenAccounts.has(match.redAccountId!)).toBe(false);
        expect(seenAccounts.has(match.blackAccountId!)).toBe(false);
        seenAccounts.add(match.redAccountId!);
        seenAccounts.add(match.blackAccountId!);

        const linked = matchedTickets.filter((t) => t.matchId === match.matchId);
        expect(linked).toHaveLength(2);
        expect(new Set(linked.map((t) => t.accountId))).toEqual(
          new Set([match.redAccountId, match.blackAccountId]),
        );
      }

      // Every matched player received exactly 1 MatchFound; the leftover ACTIVE player received 0.
      const leftoverAccountId = activeTickets[0].accountId;
      for (const player of players) {
        if (player.account.accountId === leftoverAccountId) {
          expect(player.matchFoundEvents).toHaveLength(0);
        } else {
          expect(player.matchFoundEvents).toHaveLength(1);
        }
      }
    });

    it('guarantees atomic mutual exclusion between Socket CancelRankedQueue and concurrent matchAnchor', async () => {
      // Scenario A: Cancel wins the row lock -> no match created, 0 MatchFound emitted.
      const p1 = await createSignedInClient(1200, 'CancelWinsA');
      const p2 = await createSignedInClient(1220, 'CancelWinsB');
      const t1 = accepted(await emitJoin(p1.socket), 'Join p1');
      const t2 = accepted(await emitJoin(p2.socket), 'Join p2');

      const lockHeld = makeGate();
      const releaseCancel = makeGate();
      const cancelTx = db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT ticket_id FROM ranked_queue_ticket WHERE ticket_id = ${t1.ticketId}::uuid FOR UPDATE`;
        lockHeld.release();
        await releaseCancel.promise;
        await tx.rankedQueueTicket.update({
          where: { ticketId: t1.ticketId },
          data: { status: 'CANCELLED' },
        });
      });
      await lockHeld.promise;

      const matchAttempt = rankedService.matchAnchor(t2.ticketId);
      await waitForTicketLockWaiter();
      releaseCancel.release();
      await cancelTx;

      expect(await matchAttempt).toBeNull();
      expect(await db.match.count()).toBe(0);
      await flushEvents([p1.socket, p2.socket]);
      expect(p1.matchFoundEvents).toHaveLength(0);
      expect(p2.matchFoundEvents).toHaveLength(0);
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({ where: { ticketId: t1.ticketId } }),
      ).toMatchObject({ status: 'CANCELLED', matchId: null });
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({ where: { ticketId: t2.ticketId } }),
      ).toMatchObject({ status: 'ACTIVE', matchId: null });

      // Scenario B: Matching wins the row lock -> Socket CancelRankedQueue returns NOT_FOUND and MatchFound is delivered.
      const p3 = await createSignedInClient(1210, 'MatchWinsC');
      const t3 = accepted(await emitJoin(p3.socket), 'Join p3');

      const enteredCreate = makeGate();
      const releaseCreate = makeGate();
      const origCreate = rankedMatch.createMatch.bind(rankedMatch);
      vi.spyOn(rankedMatch, 'createMatch').mockImplementationOnce(async (tx, pair) => {
        enteredCreate.release();
        await releaseCreate.promise;
        return origCreate(tx, pair);
      });

      const sweepPromise = rankedService.sweep();
      await enteredCreate.promise;
      const cancelDuringMatch = emitCancel(p2.socket, { ticketId: t2.ticketId });
      await waitForTicketLockWaiter();
      releaseCreate.release();

      await sweepPromise;
      const cancelAck = await cancelDuringMatch;
      await flushEvents([p2.socket, p3.socket]);

      expect(cancelAck).toMatchObject({
        ok: false,
        error: { code: 'NOT_FOUND', message: 'No active ranked queue ticket' },
      });
      expect(await db.match.count()).toBe(1);
      expect(p2.matchFoundEvents).toHaveLength(1);
      expect(p3.matchFoundEvents).toHaveLength(1);
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({ where: { ticketId: t2.ticketId } }),
      ).toMatchObject({ status: 'MATCHED', matchId: p2.matchFoundEvents[0].matchId });
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({ where: { ticketId: t3.ticketId } }),
      ).toMatchObject({ status: 'MATCHED', matchId: p3.matchFoundEvents[0].matchId });
    });
  });

  describe('4. Cancellation (A2) and queue timeout never create a match (UC-18 A2, BR-31)', () => {
    it('supports cancelling with and without ticketId via Socket.IO without creating matches, and lets the player rejoin', async () => {
      const a = await createSignedInClient(1200, 'CancellerA');
      const b = await createSignedInClient(1210, 'WaitingB');

      const ticketA1 = accepted(await emitJoin(a.socket), 'Join A1');
      const ticketB = accepted(await emitJoin(b.socket), 'Join B');

      // Cancel without ticketId (lobby recovery path after QUEUE_ALREADY_ACTIVE).
      const cancelledNoId = accepted(await emitCancel(a.socket), 'Cancel without ticketId');
      expect(cancelledNoId).toEqual({ ticketId: ticketA1.ticketId, status: 'CANCELLED' });

      // Repeated cancel returns NOT_FOUND.
      expect(await emitCancel(a.socket, { ticketId: ticketA1.ticketId })).toMatchObject({
        ok: false,
        error: { code: 'NOT_FOUND' },
      });

      // Sweep creates NO match because A cancelled; B stays ACTIVE.
      await rankedService.sweep();
      await flushEvents([a.socket, b.socket]);
      expect(await db.match.count()).toBe(0);
      expect(a.matchFoundEvents).toHaveLength(0);
      expect(b.matchFoundEvents).toHaveLength(0);

      // A can cleanly rejoin and cancel again with explicit ticketId.
      const ticketA2 = accepted(await emitJoin(a.socket), 'Rejoin A2');
      expect(ticketA2.ticketId).not.toBe(ticketA1.ticketId);
      const cancelledWithId = accepted(
        await emitCancel(a.socket, { ticketId: ticketA2.ticketId }),
        'Cancel with explicit ticketId',
      );
      expect(cancelledWithId).toEqual({ ticketId: ticketA2.ticketId, status: 'CANCELLED' });

      await rankedService.sweep();
      expect(await db.match.count()).toBe(0);
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({ where: { ticketId: ticketB.ticketId } }),
      ).toMatchObject({ status: 'ACTIVE', matchId: null });
    });

    it('marks overdue tickets TIMED_OUT at exact deadline, never creates a match, and allows fresh rejoin', async () => {
      const a = await createSignedInClient(1200, 'TimeoutA');
      const b = await createSignedInClient(1205, 'TimeoutB');

      const ticketA = accepted(await emitJoin(a.socket), 'Join A');
      const ticketB = accepted(await emitJoin(b.socket), 'Join B');

      const deadline = new Date(now.getTime() + 60_000);
      await db.rankedQueueTicket.updateMany({
        where: { ticketId: { in: [ticketA.ticketId, ticketB.ticketId] } },
        data: { expiresAt: deadline },
      });

      // Advance to the exact deadline -> both tickets are overdue (<= now).
      advanceMs(60_000);

      // Calling Cancel on an overdue ticket transitions it to TIMED_OUT and returns NOT_FOUND.
      expect(await emitCancel(a.socket, { ticketId: ticketA.ticketId })).toMatchObject({
        ok: false,
        error: { code: 'NOT_FOUND' },
      });
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({ where: { ticketId: ticketA.ticketId } }),
      ).toMatchObject({ status: 'TIMED_OUT', matchId: null });

      // Sweep expires B too and creates ZERO matches even if another healthy player C joins.
      const c = await createSignedInClient(1205, 'FreshC');
      const ticketC = accepted(await emitJoin(c.socket), 'Join C');
      await rankedService.sweep();
      await flushEvents([a.socket, b.socket, c.socket]);

      expect(await db.match.count()).toBe(0);
      expect(a.matchFoundEvents).toHaveLength(0);
      expect(b.matchFoundEvents).toHaveLength(0);
      expect(c.matchFoundEvents).toHaveLength(0);
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({ where: { ticketId: ticketB.ticketId } }),
      ).toMatchObject({ status: 'TIMED_OUT', matchId: null });
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({ where: { ticketId: ticketC.ticketId } }),
      ).toMatchObject({ status: 'ACTIVE', matchId: null });

      // A can now rejoin and immediately match with C.
      const ticketA2 = accepted(await emitJoin(a.socket), 'Rejoin A after timeout');
      await rankedService.sweep();
      await flushEvents([a.socket, c.socket]);

      expect(await db.match.count()).toBe(1);
      expect(a.matchFoundEvents).toHaveLength(1);
      expect(c.matchFoundEvents).toHaveLength(1);
      expect(
        await db.rankedQueueTicket.findUniqueOrThrow({ where: { ticketId: ticketA2.ticketId } }),
      ).toMatchObject({ status: 'MATCHED', matchId: a.matchFoundEvents[0].matchId });
    });
  });
});
