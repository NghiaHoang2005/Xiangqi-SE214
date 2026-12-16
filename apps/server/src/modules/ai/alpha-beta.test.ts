import { evaluateGameEnd, getPiece, parseFen, type Position } from '@xiangqi/rules';
import { AI_BUDGET } from '@xiangqi/shared';
import { describe, expect, it } from 'vitest';
import { searchAlphaBeta, type AlphaBetaResult } from './alpha-beta';
import { evaluatePosition } from './evaluation';
import { legalMoves, orderedLegalMoves, playMove } from './moves';

function completed(result: AlphaBetaResult) {
  if (result.status !== 'complete') throw new Error('Expected a completed search');
  return result;
}

describe('SCRUM-186 move ordering', () => {
  it('orders captures by victim and attacker, ahead of quiet moves', () => {
    const position = parseFen('3k5/9/9/5c3/5P3/p8/R1cp5/1N7/9/4K4 w');
    const ordered = orderedLegalMoves(position).map(({ move }) => move);
    expect(ordered.slice(0, 2)).toEqual([
      { from: { file: 5, rank: 5 }, to: { file: 5, rank: 6 } },
      { from: { file: 0, rank: 3 }, to: { file: 2, rank: 3 } },
    ]);
    const all = [...legalMoves(position)].map(({ move }) => move);
    const isCapture = ({ to }: (typeof ordered)[number]) => getPiece(position.board, to) !== null;
    const captures = all.filter(isCapture);
    const quiet = all.filter((move) => !isCapture(move));
    expect(ordered.slice(0, captures.length)).toEqual(expect.arrayContaining(captures));
    expect(ordered.slice(captures.length)).toEqual(quiet);
  });
});

describe('SCRUM-186 alpha-beta search', () => {
  // A small position lets the reference score explore each reply without pruning.
  function exhaustiveScore(position: Position, depth: number): number {
    const moves = [...legalMoves(position)];
    if (moves.length === 0) throw new Error('Reference fixture reached a terminal node');
    if (depth === 0) return evaluatePosition(position.board, position.turn);
    return Math.max(...moves.map((move) => -exhaustiveScore(playMove(position, move), depth - 1)));
  }

  it.each(['w', 'b'])('matches exhaustive minimax at the Medium depth with %s to move', (turn) => {
    const position = parseFen(`3k5/9/9/9/6p2/2P6/9/9/9/4K4 ${turn}`);
    const before = structuredClone(position);
    const depth = AI_BUDGET.MEDIUM.maxPly;
    const { move, score } = completed(searchAlphaBeta(position));
    const candidate = [...legalMoves(position)].find(
      ({ move: { from, to } }) =>
        from.file === move?.from.file &&
        from.rank === move.from.rank &&
        to.file === move.to.file &&
        to.rank === move.to.rank,
    );
    if (!candidate) throw new Error('Expected an engine-legal move');

    expect(score).toBeCloseTo(exhaustiveScore(position, depth));
    expect(-exhaustiveScore(playMove(position, candidate), depth - 1)).toBeCloseTo(score);
    expect(position).toEqual(before);
  });

  it('sees a recapture at three ply that one ply ignores', () => {
    const position = parseFen('3k5/9/r8/9/r8/9/R1p6/9/9/4K4 w');
    const capture = { from: { file: 0, rank: 3 }, to: { file: 0, rank: 5 } };
    expect(completed(searchAlphaBeta(position, { maxPly: 1 })).move).toEqual(capture);
    expect(completed(searchAlphaBeta(position, { maxPly: 3 })).move).not.toEqual(capture);
  });

  it('recognizes a winning move on the last ply', () => {
    const position = parseFen('3k5/9/9/9/9/9/P8/r4r3/9/4K4 b');
    const result = completed(searchAlphaBeta(position, { maxPly: 1 }));
    expect(result).toMatchObject({
      move: { from: { file: 0, rank: 2 }, to: { file: 4, rank: 2 } },
    });
    const winningMove = [...legalMoves(position)].find(
      ({ move }) => move.from.file === 0 && move.from.rank === 2 && move.to.file === 4,
    );
    if (!winningMove) throw new Error('Expected the winning move in the fixture');
    expect(evaluateGameEnd(playMove(position, winningMove)).end?.winner).toBe('BLACK');
  });

  it.each([
    ['checkmate', '3k5/9/9/9/9/9/9/9/4rr3/4K4 w'],
    ['stalemate', '3k5/9/9/9/9/9/9/9/5r3/4K4 w'],
  ])('returns no move for %s', (_name, fen) => {
    const result = completed(searchAlphaBeta(parseFen(fen)));
    expect(result.move).toBeNull();
    expect(result.score).toBeLessThan(0);
  });

  it('discards an interrupted depth instead of publishing a partial result', () => {
    const position = parseFen('3k5/9/9/9/6p2/2P6/9/9/9/4K4 w');
    let checks = 0;
    expect(searchAlphaBeta(position, { maxPly: 3, shouldStop: () => ++checks > 8 })).toEqual({
      status: 'interrupted',
    });
  });

  it.each([0, 2.5, 6])('rejects the unsupported depth %s', (maxPly) => {
    const position = parseFen('3k5/9/9/9/6p2/2P6/9/9/9/4K4 w');
    expect(() => searchAlphaBeta(position, { maxPly })).toThrow(RangeError);
  });
});
