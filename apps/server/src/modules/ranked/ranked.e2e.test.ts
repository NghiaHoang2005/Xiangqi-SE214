import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../app.module';
import { configureApp } from '../../bootstrap';
import { logOutput } from '../../common/structured-logger';
import { PrismaService } from '../../database/prisma.service';
import { hasTestDb, resetTestDatabase, TEST_DATABASE_URL } from '../../test/test-db';
import { ACCESS_COOKIE, AccountClock, AccountTokens } from '../auth/account-tokens';
import { RankedService, type RankedMatchConsumer } from './ranked.service';
import { createInitialPosition, toFen } from '@xiangqi/rules';
import { ClockService } from '../clock/clock.service';
import { RankedMatch } from './ranked.match';
import { RankedScheduler } from './ranked.scheduler';

describe.skipIf(!hasTestDb)('ranked HTTP/Socket and PostgreSQL concurrency', () => {
  let app: INestApplication;
  let db: PrismaService;
  let base: string;
  let time: Date;
  const origin = 'https://ranked.example.test';
  const clock = { now: () => new Date(time) };
  const original = { ...process.env };
  const sockets: Socket[] = [];
  const noConsumer = () => new RankedService(db, clock);
  const consumer: RankedMatchConsumer = {
    async createMatch(tx, [a, b]) {
      // Controlled fixture only: SCRUM-208 does not create production matches.
      const match = await tx.match.create({
        data: {
          mode: 'PVP_RANKED',
          redAccountId: a.accountId,
          blackAccountId: b.accountId,
          timeControl: {},
          snapshot: {},
          clocks: {},
        },
      });
      return match.matchId;
    },
  };
  const worker = (c = consumer) => new RankedService(db, clock, c);
  const account = (elo = 1200) =>
    db.account.create({
      data: {
        emailNormalized: `${randomUUID()}@example.test`,
        passwordHash: 'test-only',
        elo,
      },
    });
  const state = (ticketId: string) =>
    db.rankedQueueTicket.findUniqueOrThrow({ where: { ticketId } });
  async function pair() {
    const a = await account();
    const b = await account();
    return [await noConsumer().join(a.accountId), await noConsumer().join(b.accountId)] as const;
  }
  const gate = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  };
  async function waitForTicketLock() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const [row] = await db.$queryRaw<Array<{ waiting: number }>>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock' AND query LIKE '%ranked_queue_ticket%'`;
      if (row.waiting > 0) return;
    }
    throw new Error('Expected a PostgreSQL row-lock waiter');
  }
  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.ACCOUNT_ORIGIN = origin;
    process.env.ACCOUNT_TOKEN_SECRET = 'ranked-test-only-secret-at-least-32-bytes';
    process.env.ACCOUNT_COOKIE_INSECURE_LOCAL = 'false';
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ClockService)
      .useValue(Object.assign(new ClockService(), clock))
      .overrideProvider(AccountClock)
      .useValue(clock)
      .overrideProvider(RankedScheduler)
      .useValue({})
      .compile();
    app = configureApp(module.createNestApplication());
    app.useLogger(false);
    time = new Date('2026-12-18T00:00:00Z');
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    db = app.get(PrismaService);
  }, 30_000);
  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const socket of sockets.splice(0)) socket.disconnect();
    time = new Date('2026-12-18T00:00:00Z');
    await db.rankedQueueTicket.deleteMany();
    await db.match.deleteMany();
    await db.account.deleteMany();
  });
  afterAll(async () => {
    for (const socket of sockets) socket.disconnect();
    await app?.close();
    for (const key of [
      'DATABASE_URL',
      'ACCOUNT_ORIGIN',
      'ACCOUNT_TOKEN_SECRET',
      'ACCOUNT_COOKIE_INSECURE_LOCAL',
    ]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
  async function connect(cookie = '', clientOrigin = origin, transport = 'websocket') {
    const socket = io(base, {
      auth: { accountId: randomUUID(), elo: 9999, accessToken: 'untrusted' },
      transports: [transport],
      forceNew: true,
      reconnection: false,
      extraHeaders: { cookie, origin: clientOrigin },
    });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    return socket;
  }
  const emit = (s: Socket, event = 'JoinRankedQueue', data: object = {}) =>
    s.timeout(3000).emitWithAck(event, { requestId: 'ranked_test', ...data });
  const cookie = (accountId: string) =>
    `${ACCESS_COOKIE}=${app.get(AccountTokens).sign(accountId)}`;

  it('rejects guests, invalid/expired tokens, forged handshake identity and wrong Origin', async () => {
    const a = await account();
    const valid = cookie(a.accountId);
    time = new Date(time.getTime() + 900000);
    for (const raw of ['', `${ACCESS_COOKIE}=invalid`, valid]) {
      const result = await emit(await connect(raw), 'JoinRankedQueue', {
        accountId: a.accountId,
        elo: 9999,
      });
      expect(result).toMatchObject({
        ok: false,
        requestId: 'ranked_test',
        error: { code: 'ACCESS_DENIED', requestId: 'ranked_test' },
      });
    }
    expect(await emit(await connect(cookie(a.accountId), 'https://foreign.test'))).toMatchObject({
      ok: false,
      error: { code: 'ACCESS_DENIED' },
    });
    expect(await db.rankedQueueTicket.count()).toBe(0);
  });
  it.each(['websocket', 'polling'])(
    'uses HTTP login cookies on the actual %s socket path',
    async (transport) => {
      const guestSocket = await connect('', origin, transport);
      const password = 'Valid-password-123';
      const email = `${randomUUID()}@example.test`;
      const post = (path: string, body: object) =>
        fetch(`${base}/api/auth/${path}`, {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      expect((await post('register', { email, password })).status).toBe(201);
      const login = await post('login', { email, password, remember: true });
      expect(login.status).toBe(200);
      const me = await login.json();
      // Login does not rewrite the cookies captured by an already connected guest socket.
      expect(await emit(guestSocket)).toMatchObject({
        ok: false,
        error: { code: 'ACCESS_DENIED' },
      });
      const headers = login.headers.getSetCookie();
      const access = headers.find(
        (h) => h.startsWith(`${ACCESS_COOKIE}=`) && h.includes('Max-Age=900'),
      )!;
      expect(access).toContain('; Path=/;');
      expect(headers.find((h) => h.startsWith('xq_account_refresh='))).toContain(
        '; Path=/api/auth',
      );
      expect(
        headers.find((h) => h.startsWith(`${ACCESS_COOKIE}=`) && h.includes('1970')),
      ).toContain('; Path=/api/auth');
      // Respect cookie Path: only the root access cookie is eligible for /socket.io.
      const socket = await connect(access.split(';')[0], origin, transport);
      const joined = await emit(socket, 'JoinRankedQueue', {
        accountId: randomUUID(),
        elo: 9999,
        queuedAt: '2000-01-01',
      });
      expect(joined).toMatchObject({
        ok: true,
        data: {
          accountId: me.accountId,
          elo: 1200,
          queuedAt: time.toISOString(),
          windowRadius: 200,
        },
      });
      time = new Date(time.getTime() + 900000);
      expect(await emit(socket, 'CancelRankedQueue')).toMatchObject({
        ok: false,
        error: { code: 'ACCESS_DENIED' },
      });
    },
  );
  it('admits one concurrent join across tabs; reconnect and restart preserve the ticket', async () => {
    const a = await account(1432);
    const raw = cookie(a.accountId);
    const tabs = await Promise.all([connect(raw), connect(raw)]);
    const joined = await Promise.all(tabs.map((s) => emit(s)));
    expect(joined.filter((r) => r.ok)).toHaveLength(1);
    expect(joined.find((r) => !r.ok)).toMatchObject({ error: { code: 'QUEUE_ALREADY_ACTIVE' } });
    const ticket = joined.find((r) => r.ok).data;
    expect(ticket.elo).toBe(1432);
    expect(
      await db.rankedQueueTicket.count({ where: { accountId: a.accountId, status: 'ACTIVE' } }),
    ).toBe(1);
    tabs[0].disconnect();
    expect(await emit(await connect(raw))).toMatchObject({
      error: { code: 'QUEUE_ALREADY_ACTIVE' },
    });
    await noConsumer().sweep();
    expect(await state(ticket.ticketId)).toMatchObject({ status: 'ACTIVE', expiresAt: null });
    expect(await emit(tabs[1], 'CancelRankedQueue')).toMatchObject({
      ok: true,
      data: { ticketId: ticket.ticketId, status: 'CANCELLED' },
    });
  });
  it('restricts cancellation to the account, validates IDs and defines repeat cancellation', async () => {
    const [a, b] = await pair();
    const socket = await connect(cookie(b.accountId));
    expect(await emit(socket, 'CancelRankedQueue', { ticketId: a.ticketId })).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    expect(await emit(socket, 'CancelRankedQueue', { ticketId: 17 })).toMatchObject({
      error: { code: 'VALIDATION_FAILED' },
    });
    expect(await emit(socket, 'CancelRankedQueue', { ticketId: 'invalid' })).toMatchObject({
      error: { code: 'VALIDATION_FAILED' },
    });
    expect(await state(a.ticketId)).toMatchObject({ status: 'ACTIVE' });
    expect(await emit(socket, 'CancelRankedQueue', { ticketId: b.ticketId })).toMatchObject({
      ok: true,
    });
    expect(await emit(socket, 'CancelRankedQueue', { ticketId: b.ticketId })).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    expect(await emit(socket, 'JoinRankedQueue')).toMatchObject({ ok: true });
  });
  it('publishes committed matches to authenticated tabs and resumes play by account', async () => {
    const a = await account(),
      b = await account(1300);
    await db.account.update({ where: { accountId: b.accountId }, data: { nickname: 'Black' } });
    const session = await fetch(`${base}/api/guest-session`, { method: 'POST' });
    const guestCookie = session.headers.get('set-cookie')!.split(';')[0];
    const red = await connect(guestCookie + '; ' + cookie(a.accountId)),
      tab = await connect(cookie(a.accountId)),
      black = await connect(cookie(b.accountId));
    const outsider = await connect(cookie((await account()).accountId)),
      guest = await connect(guestCookie);
    const leak = vi.fn();
    outsider.on('MatchFound', leak);
    guest.on('MatchFound', leak);
    const events = [red, tab, black].map(
      (socket) => new Promise((resolve) => socket.once('MatchFound', resolve)),
    );
    const first = (await emit(red)).data;
    time = new Date(+time + 1);
    const second = (await emit(black)).data;
    const production = app.get(RankedMatch);
    vi.spyOn(production, 'firstIsRed').mockReturnValue(true);
    const publish = production.afterCommit.bind(production);
    let committed = 0;
    vi.spyOn(production, 'afterCommit').mockImplementation(async (id) => {
      committed = await db.rankedQueueTicket.count({ where: { matchId: id, status: 'MATCHED' } });
      await publish(id);
    });
    const scheduler = new RankedScheduler(app.get(RankedService));
    scheduler.onModuleInit();
    await scheduler.onModuleDestroy();
    expect(committed).toBe(2);
    expect(production.afterCommit).toHaveBeenCalledTimes(1);
    const match = await db.match.findFirstOrThrow();
    const { matchId } = match;
    const timeControl = { initialMinutes: 10, incrementSeconds: 5 };
    expect(match).toMatchObject({
      mode: 'PVP_RANKED',
      status: 'IN_PROGRESS',
      redAccountId: a.accountId,
      blackAccountId: b.accountId,
      roomId: null,
      redGuestId: null,
      blackGuestId: null,
      turn: 'RED',
      version: 0,
      timeControl,
      clocks: { redMs: 600000, blackMs: 600000, turnStartedAt: time.toISOString() },
    });
    expect(match.snapshot).toEqual(createInitialPosition());
    for (const ticket of [first, second])
      expect(await state(ticket.ticketId)).toMatchObject({ status: 'MATCHED', matchId });
    const forRed = {
      matchId,
      timeControl,
      ticketId: first.ticketId,
      mySide: 'RED',
      opponent: { nickname: 'Black', elo: 1300 },
    };
    expect(await Promise.all(events)).toEqual([
      forRed,
      forRed,
      {
        matchId,
        timeControl,
        ticketId: second.ticketId,
        mySide: 'BLACK',
        opponent: { nickname: null, elo: 1200 },
      },
    ]);
    const spoof = {
      matchId,
      accountId: a.accountId,
      guestId: a.accountId,
      side: 'RED',
      mySide: 'RED',
    };
    for (const socket of [outsider, guest])
      expect(await emit(socket, 'JoinMatch', spoof)).toMatchObject({
        ok: false,
        error: { code: 'ACCESS_DENIED' },
      });
    expect(leak).not.toHaveBeenCalled();
    const [redAck, blackAck, tabAck] = await Promise.all([
      emit(red, 'JoinMatch', { matchId, accountId: b.accountId, mySide: 'BLACK' }),
      emit(black, 'JoinMatch', spoof),
      emit(tab, 'JoinMatch', { matchId }),
    ]);
    for (const ack of [redAck, blackAck, tabAck])
      expect(ack).toMatchObject({
        ok: true,
        data: {
          matchId,
          turn: 'RED',
          version: 0,
          stateHash: expect.any(String),
          fen: toFen(createInitialPosition()),
          players: { BLACK: { nickname: 'Black' } },
        },
      });
    expect(redAck.data.mySide).toBe(forRed.mySide);
    expect(tabAck.data).toEqual(redAck.data);
    expect(blackAck.data).toEqual({ ...redAck.data, mySide: 'BLACK' });
    const move = {
      ...spoof,
      moveId: randomUUID(),
      version: 0,
      from: { file: 0, rank: 3 },
      to: { file: 0, rank: 4 },
    };
    for (const socket of [outsider, guest, black])
      expect(await emit(socket, 'SubmitMove', move)).toMatchObject({ ok: false });
    time = new Date(+time + 2000);
    const accepted = new Promise((resolve) => black.once('MoveAccepted', resolve));
    expect(await emit(red, 'SubmitMove', move)).toMatchObject({
      ok: true,
      data: { clocks: { redMs: 603000, blackMs: 600000 } },
    });
    const broadcast = await accepted;
    expect(broadcast).toMatchObject({ matchId, ply: 1 });
    expect(broadcast).not.toHaveProperty('mySide');
    expect(await db.move.findFirstOrThrow()).toMatchObject({
      guestId: null,
      accountId: a.accountId,
    });
    expect(await emit(black, 'SubmitMove', move)).toMatchObject({ ok: false });
    red.disconnect();
    expect(
      await emit(await connect(cookie(a.accountId)), 'JoinMatch', { matchId, afterPly: 0 }),
    ).toMatchObject({ ok: true, data: { mySide: 'RED', turn: 'BLACK', history: [{ ply: 1 }] } });
    expect(await emit(black, 'JoinMatch', { matchId, afterPly: 1 })).toMatchObject({
      ok: true,
      data: { mySide: 'BLACK', history: [] },
    });
    expect(await emit(black, 'Resign', { matchId, version: 1 })).toMatchObject({ ok: true });
    for (const [socket, mySide] of [
      [tab, 'RED'],
      [black, 'BLACK'],
    ] as const)
      expect(await emit(socket, 'JoinMatch', { matchId })).toMatchObject({
        ok: true,
        data: { status: 'FINISHED', mySide },
      });
    expect((await db.match.findUniqueOrThrow({ where: { matchId } })).snapshot).not.toHaveProperty(
      'mySide',
    );
  });
  it('does not retry a committed pair on delivery failure', async () => {
    await pair();
    const publish = vi
      .spyOn(app.get(RankedMatch), 'afterCommit')
      .mockRejectedValue(new Error('offline'));
    const service = app.get(RankedService);
    await expect(service.sweep()).rejects.toThrow('offline');
    await service.sweep();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await db.match.count()).toBe(1);
  });
  it('skips cancelled and overdue tickets in production', async () => {
    const [a, b] = await pair();
    await noConsumer().cancel(a.accountId);
    await db.rankedQueueTicket.update({
      where: { ticketId: b.ticketId },
      data: { expiresAt: time },
    });
    await noConsumer().join((await account()).accountId);
    await app.get(RankedService).sweep();
    expect(await db.match.count()).toBe(0);
    expect((await state(b.ticketId)).status).toBe('TIMED_OUT');
  });
  it('does not consume either player without a production consumer', async () => {
    const [a, b] = await pair();
    await noConsumer().sweep();
    expect(await noConsumer().matchAnchor(a.ticketId)).toBeNull();
    expect(await db.match.count()).toBe(0);
    expect((await state(b.ticketId)).status).toBe('ACTIVE');
  });
  it('uses both windows and chooses the oldest eligible opponent before Elo proximity', async () => {
    const a = await account(1200);
    const older = await account(1450);
    const close = await account(1201);
    const first = await noConsumer().join(a.accountId);
    time = new Date(time.getTime() + 1000);
    const second = await noConsumer().join(older.accountId);
    time = new Date(time.getTime() + 1000);
    const third = await noConsumer().join(close.accountId);
    expect(await worker().matchAnchor(second.ticketId)).toBeNull();
    time = new Date(time.getTime() + 9000);
    const matchId = await worker().matchAnchor(first.ticketId);
    expect(matchId).toBeTruthy();
    expect(await state(second.ticketId)).toMatchObject({ status: 'MATCHED', matchId });
    expect(await state(third.ticketId)).toMatchObject({ status: 'ACTIVE' });
  });
  it('breaks equal queue-time ties by ticket ID', async () => {
    const [a] = await pair();
    const c = await account();
    await noConsumer().join(c.accountId);
    const opponents = await db.rankedQueueTicket.findMany({
      where: { accountId: { not: a.accountId } },
      orderBy: { ticketId: 'asc' },
    });
    await worker().matchAnchor(a.ticketId);
    expect((await state(opponents[0].ticketId)).status).toBe('MATCHED');
    expect((await state(opponents[1].ticketId)).status).toBe('ACTIVE');
  });
  it('competing matchmakers consume each ticket only once in PostgreSQL', async () => {
    const [a, b] = await pair();
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        worker(app.get(RankedMatch)).matchAnchor(i % 2 ? a.ticketId : b.ticketId),
      ),
    );
    expect(await db.match.count()).toBe(1);
    expect((await state(a.ticketId)).matchId).toBe((await state(b.ticketId)).matchId);
    await expect(noConsumer().cancel(a.accountId, a.ticketId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
  it('rolls back match and both tickets when the consumer fails after creating a match', async () => {
    const [a, b] = await pair();
    const afterCommit = vi.fn();
    const failing = worker({
      afterCommit,
      async createMatch(tx, tickets) {
        await app.get(RankedMatch).createMatch(tx, tickets);
        throw new Error('controlled failure');
      },
    });
    await expect(failing.sweep()).rejects.toThrow('controlled failure');
    expect(afterCommit).not.toHaveBeenCalled();
    expect(await db.match.count()).toBe(0);
    for (const t of [a, b])
      expect(await state(t.ticketId)).toMatchObject({ status: 'ACTIVE', matchId: null });
  });
  it('rejects a consumer returning no real ranked match', async () => {
    const [a] = await pair();
    await expect(
      worker({ createMatch: async () => randomUUID() }).matchAnchor(a.ticketId),
    ).rejects.toThrow('persist a match');
    expect((await state(a.ticketId)).status).toBe('ACTIVE');
  });
  it.each(['CANCELLED', 'TIMED_OUT'] as const)(
    '%s wins a row-lock race and prevents creation',
    async (status) => {
      const [a, b] = await pair();
      const locked = gate();
      const finish = gate();
      const winner = db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT ticket_id FROM ranked_queue_ticket WHERE ticket_id = ${a.ticketId}::uuid FOR UPDATE`;
        locked.release();
        await finish.promise;
        await tx.rankedQueueTicket.update({ where: { ticketId: a.ticketId }, data: { status } });
      });
      await locked.promise;
      const matching = worker().matchAnchor(b.ticketId);
      await waitForTicketLock();
      finish.release();
      await winner;
      expect(await matching).toBeNull();
      expect(await db.match.count()).toBe(0);
      expect((await state(b.ticketId)).status).toBe('ACTIVE');
    },
  );
  it('matching wins against a cancellation waiting for its row lock', async () => {
    const [a, b] = await pair();
    await db.rankedQueueTicket.updateMany({ data: { expiresAt: new Date(time.getTime() + 1000) } });
    const entered = gate();
    const finish = gate();
    const matching = worker({
      async createMatch(tx, tickets) {
        entered.release();
        await finish.promise;
        return consumer.createMatch(tx, tickets);
      },
    }).matchAnchor(a.ticketId);
    await entered.promise;
    const cancellation = noConsumer()
      .cancel(a.accountId, a.ticketId)
      .catch((error) => error);
    await waitForTicketLock();
    finish.release();
    expect(await matching).toBeTruthy();
    expect(await cancellation).toMatchObject({ code: 'NOT_FOUND' });
    expect((await state(b.ticketId)).status).toBe('MATCHED');
  });
  it('concurrent expiry skips locked tickets; crossing the deadline rolls back creation', async () => {
    const [a, b] = await pair();
    await db.rankedQueueTicket.updateMany({ data: { expiresAt: new Date(time.getTime() + 1000) } });
    const entered = gate();
    const finish = gate();
    const matching = worker({
      async createMatch(tx, tickets) {
        const id = await consumer.createMatch(tx, tickets);
        entered.release();
        await finish.promise;
        return id;
      },
    }).matchAnchor(a.ticketId);
    await entered.promise;
    time = new Date(time.getTime() + 1000);
    await noConsumer().expire();
    for (const t of [a, b]) expect((await state(t.ticketId)).status).toBe('ACTIVE');
    const rejected = expect(matching).rejects.toThrow('expired during handoff');
    finish.release();
    await rejected;
    expect(await db.match.count()).toBe(0);
    await noConsumer().expire();
    for (const t of [a, b]) expect((await state(t.ticketId)).status).toBe('TIMED_OUT');
  });
  it('handles persisted deadlines after restart, cancel at deadline, and rejoin', async () => {
    const [a, b] = await pair();
    await db.rankedQueueTicket.updateMany({ data: { expiresAt: new Date(time.getTime() + 1000) } });
    time = new Date(time.getTime() + 1000);
    await expect(noConsumer().cancel(a.accountId, a.ticketId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await worker().sweep();
    expect((await state(a.ticketId)).status).toBe('TIMED_OUT');
    expect((await state(b.ticketId)).status).toBe('TIMED_OUT');
    expect(await db.match.count()).toBe(0);
    expect(await noConsumer().join(a.accountId)).toMatchObject({ status: 'ACTIVE' });
  });
  it('rotates a bounded anchor batch past incompatible older tickets', async () => {
    const accounts = Array.from({ length: 34 }, (_, i) => ({
      accountId: randomUUID(),
      emailNormalized: `${randomUUID()}@example.test`,
      passwordHash: 'test-only',
      elo: i < 32 ? 10000 + i * 1000 : 1200,
    }));
    await db.account.createMany({ data: accounts });
    const tickets = accounts.map((a, i) => ({
      ticketId: randomUUID(),
      accountId: a.accountId,
      elo: a.elo,
      queuedAt: new Date(time.getTime() + i - 1000),
    }));
    await db.rankedQueueTicket.createMany({ data: tickets });
    const service = worker();
    await service.sweep();
    expect(await db.match.count()).toBe(0);
    await service.sweep();
    expect(await db.match.count()).toBe(1);
    for (const t of tickets.slice(32)) expect((await state(t.ticketId)).status).toBe('MATCHED');
  });
  it('bounds expiry work and does not log sensitive request data', async () => {
    const a = await account();
    const raw = cookie(a.accountId);
    const lines: string[] = [];
    const spy = vi.spyOn(logOutput, 'write').mockImplementation((line) => {
      lines.push(line);
    });
    try {
      const s = await connect(raw);
      await emit(s, 'JoinRankedQueue', {
        email: 'private@example.test',
        ip: '192.0.2.42',
        token: raw,
      });
      await emit(s);
      const output = lines.join('');
      for (const secret of [raw, a.emailNormalized, 'private@example.test', '192.0.2.42'])
        expect(output).not.toContain(secret);
    } finally {
      spy.mockRestore();
    }
    // One account may own any number of historical tickets, but only one ACTIVE ticket.
    await db.rankedQueueTicket.updateMany({ data: { status: 'CANCELLED' } });
    const accounts = Array.from({ length: 129 }, () => ({
      accountId: randomUUID(),
      emailNormalized: `${randomUUID()}@example.test`,
      passwordHash: 'test-only',
    }));
    await db.account.createMany({ data: accounts });
    await db.rankedQueueTicket.createMany({
      data: accounts.map((a) => ({
        ticketId: randomUUID(),
        accountId: a.accountId,
        elo: 1200,
        queuedAt: time,
        expiresAt: time,
      })),
    });
    await noConsumer().expire();
    expect(await db.rankedQueueTicket.count({ where: { status: 'TIMED_OUT' } })).toBe(128);
    await noConsumer().expire();
    expect(await db.rankedQueueTicket.count({ where: { status: 'TIMED_OUT' } })).toBe(129);
  });
});
