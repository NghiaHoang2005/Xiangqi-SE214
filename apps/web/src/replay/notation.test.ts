import { INITIAL_FEN, getPiece, parseFen } from '@xiangqi/rules';
import { describe, expect, it } from 'vitest';
import { moveNotation, replayBoards } from './notation';

const start = parseFen(INITIAL_FEN).board;
const sq = (file: number, rank: number) => ({ file, rank });

describe('moveNotation', () => {
  it('writes the classic openings like a Vietnamese score sheet', () => {
    // Red cannon from file 2 (counted from Red's right) to the centre.
    expect(moveNotation(start, { from: sq(7, 2), to: sq(4, 2) })).toEqual({
      short: 'P2–5',
      long: 'Pháo 2 bình 5',
    });
    // Red horse 2 forward to file 3: diagonal pieces name the target file.
    expect(moveNotation(start, { from: sq(7, 0), to: sq(6, 2) }).short).toBe('M2.3');
    // Black horse: files count from Black's right, forward is down the board.
    expect(moveNotation(start, { from: sq(7, 9), to: sq(6, 7) })).toEqual({
      short: 'M8.7',
      long: 'Mã 8 tiến 7',
    });
    // Red chariot one step forward: straight pieces name the distance.
    expect(moveNotation(start, { from: sq(0, 0), to: sq(0, 1) }).short).toBe('X9.1');
  });

  it('writes retreats and tells two pieces on one file apart', () => {
    const boards = replayBoards(INITIAL_FEN, [
      { from: sq(0, 0), to: sq(0, 2) }, // X9.2
      { from: sq(0, 9), to: sq(0, 8) },
    ]);
    expect(moveNotation(boards[2]!, { from: sq(0, 2), to: sq(0, 1) }).short).toBe('X9/1');
    // Two red soldiers on one file: the front one is "t" (trước), the back one "s" (sau).
    const two = parseFen('4k4/9/9/9/2P6/2P6/9/9/9/4K4 w').board;
    expect(moveNotation(two, { from: sq(2, 5), to: sq(1, 5) })).toEqual({
      short: 'Bt–8',
      long: 'Binh trước bình 8',
    });
    expect(moveNotation(two, { from: sq(2, 4), to: sq(2, 5) }).long).toBe('Binh sau tiến 1');
  });

  it('rebuilds every position from the move list', () => {
    const boards = replayBoards(INITIAL_FEN, [
      { from: sq(7, 2), to: sq(4, 2) },
      { from: sq(7, 9), to: sq(6, 7) },
    ]);
    expect(boards).toHaveLength(3);
    expect(getPiece(boards[0]!, sq(7, 2))?.type).toBe('CANNON');
    expect(getPiece(boards[1]!, sq(4, 2))?.type).toBe('CANNON');
    expect(getPiece(boards[1]!, sq(7, 2))).toBeNull();
    expect(getPiece(boards[2]!, sq(6, 7))?.type).toBe('HORSE');
  });
});
