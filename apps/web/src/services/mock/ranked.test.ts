import type { AccountView, MatchFoundPayload } from '@xiangqi/shared';
import { describe, expect, it } from 'vitest';
import { ApiRequestError } from '../../lib/errors';
import { createMemoryBus, createMemoryStorage, createMockServices, type MockEvent } from '.';
import { MOCK_MATCHES_KEY } from './match';
import { MOCK_RANKED_QUEUE_KEY } from './ranked';

function createRankedWorld() {
  let time = 1_000_000;
  const shared = createMemoryStorage();
  const bus = createMemoryBus<MockEvent>();
  return {
    shared,
    advance: (ms: number) => (time += ms),
    async player(account: AccountView | null) {
      const services = createMockServices({
        latencyMs: 0,
        sessionStorage: createMemoryStorage(),
        sharedStorage: shared,
        bus,
        currentAccount: () => account,
        now: () => time,
      });
      await services.session.bootstrap();
      return services;
    },
  };
}

async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ApiRequestError) return err.error.code;
    throw err;
  }
  throw new Error('expected rejection');
}

describe('mock ranked queue', () => {
  it('requires a signed-in account and prevents duplicate active tickets (QUEUE_ALREADY_ACTIVE)', async () => {
    const world = createRankedWorld();
    const guest = await world.player(null);
    expect(await errorCode(guest.ranked.joinQueue())).toBe('ACCESS_DENIED');

    const signedIn = await world.player({ accountId: 'acc-1', email: 'a@test.com', elo: 1200 });
    const ticket = await signedIn.ranked.joinQueue();
    expect(ticket.status).toBe('ACTIVE');
    expect(ticket.windowRadius).toBe(200);

    expect(await errorCode(signedIn.ranked.joinQueue())).toBe('QUEUE_ALREADY_ACTIVE');
  });

  it('pairs two accounts within Elo window atomically into a PVP_RANKED 10+5 match', async () => {
    const world = createRankedWorld();
    const p1 = await world.player({ accountId: 'acc-1', email: 'a@test.com', elo: 1200 });
    const p2 = await world.player({ accountId: 'acc-2', email: 'b@test.com', elo: 1350 });

    const found1: MatchFoundPayload[] = [];
    const found2: MatchFoundPayload[] = [];
    p1.ranked.onMatchFound((e) => found1.push(e));
    p2.ranked.onMatchFound((e) => found2.push(e));

    const t1 = await p1.ranked.joinQueue();
    expect(t1.status).toBe('ACTIVE');

    const t2 = await p2.ranked.joinQueue();
    expect(t2.status).toBe('MATCHED');

    expect(found1).toHaveLength(1);
    expect(found2).toHaveLength(1);
    expect(found1[0]!.matchId).toBe(found2[0]!.matchId);

    const snapshot = await p1.match.joinMatch(found1[0]!.matchId);
    expect(snapshot.mode).toBe('PVP_RANKED');
    expect(snapshot.timeControl).toEqual({ initialMinutes: 10, incrementSeconds: 5 });
    expect(snapshot.mySide).toBe(found1[0]!.mySide);
    expect((await p2.match.joinMatch(found2[0]!.matchId)).mySide).toBe(found2[0]!.mySide);
  });

  it('widens Elo window over time and cancels without creating a match (A2)', async () => {
    const world = createRankedWorld();
    const p1 = await world.player({ accountId: 'acc-1', email: 'a@test.com', elo: 1200 });
    const p2 = await world.player({ accountId: 'acc-2', email: 'b@test.com', elo: 1550 });

    const t1 = await p1.ranked.joinQueue();
    // Difference is 350 > initial 200, so p2 does not match at t=0.
    const t2 = await p2.ranked.joinQueue();
    expect(t2.status).toBe('ACTIVE');
    expect(world.shared.getItem(MOCK_MATCHES_KEY)).toBeNull();

    const cancelled = await p2.ranked.cancelQueue(t2.ticketId);
    expect(cancelled.status).toBe('CANCELLED');
    expect(world.shared.getItem(MOCK_MATCHES_KEY)).toBeNull();

    // Advance 30s so p1's window widens to ±350, then p2 rejoins and matches.
    world.advance(30_000);
    const t2b = await p2.ranked.joinQueue();
    expect(t2b.status).toBe('MATCHED');

    const queue = JSON.parse(world.shared.getItem(MOCK_RANKED_QUEUE_KEY)!) as Record<
      string,
      { status: string }
    >;
    expect(queue[t1.ticketId]!.status).toBe('MATCHED');
    expect(queue[t2.ticketId]!.status).toBe('CANCELLED');
  });
});
