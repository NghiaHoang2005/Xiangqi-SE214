import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClockScheduler } from './clock.scheduler';

describe('ClockScheduler', () => {
  afterEach(() => vi.useRealTimers());

  it('recovers immediately, keeps checking without client traffic, and removes its timer on shutdown', async () => {
    vi.useFakeTimers();
    const scheduler = new ClockScheduler();
    const sweep = vi.fn().mockResolvedValue(undefined);
    scheduler.start(sweep);
    scheduler.start(sweep);
    await vi.advanceTimersByTimeAsync(0);
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(750);
    expect(sweep).toHaveBeenCalledTimes(4);
    await scheduler.onModuleDestroy();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sweep).toHaveBeenCalledTimes(4);
  });

  it('never overlaps sweeps, waits for in-flight work on shutdown, and retries failures', async () => {
    vi.useFakeTimers();
    const scheduler = new ClockScheduler();
    let release!: () => void;
    const sweep = vi
      .fn()
      .mockRejectedValueOnce(new Error('Database unavailable'))
      .mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
    scheduler.start(sweep);
    await vi.advanceTimersByTimeAsync(250);
    expect(sweep).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sweep).toHaveBeenCalledTimes(2);
    let stopped = false;
    const shutdown = scheduler.onModuleDestroy().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await shutdown;
    expect(stopped).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
