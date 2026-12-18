import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasTestDb, resetTestDatabase } from '../test/test-db';

describe.skipIf(!hasTestDb)('Ranked queue ticket constraint (PostgreSQL)', () => {
  let db: PrismaClient;
  beforeAll(async () => {
    db = await resetTestDatabase();
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it('admits one of two simultaneous tickets and permits rejoining after cancellation', async () => {
    const account = await db.account.create({
      data: { emailNormalized: `${randomUUID()}@example.test`, passwordHash: 'test-hash' },
    });
    const data = { accountId: account.accountId, elo: account.elo };
    const results = await Promise.allSettled([
      db.rankedQueueTicket.create({ data }),
      db.rankedQueueTicket.create({ data }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.reason).toMatchObject({ code: 'P2002' });
    await db.rankedQueueTicket.updateMany({
      where: { accountId: account.accountId, status: 'ACTIVE' },
      data: { status: 'CANCELLED' },
    });
    await expect(db.rankedQueueTicket.create({ data })).resolves.toMatchObject({
      status: 'ACTIVE',
    });
    expect(await db.rankedQueueTicket.count({ where: { accountId: account.accountId } })).toBe(2);
  });
});
