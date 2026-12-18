import { createInitialPosition, parseFen } from '@xiangqi/rules';
import { describe, expect, it, vi } from 'vitest';
import { runWorkerSearch } from './worker-search';
import { legalMoves } from './moves';

const position = parseFen('3k5/9/9/9/6p2/2P6/9/9/9/4K4 w');
const move = legalMoves(position).next().value!.move;

describe('worker search budgets', () => {
  it('keeps the last completed depth when a deeper pass is interrupted', () => {
    let clock = 0;
    const search = vi.fn((_position, options) => {
      if (options!.maxPly === 3) {
        clock = 1000;
        expect(options!.shouldStop!()).toBe(true);
        return { status: 'interrupted' as const };
      }
      return { status: 'complete' as const, move, score: 12 };
    });
    expect(
      runWorkerSearch({ position, difficulty: 'HARD', startedAt: 0 }, () => clock, search),
    ).toMatchObject({ move, completedDepth: 2, source: 'search' });
    expect(search.mock.calls.map(([, options]) => options!.maxPly)).toEqual([1, 2, 3]);
  });

  it('caps Hard at five and Medium at three without giving Medium a Hard deadline', () => {
    const search = vi.fn((_position, options) => {
      expect(options!.shouldStop!()).toBe(false);
      return { status: 'complete' as const, move, score: 0 };
    });
    runWorkerSearch({ position, difficulty: 'HARD', startedAt: 0 }, () => 0, search);
    expect(search.mock.calls.map(([, options]) => options!.maxPly)).toEqual([1, 2, 3, 4, 5]);
    search.mockClear();
    runWorkerSearch({ position, difficulty: 'MEDIUM', startedAt: 0 }, () => 50_000, search);
    expect(search.mock.calls.map(([, options]) => options!.maxPly)).toEqual([3]);
  });

  it('returns a prepared legal fallback when the first pass is interrupted', () => {
    const result = runWorkerSearch(
      { position, difficulty: 'HARD', startedAt: 0 },
      () => 0,
      () => ({ status: 'interrupted' }),
    );
    expect(result).toMatchObject({ move, completedDepth: 0, source: 'fallback' });
  });

  it('rejects expiration before or during fallback preparation instead of returning null', () => {
    const request = { position, difficulty: 'HARD' as const, startedAt: 0 };
    expect(() => runWorkerSearch(request, () => 1000)).toThrow('AI_DEADLINE_EXCEEDED');
    let calls = 0;
    expect(() => runWorkerSearch(request, () => (calls++ === 0 ? 999 : 1000))).toThrow(
      'AI_DEADLINE_EXCEEDED',
    );
  });

  it('distinguishes a terminal position and preserves the caller position', () => {
    const initial = createInitialPosition();
    const before = structuredClone(initial);
    runWorkerSearch(
      { position: initial, difficulty: 'HARD', startedAt: 0 },
      () => 0,
      () => ({ status: 'interrupted' }),
    );
    expect(initial).toEqual(before);
    expect(
      runWorkerSearch(
        { position: parseFen('3k5/9/9/9/9/9/9/9/5r3/4K4 w'), difficulty: 'HARD', startedAt: 0 },
        () => 0,
      ),
    ).toMatchObject({ move: null, source: 'no-legal-move' });
  });
});
