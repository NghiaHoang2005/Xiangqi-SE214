import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from '../bootstrap';
import { RequestIdMiddleware } from '../common/request-id.middleware';
import { DatabaseModule } from '../database/database.module';
import { PrismaService } from '../database/prisma.service';
import { HealthModule } from './health.module';
import { READINESS_TIMEOUT_MS } from './readiness.service';

describe('health and readiness HTTP probes', () => {
  let app: INestApplication;
  let baseUrl: string;
  const query = vi.fn();

  beforeEach(async () => {
    query.mockReset().mockResolvedValue([{ '?column?': 1 }]);
    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, HealthModule],
    })
      .overrideProvider(PrismaService)
      .useValue({ $queryRaw: query })
      .compile();
    app = configureApp(moduleRef.createNestApplication());
    app.useLogger(false);
    const middleware = new RequestIdMiddleware();
    app.use(middleware.use.bind(middleware));
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await app?.close();
  });

  function get(path: string) {
    // No session, cookie or authorization header is supplied.
    return fetch(`${baseUrl}${path}`);
  }

  async function expectUnavailable(response: Response) {
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Service not ready',
      requestId: response.headers.get('x-request-id'),
    });
    expect(response.headers.get('x-request-id')).toBeTruthy();
  }

  it('keeps health independent of a failing DB and preserves its response', async () => {
    query.mockRejectedValue(new Error('private database credentials and stack'));
    await expectUnavailable(await get('/api/ready'));
    const response = await get('/api/health');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', uptimeSeconds: expect.any(Number) });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('returns ready after a read-only SELECT 1 through the existing provider', async () => {
    const response = await get('/api/ready');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ready' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]).toEqual([['SELECT 1']]);
  });

  it('sanitizes DB errors and recovers on the next successful check', async () => {
    query.mockRejectedValueOnce(
      new Error('DATABASE_URL=postgresql://user:password@private/db token=secret\nstack trace'),
    );
    await expectUnavailable(await get('/api/ready'));
    expect((await get('/api/ready')).status).toBe(200);
  });

  it('only exposes probe routes under the global API prefix', async () => {
    expect((await get('/health')).status).toBe(404);
    expect((await get('/ready')).status).toBe(404);
    expect(query).not.toHaveBeenCalled();
  });

  it('bounds concurrent and repeated probes after timeout until the DB query settles', async () => {
    let rejectQuery!: (error: Error) => void;
    query.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectQuery = reject;
        }),
    );
    const started = Date.now();
    const responses = await Promise.all(Array.from({ length: 4 }, () => get('/api/ready')));
    expect(Date.now() - started).toBeGreaterThanOrEqual(READINESS_TIMEOUT_MS - 50);
    expect(Date.now() - started).toBeLessThan(READINESS_TIMEOUT_MS + 1500);
    for (const response of responses) await expectUnavailable(response);
    for (let i = 0; i < 3; i++) await expectUnavailable(await get('/api/ready'));
    expect(query).toHaveBeenCalledTimes(1);
    expect((await get('/api/health')).status).toBe(200);

    // A late rejection must be handled, release the slot and allow recovery.
    rejectQuery(new Error('late internal error'));
    expect((await get('/api/ready')).status).toBe(200);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('shares a successful in-flight query between concurrent probes', async () => {
    let resolveQuery!: (value: unknown) => void;
    query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveQuery = resolve;
        }),
    );
    const responses = Array.from({ length: 3 }, () => get('/api/ready'));
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1));
    // Allow all three HTTP handlers to join the pending check.
    await new Promise((resolve) => setTimeout(resolve, 50));
    resolveQuery([{ '?column?': 1 }]);
    for (const response of await Promise.all(responses)) expect(response.status).toBe(200);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
