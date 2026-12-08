import { act, renderHook } from '@testing-library/react';
import type { Side } from '@xiangqi/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { liveClocks, useLiveClocks } from './liveClock';

const clocks = { redMs: 600_000, blackMs: 300_000 };

describe('liveClocks', () => {
  it('only takes time from the running side', () => {
    expect(liveClocks(clocks, 'RED', 1_000, 4_500)).toEqual({ redMs: 596_500, blackMs: 300_000 });
    expect(liveClocks(clocks, 'BLACK', 1_000, 2_000)).toEqual({ redMs: 600_000, blackMs: 299_000 });
  });

  it('stops when no side is running (match over)', () => {
    expect(liveClocks(clocks, null, 0, 99_000)).toBe(clocks);
  });

  it('never shows less than zero and never adds time', () => {
    expect(liveClocks(clocks, 'BLACK', 0, 400_000).blackMs).toBe(0);
    expect(liveClocks(clocks, 'RED', 5_000, 1_000).redMs).toBe(600_000);
  });
});

describe('useLiveClocks', () => {
  afterEach(() => vi.useRealTimers());

  it('counts the running side down and restarts from each new server value', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const first = { redMs: 600_000, blackMs: 600_000 };
    const { result, rerender } = renderHook(({ c, r }) => useLiveClocks(c, r), {
      initialProps: { c: first, r: 'RED' as Side | null },
    });
    act(() => vi.advanceTimersByTime(3_000));
    expect(result.current.redMs).toBeLessThanOrEqual(597_000);
    expect(result.current.blackMs).toBe(600_000);

    // MoveAccepted: Red got the increment, Black runs from the server value.
    const next = { redMs: 602_000, blackMs: 600_000 };
    rerender({ c: next, r: 'BLACK' });
    expect(result.current).toEqual(next);
    act(() => vi.advanceTimersByTime(1_000));
    expect(result.current.redMs).toBe(602_000);
    expect(result.current.blackMs).toBeLessThanOrEqual(599_000);

    // GameEnded: frozen at the server value.
    const ended = { redMs: 602_000, blackMs: 598_500 };
    rerender({ c: ended, r: null });
    act(() => vi.advanceTimersByTime(5_000));
    expect(result.current).toEqual(ended);
  });
});
