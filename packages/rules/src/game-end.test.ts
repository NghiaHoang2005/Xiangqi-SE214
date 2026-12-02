import type { Side } from '@xiangqi/shared';
import { describe, expect, it } from 'vitest';
import { evaluateGameEnd } from './game-end';
import { createInitialPosition } from './initial-position';
import { generateLegalMoves } from './legal-moves';
import { EMPTY_BOARD, setPiece } from './position';

describe('evaluateGameEnd', () => {
  it('keeps a position with legal moves and no check in progress', () => {
    expect(evaluateGameEnd(createInitialPosition())).toEqual({ checkState: 'NONE', end: null });
  });

  describe.each(['RED', 'BLACK'] as const)('with %s to move', (turn) => {
    const opponent: Side = turn === 'RED' ? 'BLACK' : 'RED';
    const square = (file: number, rank: number) => ({
      file,
      rank: turn === 'RED' ? rank : 9 - rank,
    });

    // Attack all three exits of the general at (4, 0) without attacking the general itself.
    const stalemate = () => {
      let board = setPiece(EMPTY_BOARD, square(4, 0), { type: 'GENERAL', side: turn });
      board = setPiece(board, square(3, 9), { type: 'GENERAL', side: opponent });
      for (const [file, rank] of [
        [3, 2],
        [5, 2],
        [0, 1],
      ]) {
        board = setPiece(board, square(file, rank), { type: 'CHARIOT', side: opponent });
      }
      return board;
    };

    const checkmate = () =>
      setPiece(stalemate(), square(4, 5), { type: 'CHARIOT', side: opponent });

    it('keeps a checked position in progress if another piece can block the check', () => {
      const board = setPiece(checkmate(), square(0, 3), { type: 'CHARIOT', side: turn });
      expect(generateLegalMoves(board, square(4, 0))).toEqual([]);
      expect(generateLegalMoves(board, square(0, 3))).toContainEqual(square(4, 3));
      expect(evaluateGameEnd({ board, turn })).toEqual({ checkState: 'CHECK', end: null });
    });

    it('awards checkmate to the opponent when the checked side has no legal move', () => {
      expect(evaluateGameEnd({ board: checkmate(), turn })).toEqual({
        checkState: 'CHECKMATE',
        end: { winner: opponent, endReason: 'CHECKMATE' },
      });
    });

    it('awards stalemate to the opponent when the side cannot move and is safe', () => {
      expect(evaluateGameEnd({ board: stalemate(), turn })).toEqual({
        checkState: 'STALEMATE',
        end: { winner: opponent, endReason: 'STALEMATE' },
      });
    });
  });
});
