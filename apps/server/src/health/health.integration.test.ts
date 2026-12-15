import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureApp } from '../bootstrap';
import { DatabaseModule } from '../database/database.module';
import { PrismaService } from '../database/prisma.service';
import { TEST_DATABASE_URL, hasTestDb } from '../test/test-db';
import { HealthModule } from './health.module';

describe.skipIf(!hasTestDb)('health probes with PostgreSQL', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const databaseName = new URL(TEST_DATABASE_URL!).pathname.slice(1);
    if (!/(?:^|_)test(?:_|$)/i.test(databaseName)) {
      throw new Error('Health integration tests require an explicitly named test database');
    }
    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, HealthModule],
    })
      .overrideProvider(PrismaService)
      .useFactory({ factory: () => new PrismaService({ datasourceUrl: TEST_DATABASE_URL }) })
      .compile();
    app = configureApp(moduleRef.createNestApplication());
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('serves anonymous readiness and liveness over HTTP using a real database', async () => {
    const ready = await fetch(`${baseUrl}/api/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: 'ready' });

    const health = await fetch(`${baseUrl}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok', uptimeSeconds: expect.any(Number) });
  });
});
