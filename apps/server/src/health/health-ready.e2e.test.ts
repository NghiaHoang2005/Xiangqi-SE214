import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  ClientEvent,
  GUEST_SESSION_COOKIE,
  type Ack,
  type MatchSnapshot,
  type RoomView,
} from '@xiangqi/shared';
import { createHash, randomUUID } from 'node:crypto';
import net, { type AddressInfo, type Socket as NetSocket } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../app.module';
import { configureApp } from '../bootstrap';
import { logOutput } from '../common/structured-logger';
import { PrismaService } from '../database/prisma.service';
import { TEST_DATABASE_URL, hasTestDb, resetTestDatabase } from '../test/test-db';
import { READINESS_TIMEOUT_MS } from './readiness.service';

type ProxyMode = 'UP' | 'DOWN' | 'HANG';

/**
 * Controllable localhost TCP proxy in front of real PostgreSQL so automated E2E tests can
 * exercise genuine Prisma/PostgreSQL UP -> DOWN -> UP and TCP-blackhole timeout transitions
 * without mocking PrismaService or ReadinessService.
 */
class PostgresTcpProxy {
  private readonly server: net.Server;
  private readonly active = new Set<{ client: NetSocket; upstream?: NetSocket }>();
  private mode: ProxyMode = 'UP';
  private port = 0;

  constructor(
    private readonly targetHost: string,
    private readonly targetPort: number,
  ) {
    this.server = net.createServer((client) => this.handleConnection(client));
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    this.port = (this.server.address() as AddressInfo).port;
    return this.port;
  }

