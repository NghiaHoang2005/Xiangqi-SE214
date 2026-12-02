import { indexToSquare, type CheckState, type MatchResult } from '@xiangqi/shared';
import { isInCheck } from './check';
import { generateLegalMoves } from './legal-moves';
import type { Position } from './position';

export type GameEndEvaluation =
  | { checkState: Extract<CheckState, 'NONE' | 'CHECK'>; end: null }
  | { checkState: Extract<CheckState, 'CHECKMATE' | 'STALEMATE'>; end: MatchResult };

/** Evaluate the side to move after a legal move. Stalemate is a loss in Xiangqi. */
export function evaluateGameEnd({ board, turn }: Position): GameEndEvaluation {
  const inCheck = isInCheck(board, turn);
  const canMove = board.some(
    (piece, index) =>
      piece?.side === turn && generateLegalMoves(board, indexToSquare(index)).length > 0,
  );

  if (canMove) return { checkState: inCheck ? 'CHECK' : 'NONE', end: null };

  const checkState = inCheck ? 'CHECKMATE' : 'STALEMATE';
  return {
    checkState,
    end: { winner: turn === 'RED' ? 'BLACK' : 'RED', endReason: checkState },
  };
}
