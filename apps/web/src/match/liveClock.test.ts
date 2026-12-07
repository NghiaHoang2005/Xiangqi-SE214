import { describe, expect, it } from 'vitest';
import { liveClocks } from './liveClock';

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
