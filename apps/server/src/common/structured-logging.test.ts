import { ArgumentsHost, Controller, Get, HttpException, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { AddressInfo } from 'node:net';
import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@xiangqi/shared';
import {
  StructuredLogger,
  SafeNestLogger,
  logContext,
  logOutput,
  setVerifiedMatchId,
} from './structured-logger';
import { RequestIdMiddleware } from './request-id.middleware';
import { HttpExceptionFilter } from './http-exception.filter';
import { DomainException } from './domain.exception';
import { toApiError } from './to-api-error';
import { runHandler } from '../gateway/run-handler';
import { MatchService } from '../modules/match/match.service';
import type { MatchRepository } from '../modules/match/match.repository';
import type { ClockService } from '../modules/clock/clock.service';

const MATCH = '12345678-1234-4234-8234-123456789abc';
const SECRET = 'SCRUM124_SECRET_MARKER';
const dangerous = `Authorization: Bearer ${SECRET}\nCookie: session=${SECRET} password=${SECRET} postgresql://user:${SECRET}@host/db`;
let lines: string[];
beforeEach(() => {
  lines = [];
  vi.spyOn(logOutput, 'write').mockImplementation((line) => {
    lines.push(line);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});
const records = () => lines.map((line) => JSON.parse(line));

@Controller()
class FailureController {
  @Get('failure') failure() {
    throw new Error(dangerous);
  }
  @Get('validation') validation() {
    throw new HttpException(dangerous, 400);
  }
  @Get('success') success() {
    new StructuredLogger('HTTP').log('SERVER_STARTED');
    return { ok: true };
  }
}
@Module({ controllers: [FailureController] })
class FailureModule {}

describe('structured output and data minimization', () => {
  it('emits one bounded JSON line with fixed fields and correlations', () => {
    logContext.run({ requestId: 'request_123456' }, () => {
      setVerifiedMatchId(MATCH);
      new StructuredLogger('Socket').error('REQUEST_FAILED', { reasonCode: 'STALE_STATE' });
    });
    expect(records()).toEqual([
      {
        timestamp: expect.any(String),
        level: 'error',
        context: 'Socket',
        message: 'Request failed',
        requestId: 'request_123456',
        matchId: MATCH,
        reasonCode: 'STALE_STATE',
      },
    ]);
    expect(Number.isNaN(Date.parse(records()[0].timestamp))).toBe(false);
    expect(lines[0].split('\n')).toHaveLength(2);
    expect(lines[0].length).toBeLessThan(600);
  });

  it('drops secrets, PII, nested arrays, cycles, bigint, raw errors and hostile serializers', () => {
    const error = new Error(dangerous, { cause: new Error(SECRET) });
    error.stack = dangerous;
    const data = {
      cookie: SECRET,
      Authorization: SECRET,
      password: SECRET,
      accessToken: SECRET,
      refreshToken: SECRET,
      reconnectToken: SECRET,
      tokenHash: SECRET,
      DATABASE_URL: dangerous,
      email: SECRET,
      nickname: SECRET,
      guestId: SECRET,
      accountId: SECRET,
      ip: SECRET,
      socketId: SECRET,
      nested: [
        {
          error,
          value: 1n,
          toJSON() {
            throw new Error(SECRET);
          },
        },
      ],
      requestId: dangerous,
      matchId: dangerous,
      reasonCode: dangerous,
    };
    Object.assign(data, { cycle: data });
    const logger = new StructuredLogger('HTTP');
    logger.error('REQUEST_FAILED', data);
    // Runtime misuse is rejected as well; arbitrary text/object messages are unsupported.
    logger.error(dangerous as never, data);
    logger.error(error as never, data);
    logger.error(('x'.repeat(100_000) + dangerous) as never);
    const nest = new SafeNestLogger();
    (nest.error as (...args: unknown[]) => void)(error, dangerous, data);
    expect(lines.join('')).not.toContain(SECRET);
    expect(records()).toHaveLength(5);
    for (const record of records()) {
      expect(Object.keys(record).sort()).toEqual(['context', 'level', 'message', 'timestamp']);
    }
    expect(lines.every((line) => line.length < 600 && line.split('\n').length === 2)).toBe(true);
  });

  it('never coerces a message object or leaks an unknown context', () => {
    const toString = vi.fn(() => {
      throw new Error(SECRET);
    });
    new StructuredLogger(dangerous).error({ toString } as never);
    expect(toString).not.toHaveBeenCalled();
    expect(records()[0]).toMatchObject({ context: '[REDACTED]', message: '[REDACTED]' });
  });

  it('reads supported fields once before validating them', () => {
    let reads = 0;
    new StructuredLogger('HTTP').error('REQUEST_FAILED', {
      get reasonCode() {
        return ++reads === 1 ? 'INTERNAL_ERROR' : SECRET;
      },
    });
    expect(reads).toBe(1);
    expect(records()[0]).toHaveProperty('reasonCode', 'INTERNAL_ERROR');
    expect(lines.join('')).not.toContain(SECRET);
  });

  it('contains getter and sink failures without falling back to raw values', () => {
    const fields = {
      get requestId(): string {
        throw new Error(SECRET);
      },
    };
    expect(() => new StructuredLogger('HTTP').error('REQUEST_FAILED', fields)).not.toThrow();
    expect(lines).toHaveLength(0);
    vi.mocked(logOutput.write).mockImplementation(() => {
      throw new Error(SECRET);
    });
    expect(() => new StructuredLogger('HTTP').error('REQUEST_FAILED')).not.toThrow();
  });

  it('keeps conversion pure and diagnoses Prisma without serializing it', async () => {
    const error = new Prisma.PrismaClientInitializationError(dangerous, 'test', 'P1001');
    toApiError(error, 'request_123456');
    expect(lines).toHaveLength(0);
    const ack = await runHandler({ requestId: 'request_123456' }, () => {
      throw error;
    });
    expect(ack).toEqual({
      ok: false,
      requestId: 'request_123456',
      error: { code: 'INTERNAL_ERROR', message: 'Internal error', requestId: 'request_123456' },
    });
    expect(records()[0]).toMatchObject({ diagnostic: 'database', reasonCode: 'INTERNAL_ERROR' });
    expect(lines.join('')).not.toContain(SECRET);
  });
});

describe('Socket request boundaries', () => {
  it.each([undefined, { requestId: 'request_123456' }, { requestId: dangerous }])(
    'reuses the resolved ID and logs only once: %j',
    async (payload) => {
      const ack = await runHandler(payload, async (id) => {
        expect(logContext.getStore()?.requestId).toBe(id);
        await Promise.resolve();
        setVerifiedMatchId(MATCH);
        throw new DomainException(ErrorCode.STALE_STATE, dangerous);
      });
      expect(records()).toHaveLength(1);
      expect(records()[0]).toMatchObject({
        requestId: ack.requestId,
        matchId: MATCH,
        reasonCode: 'STALE_STATE',
      });
      expect(ack.requestId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
      if (payload?.requestId === 'request_123456') expect(ack.requestId).toBe(payload.requestId);
      expect(lines.join('')).not.toContain(SECRET);
      expect(logContext.getStore()).toBeUndefined();
    },
  );

  it('does not trust a client matchId and isolates simultaneous handlers', async () => {
    await Promise.all([
      runHandler({ requestId: 'request_first' }, async () => {
        setVerifiedMatchId(MATCH);
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error(dangerous);
      }),
      runHandler({ requestId: 'request_second', matchId: MATCH } as never, async () => {
        throw new Error(dangerous);
      }),
    ]);
    expect(records().find((r) => r.requestId === 'request_second')).not.toHaveProperty('matchId');
    expect(records().find((r) => r.requestId === 'request_first')).toHaveProperty('matchId', MATCH);
  });

  it('preserves success and failure Acks when the sink fails', async () => {
    vi.mocked(logOutput.write).mockImplementation(() => {
      throw new Error(SECRET);
    });
    expect(
      await runHandler({ requestId: 'request_123456' }, () => {
        new StructuredLogger('Socket').log('SERVER_STARTED');
        return 42;
      }),
    ).toEqual({ ok: true, requestId: 'request_123456', data: 42 });
    const ack = await runHandler({ requestId: 'request_123456' }, () => {
      throw new DomainException(ErrorCode.ROOM_FULL, 'Room is full');
    });
    expect(ack).toMatchObject({ ok: false, error: { code: 'ROOM_FULL', message: 'Room is full' } });
  });

  it.each(['offerDraw', 'resign'] as const)(
    'correlates %s failures only after authorization',
    async (action) => {
      const repository = {
        withLockedMatch: vi.fn(async (_id, work) =>
          work(
            {},
            {
              matchId: MATCH,
              redGuestId: 'authorized',
              status: 'FINISHED',
            },
          ),
        ),
      };
      const service = new MatchService(
        repository as unknown as MatchRepository,
        {} as ClockService,
      );
      await runHandler(undefined, () =>
        service[action]('authorized', { matchId: MATCH, version: 0 }),
      );
      expect(records()[0]).toMatchObject({ matchId: MATCH, reasonCode: 'GAME_FINISHED' });
      lines = [];
      await runHandler(undefined, () =>
        service[action]('unauthorized', { matchId: MATCH, version: 0 }),
      );
      expect(records()[0]).toHaveProperty('reasonCode', 'ACCESS_DENIED');
      expect(records()[0]).not.toHaveProperty('matchId');
    },
  );

  it('attaches match context only after service authorization', async () => {
    const repository = {
      withLockedMatch: vi.fn(async (_id, work) =>
        work({}, { matchId: MATCH, redGuestId: 'authorized' }),
      ),
    };
    const service = new MatchService(repository as unknown as MatchRepository, {} as ClockService);
    // The authorized path proceeds into snapshot construction; failures retain verified context.
    await runHandler(undefined, () => service.getSnapshot('authorized', MATCH));
    expect(records()[0]).toHaveProperty('matchId', MATCH);
    lines = [];
    await runHandler(undefined, () => service.getSnapshot('unauthorized', MATCH));
    expect(records()[0]).not.toHaveProperty('matchId');
    expect(records()[0]).toHaveProperty('reasonCode', 'ACCESS_DENIED');
  });
});

describe('HTTP request boundaries', () => {
  let app: INestApplication;
  let base: string;
  beforeEach(async () => {
    const module = await Test.createTestingModule({ imports: [FailureModule] }).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    const middleware = new RequestIdMiddleware();
    app.use(middleware.use.bind(middleware));
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await app?.close();
  });

  it.each([undefined, 'request_123456', dangerous])(
    'logs the ID echoed in header and response: %s',
    async (id) => {
      // HTTP libraries reject literal newlines before transmission; use a malformed bounded header here.
      const response = await fetch(base + '/failure', {
        headers: id ? { 'x-request-id': id === dangerous ? 'invalid id' : id } : {},
      });
      const body = await response.json();
      expect(response.status).toBe(500);
      expect(body).toEqual({
        code: 'INTERNAL_ERROR',
        message: 'Internal error',
        requestId: response.headers.get('x-request-id'),
      });
      if (id === 'request_123456') expect(body.requestId).toBe(id);
      expect(records()).toHaveLength(1);
      expect(records()[0]).toMatchObject({
        requestId: body.requestId,
        reasonCode: 'INTERNAL_ERROR',
        context: 'HTTP',
      });
      expect(lines.join('')).not.toContain(SECRET);
    },
  );

  it('preserves HTTP status/body and success when logging fails', async () => {
    vi.mocked(logOutput.write).mockImplementation(() => {
      throw new Error(SECRET);
    });
    const bad = await fetch(base + '/validation', {
      headers: { 'x-request-id': 'request_123456' },
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({
      code: 'VALIDATION_FAILED',
      message: dangerous,
      requestId: 'request_123456',
    });
    const success = await fetch(base + '/success');
    expect(success.status).toBe(200);
    expect(await success.json()).toEqual({ ok: true });
  });

  it('uses verified HTTP context without inventing match IDs', () => {
    const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ requestId: 'request_123456', body: { matchId: SECRET } }),
        getResponse: () => response,
      }),
    } as unknown as ArgumentsHost;
    logContext.run({ requestId: 'request_123456' }, () => {
      setVerifiedMatchId(MATCH);
      new HttpExceptionFilter().catch(new Error(dangerous), host);
    });
    expect(records()[0]).toMatchObject({ requestId: 'request_123456', matchId: MATCH });
  });
});