  private handleConnection(client: NetSocket): void {
    if (this.mode === 'DOWN') {
      client.resetAndDestroy();
      return;
    }
    if (this.mode === 'HANG') {
      const entry = { client };
      this.active.add(entry);
      client.on('close', () => this.active.delete(entry));
      client.on('error', () => this.active.delete(entry));
      return;
    }
    const upstream = net.createConnection({ host: this.targetHost, port: this.targetPort });
    const entry = { client, upstream };
    this.active.add(entry);
    const cleanup = () => {
      this.active.delete(entry);
      if (!client.destroyed) client.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    client.pipe(upstream);
    upstream.pipe(client);
    client.on('error', cleanup);
    upstream.on('error', cleanup);
    client.on('close', cleanup);
    upstream.on('close', cleanup);
  }

  setUp(): void {
    const wasHealthy = this.mode === 'UP';
    this.mode = 'UP';
    if (!wasHealthy) this.dropAll();
  }

  setDown(): void {
    this.mode = 'DOWN';
    this.dropAll();
  }

  setHang(): void {
    this.mode = 'HANG';
    for (const { client, upstream } of this.active) {
      client.unpipe();
      client.pause();
      upstream?.unpipe();
      upstream?.pause();
    }
  }

  private dropAll(): void {
    for (const { client, upstream } of Array.from(this.active)) {
      if (!client.destroyed) client.resetAndDestroy();
      if (upstream && !upstream.destroyed) upstream.destroy();
    }
    this.active.clear();
  }

  async close(): Promise<void> {
    this.mode = 'DOWN';
    this.dropAll();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

interface ParsedLogRecord {
  timestamp: string;
  level: string;
  context: string;
  message: string;
  requestId?: string;
  matchId?: string;
  reasonCode?: string;
  diagnostic?: string;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const SECRET_TOKEN = 'SCRUM125_SECRET_TOKEN_MARKER_42';
const SECRET_EMAIL = 'scrum125.operator@example.com';

describe.skipIf(!hasTestDb)('SCRUM-125 health/ready probes and anonymous error logs (E2E)', () => {
  let app: INestApplication;
  let proxy: PostgresTcpProxy;
  let baseUrl: string;
  let proxiedDatabaseUrl: string;
  let capturedLines: string[] = [];
  const openSockets = new Set<Socket>();

  function parsedLogs(): ParsedLogRecord[] {
    return capturedLines.map((line) => JSON.parse(line) as ParsedLogRecord);
  }

  function httpErrorLogs(): ParsedLogRecord[] {
    return parsedLogs().filter((entry) => entry.context === 'HTTP' && entry.level === 'error');
  }

  function assertNoSecretsInLogs(extraSecrets: string[] = []): void {
    const raw = capturedLines.join('');
    const forbidden = [
      SECRET_TOKEN,
      SECRET_EMAIL,
      proxiedDatabaseUrl,
      TEST_DATABASE_URL!,
      'postgresql://',
      'postgres://',
      'Authorization',
      'Bearer ',
      `${GUEST_SESSION_COOKIE}=`,
      ...extraSecrets,
    ];
    for (const secret of forbidden) {
      if (!secret) continue;
      expect(raw, `Log output leaked sensitive value "${secret}"`).not.toContain(secret);
    }
    for (const line of capturedLines) {
      expect(line.endsWith('\n')).toBe(true);
      expect(line.split('\n')).toHaveLength(2);
      expect(line.length).toBeLessThan(1024);
      const record = JSON.parse(line) as ParsedLogRecord;
      expect(Number.isNaN(Date.parse(record.timestamp))).toBe(false);
    }
  }

  async function waitForReadyRecovery(timeoutMs = 10_000): Promise<Response> {
    const deadline = Date.now() + timeoutMs;
    let last!: Response;
    while (Date.now() < deadline) {
      last = await fetch(`${baseUrl}/api/ready`);
      if (last.status === 200) return last;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return last;
  }

  async function createGuest(nickname: string) {
    const res = await fetch(`${baseUrl}/api/guest-session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname }),
    });
    expect(res.status).toBe(201);
    const setCookie = res.headers.get('set-cookie') ?? '';
    const cookie = setCookie.split(';')[0];
    const token = cookie.slice(`${GUEST_SESSION_COOKIE}=`.length);
    const { guestId } = (await res.json()) as { guestId: string };
    const socket = io(baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { cookie },
    });
    openSockets.add(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    return { guestId, nickname, cookie, token, socket };
  }

  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    const target = new URL(TEST_DATABASE_URL!);
    proxy = new PostgresTcpProxy(target.hostname, Number(target.port || 5432));
    const proxyPort = await proxy.start();

    const proxied = new URL(TEST_DATABASE_URL!);
    proxied.hostname = '127.0.0.1';
    proxied.port = String(proxyPort);
    proxied.searchParams.set('connect_timeout', '2');
    proxiedDatabaseUrl = proxied.toString();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useFactory({ factory: () => new PrismaService({ datasourceUrl: proxiedDatabaseUrl }) })
      .compile();
    app = configureApp(moduleRef.createNestApplication());
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  beforeEach(async () => {
    proxy.setUp();
    const ready = await waitForReadyRecovery();
    expect(ready.status).toBe(200);
    capturedLines = [];
    vi.spyOn(logOutput, 'write').mockImplementation((line) => {
      capturedLines.push(line);
    });
  });

  afterEach(() => {
    for (const socket of openSockets) socket.close();
    openSockets.clear();
    proxy.setUp();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    proxy?.setUp();
    await app?.close();
    await proxy?.close();
  });

  describe('Liveness (/api/health) and route boundaries (FR-26, UC-14)', () => {
    it('returns anonymous 200 status ok with non-decreasing uptimeSeconds and valid x-request-id', async () => {
      const first = await fetch(`${baseUrl}/api/health`);
      expect(first.status).toBe(200);
      expect(first.headers.get('content-type')).toContain('application/json');
      const firstId = first.headers.get('x-request-id');
      expect(firstId).toMatch(REQUEST_ID_PATTERN);
      const firstBody = (await first.json()) as { status: string; uptimeSeconds: number };
      expect(firstBody).toEqual({ status: 'ok', uptimeSeconds: expect.any(Number) });
      expect(Number.isInteger(firstBody.uptimeSeconds)).toBe(true);
      expect(firstBody.uptimeSeconds).toBeGreaterThanOrEqual(0);

      const second = await fetch(`${baseUrl}/api/health`, {
        headers: { 'x-request-id': 'scrum125_health_01' },
      });
      expect(second.status).toBe(200);
      expect(second.headers.get('x-request-id')).toBe('scrum125_health_01');
      const secondBody = (await second.json()) as { status: string; uptimeSeconds: number };
      expect(secondBody.uptimeSeconds).toBeGreaterThanOrEqual(firstBody.uptimeSeconds);
      expect(httpErrorLogs()).toHaveLength(0);
    });

    it('replaces unsafe client x-request-id values and rejects unprefixed or non-GET probe calls', async () => {
      const unsafeHealth = await fetch(`${baseUrl}/api/health`, {
        headers: { 'x-request-id': `unsafe ${SECRET_TOKEN}` },
      });
      expect(unsafeHealth.status).toBe(200);
      const generatedId = unsafeHealth.headers.get('x-request-id');
      expect(generatedId).toMatch(REQUEST_ID_PATTERN);
      expect(generatedId).not.toContain(SECRET_TOKEN);

      // Unprefixed probe paths lie outside the /api global prefix: Nest returns 404 NOT_FOUND
      // with a generated JSON requestId and sanitized error log (RequestIdMiddleware runs on /api/*).
      for (const path of ['/health', '/ready'] as const) {
        const res = await fetch(`${baseUrl}${path}`, {
          headers: {
            authorization: `Bearer ${SECRET_TOKEN}`,
            cookie: `${GUEST_SESSION_COOKIE}=${SECRET_TOKEN}`,
          },
        });
        expect(res.status).toBe(404);
        const body = (await res.json()) as { code: string; requestId: string };
        expect(body).toMatchObject({ code: 'NOT_FOUND' });
        expect(body.requestId).toMatch(REQUEST_ID_PATTERN);
      }

      // Non-GET requests under /api/* pass through RequestIdMiddleware and echo x-request-id.
      for (const [method, path, reqId] of [
        ['POST', '/api/health', 'scrum125_post_hlth'],
        ['POST', '/api/ready', 'scrum125_post_rdy'],
      ] as const) {
        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers: {
            'x-request-id': reqId,
            authorization: `Bearer ${SECRET_TOKEN}`,
            cookie: `${GUEST_SESSION_COOKIE}=${SECRET_TOKEN}`,
          },
        });
        expect(res.status).toBe(404);
        expect(res.headers.get('x-request-id')).toBe(reqId);
        expect(await res.json()).toMatchObject({
          code: 'NOT_FOUND',
          requestId: reqId,
        });
      }

      const logs = httpErrorLogs();
      expect(logs).toHaveLength(4);
      expect(logs.map((entry) => entry.reasonCode)).toEqual([
        'NOT_FOUND',
        'NOT_FOUND',
        'NOT_FOUND',
        'NOT_FOUND',
      ]);
      assertNoSecretsInLogs();
    });
  });

  describe('Readiness (/api/ready) with real PostgreSQL UP -> DOWN -> UP (FR-26, AC-15)', () => {
    it('returns 200 ready for single and concurrent anonymous probes when PostgreSQL is UP', async () => {
      const single = await fetch(`${baseUrl}/api/ready`, {
        headers: { 'x-request-id': 'scrum125_ready_up' },
      });
      expect(single.status).toBe(200);
      expect(single.headers.get('x-request-id')).toBe('scrum125_ready_up');
      expect(await single.json()).toEqual({ status: 'ready' });

      const concurrent = await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          fetch(`${baseUrl}/api/ready`, {
            headers: { 'x-request-id': `scrum125_conc_up_${idx}` },
          }),
        ),
      );
      for (const [idx, res] of concurrent.entries()) {
        expect(res.status).toBe(200);
        expect(res.headers.get('x-request-id')).toBe(`scrum125_conc_up_${idx}`);
        expect(await res.json()).toEqual({ status: 'ready' });
      }
      expect(httpErrorLogs()).toHaveLength(0);
    });

    it('returns 503 on /api/ready while keeping /api/health 200 when PostgreSQL drops, logs sanitized errors, and recovers when DB returns', async () => {
      proxy.setDown();

      const failedSafe = await fetch(
        `${baseUrl}/api/ready?token=${SECRET_TOKEN}&email=${SECRET_EMAIL}`,
        {
          headers: {
            'x-request-id': 'scrum125_db_down_1',
            authorization: `Bearer ${SECRET_TOKEN}`,
            cookie: `${GUEST_SESSION_COOKIE}=${SECRET_TOKEN}`,
          },
        },
      );
      expect(failedSafe.status).toBe(503);
      expect(failedSafe.headers.get('x-request-id')).toBe('scrum125_db_down_1');
      const safeBody = await failedSafe.json();
      expect(safeBody).toEqual({
        code: 'INTERNAL_ERROR',
        message: 'Service not ready',
        requestId: 'scrum125_db_down_1',
      });

      const failedUnsafeId = await fetch(`${baseUrl}/api/ready`, {
        headers: {
          'x-request-id': `bad ${SECRET_TOKEN}`,
          authorization: `Bearer ${SECRET_TOKEN}`,
        },
      });
      expect(failedUnsafeId.status).toBe(503);
      const generatedId = failedUnsafeId.headers.get('x-request-id');
      expect(generatedId).toMatch(REQUEST_ID_PATTERN);
      expect(generatedId).not.toContain(SECRET_TOKEN);
      expect(await failedUnsafeId.json()).toEqual({
        code: 'INTERNAL_ERROR',
        message: 'Service not ready',
        requestId: generatedId,
      });

      // Liveness MUST stay 200 OK while PostgreSQL is completely unreachable.
      const healthDuringOutage = await fetch(`${baseUrl}/api/health`, {
        headers: { 'x-request-id': 'scrum125_hlth_down' },
      });
      expect(healthDuringOutage.status).toBe(200);
      expect(healthDuringOutage.headers.get('x-request-id')).toBe('scrum125_hlth_down');
      expect(await healthDuringOutage.json()).toEqual({
        status: 'ok',
        uptimeSeconds: expect.any(Number),
      });

      const errorLogs = httpErrorLogs();
      expect(errorLogs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            level: 'error',
            context: 'HTTP',
            message: 'Request failed',
            requestId: 'scrum125_db_down_1',
            reasonCode: 'INTERNAL_ERROR',
            diagnostic: 'internal',
          }),
          expect.objectContaining({
            level: 'error',
            context: 'HTTP',
            message: 'Request failed',
            requestId: generatedId,
            reasonCode: 'INTERNAL_ERROR',
            diagnostic: 'internal',
          }),
        ]),
      );
      for (const record of errorLogs) {
        expect(record).not.toHaveProperty('matchId');
      }
      assertNoSecretsInLogs();

      // Restore PostgreSQL connectivity and verify automatic readiness recovery without app restart.
      proxy.setUp();
      const recovered = await waitForReadyRecovery();
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toEqual({ status: 'ready' });
    });

    it('enforces the 2-second deadline under a hung PostgreSQL TCP connection without blocking /api/health, then recovers', async () => {
      proxy.setHang();

      const started = Date.now();
      const readyPromises = Array.from({ length: 4 }, (_, idx) =>
        fetch(`${baseUrl}/api/ready`, {
          headers: {
            'x-request-id': `scrum125_hang_${idx}`,
            authorization: `Bearer ${SECRET_TOKEN}`,
          },
        }),
      );

      // /api/health must respond immediately while /api/ready is waiting on the hung DB.
      const healthStart = Date.now();
      const health = await fetch(`${baseUrl}/api/health`);
      const healthElapsed = Date.now() - healthStart;
      expect(health.status).toBe(200);
      expect(healthElapsed).toBeLessThan(READINESS_TIMEOUT_MS / 2);

      const responses = await Promise.all(readyPromises);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(READINESS_TIMEOUT_MS - 100);
      expect(elapsed).toBeLessThan(READINESS_TIMEOUT_MS + 2500);

      for (const [idx, res] of responses.entries()) {
        expect(res.status).toBe(503);
        expect(res.headers.get('x-request-id')).toBe(`scrum125_hang_${idx}`);
        expect(await res.json()).toEqual({
          code: 'INTERNAL_ERROR',
          message: 'Service not ready',
          requestId: `scrum125_hang_${idx}`,
        });
      }

      const hangLogs = httpErrorLogs();
      expect(hangLogs).toHaveLength(4);
      for (let idx = 0; idx < 4; idx += 1) {
        expect(hangLogs).toContainEqual(
          expect.objectContaining({
            context: 'HTTP',
            level: 'error',
            requestId: `scrum125_hang_${idx}`,
            reasonCode: 'INTERNAL_ERROR',
          }),
        );
      }
      assertNoSecretsInLogs();

      // Break the stalled TCP socket and bring DB back UP -> readiness must recover.
      proxy.setUp();
      const recovered = await waitForReadyRecovery();
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toEqual({ status: 'ready' });
    }, 20_000);
  });

  describe('Anonymous structured error logs with requestId, matchId and reasonCode (NFR-15, AC-15)', () => {
    it('logs requestId, verified matchId and reasonCode for authorized match errors while omitting tokens and identities', async () => {
      const red = await createGuest('RedSecretName');
      const black = await createGuest('BlackSecretName');
      const outsider = await createGuest('OutsiderSecret');

      const created = (await red.socket.timeout(3000).emitWithAck(ClientEvent.CreateRoom, {
        timeControl: { initialMinutes: 10, incrementSeconds: 0 },
        preferredSide: 'RED',
      })) as Ack<RoomView>;
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error('CreateRoom failed');

      const joined = (await black.socket.timeout(3000).emitWithAck(ClientEvent.JoinRoom, {
        roomId: created.data.roomId,
      })) as Ack<RoomView>;
      expect(joined.ok).toBe(true);
      if (!joined.ok || !joined.data.matchId) throw new Error('JoinRoom failed');
      const matchId = joined.data.matchId;

      const joinedMatch = (await red.socket.timeout(3000).emitWithAck(ClientEvent.JoinMatch, {
        matchId,
        afterPly: 0,
      })) as Ack<MatchSnapshot>;
      expect(joinedMatch.ok).toBe(true);

      // Clear normal connection logs before triggering controlled error paths.
      capturedLines = [];

      // 1) Authorized player submits an illegal move -> log must carry requestId, verified matchId, reasonCode=MOVE_ILLEGAL.
      const illegalAck = (await red.socket.timeout(3000).emitWithAck(ClientEvent.SubmitMove, {
        requestId: 'scrum125_move_err1',
        matchId,
        moveId: randomUUID(),
        version: 0,
        from: { file: 0, rank: 3 },
        to: { file: 8, rank: 9 },
      })) as Ack<unknown>;
      expect(illegalAck).toMatchObject({
        ok: false,
        requestId: 'scrum125_move_err1',
        error: { code: 'MOVE_ILLEGAL', requestId: 'scrum125_move_err1' },
      });

      // 2) Unauthorized outsider tries to resign via Socket -> ACCESS_DENIED, no matchId leaked in log.
      const unauthSocketAck = (await outsider.socket.timeout(3000).emitWithAck(ClientEvent.Resign, {
        requestId: 'scrum125_unauth_sk',
        matchId,
        version: 0,
      })) as Ack<unknown>;
      expect(unauthSocketAck).toMatchObject({
        ok: false,
        requestId: 'scrum125_unauth_sk',
        error: { code: 'ACCESS_DENIED', requestId: 'scrum125_unauth_sk' },
      });

      // 3) Unauthorized outsider calls HTTP replay endpoint -> 403 ACCESS_DENIED, no matchId or cookie leaked in log.
      const unauthHttp = await fetch(`${baseUrl}/api/matches/${matchId}/replay`, {
        headers: {
          'x-request-id': 'scrum125_unauth_ht',
          cookie: outsider.cookie,
          authorization: `Bearer ${SECRET_TOKEN}`,
        },
      });
      expect(unauthHttp.status).toBe(403);
      expect(unauthHttp.headers.get('x-request-id')).toBe('scrum125_unauth_ht');
      expect(await unauthHttp.json()).toMatchObject({
        code: 'ACCESS_DENIED',
        requestId: 'scrum125_unauth_ht',
      });

      const logs = parsedLogs();
      expect(logs).toContainEqual({
        timestamp: expect.any(String),
        level: 'error',
        context: 'Socket',
        message: 'Request failed',
        requestId: 'scrum125_move_err1',
        matchId,
        reasonCode: 'MOVE_ILLEGAL',
      });

      const unauthSocketLog = logs.find((entry) => entry.requestId === 'scrum125_unauth_sk');
      expect(unauthSocketLog).toMatchObject({
        level: 'error',
        context: 'Socket',
        message: 'Request failed',
        requestId: 'scrum125_unauth_sk',
        reasonCode: 'ACCESS_DENIED',
      });
      expect(unauthSocketLog).not.toHaveProperty('matchId');

      const unauthHttpLog = logs.find((entry) => entry.requestId === 'scrum125_unauth_ht');
      expect(unauthHttpLog).toMatchObject({
        level: 'error',
        context: 'HTTP',
        message: 'Request failed',
        requestId: 'scrum125_unauth_ht',
        reasonCode: 'ACCESS_DENIED',
      });
      expect(unauthHttpLog).not.toHaveProperty('matchId');

      const tokenHashes = [red, black, outsider].map((g) =>
        createHash('sha256').update(g.token).digest('hex'),
      );
      assertNoSecretsInLogs([
        red.token,
        black.token,
        outsider.token,
        ...tokenHashes,
        red.guestId,
        black.guestId,
        outsider.guestId,
        red.nickname,
        black.nickname,
        outsider.nickname,
      ]);
    });
  });
});
