import { describe, expect, it, vi, afterEach } from 'vitest';
import type { RankedQueueTicket } from '@prisma/client';
import { eloWindowAt } from '@xiangqi/shared';
import { compatible, RankedService } from './ranked.service';
import { RankedScheduler } from './ranked.scheduler';

const now = new Date('2026-12-18T00:00:00Z');
const ticket = (accountId: string, elo = 1200, wait = 0): RankedQueueTicket => ({
  accountId,
  elo,
  ticketId: accountId,
  matchId: null,
  status: 'ACTIVE',
  expiresAt: null,
  queuedAt: new Date(now.getTime() - wait * 1000),
});
afterEach(() => vi.useRealTimers());
describe('ranked policy', () => {
  it.each([
    [0, 200],
    [9.999, 200],
    [10, 250],
    [20, 300],
    [30, 350],
    [40, 400],
    [1000, 400],
    [-1, 200],
  ])('radius at %ss is %s', (wait, radius) => {
    expect(eloWindowAt(wait)).toBe(radius);
  });
  it('requires acceptance by both sides, including exact boundaries', () => {
    expect(compatible(ticket('a', 1200, 40), ticket('b', 1450, 0), now)).toBe(false);
    expect(compatible(ticket('a', 1200, 40), ticket('b', 1450, 10), now)).toBe(true);
    expect(compatible(ticket('a', 1200, 40), ticket('b', 1601, 100), now)).toBe(false);
    expect(compatible(ticket('a', 1200, 40), ticket('b', 1600, 40), now)).toBe(true);
    expect(compatible(ticket('a'), ticket('a'), now)).toBe(false);
  });
  it('excludes inactive and expired tickets at the deadline', () => {
    for (const status of ['CANCELLED', 'TIMED_OUT', 'MATCHED'] as const)
      expect(compatible(ticket('a'), { ...ticket('b'), status }, now)).toBe(false);
    expect(compatible(ticket('a'), { ...ticket('b'), expiresAt: now }, now)).toBe(false);
  });
  it('sweeps immediately, prevents overlap and awaits the running sweep on shutdown', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const sweep = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const scheduler = new RankedScheduler({ sweep } as unknown as RankedService);
    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sweep).toHaveBeenCalledTimes(1);
    const stopped = scheduler.onModuleDestroy();
    finish();
    await stopped;
    await vi.advanceTimersByTimeAsync(5000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });
});
