import { describe, expect, it } from 'vitest';
import { toIccsPgn } from './pgn';

const from = { file: 7, rank: 2 };
const to = { file: 4, rank: 2 };
const game = {
  event: 'M-1234',
  date: '2026-12-10T10:00:00.000Z',
  red: 'Red "One"',
  black: 'Black \\Two',
  result: '1-0' as const,
};

describe('toIccsPgn', () => {
  it('writes Red-first moves with escaped tags', () => {
    expect(
      toIccsPgn([
        {
          ...game,
          moves: [
            { from, to, side: 'RED' },
            { from, to, side: 'BLACK' },
            { from, to, side: 'RED' },
          ],
        },
      ]),
    ).toContain(
      '[Red "Red \\"One\\""]\n[Black "Black \\\\Two"]\n[Result "1-0"]\n[Format "ICCS"]\n\n1. h2e2 h2e2 2. h2e2 1-0',
    );
  });

  it('preserves move numbers when Black moves first', () => {
    expect(
      toIccsPgn([
        {
          ...game,
          moves: [
            { from, to, side: 'BLACK' },
            { from, to, side: 'RED' },
            { from, to, side: 'BLACK' },
            { from, to, side: 'RED' },
          ],
        },
      ]),
    ).toContain('1... h2e2 2. h2e2 h2e2 3. h2e2 1-0');
  });
});
