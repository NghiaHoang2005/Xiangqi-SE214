import { Injectable } from '@nestjs/common';
import { evaluateGameEnd, generateLegalMoves, setPiece, type Position } from '@xiangqi/rules';
import { indexToSquare, type Square } from '@xiangqi/shared';
import { evaluatePosition } from './evaluation';

export interface AiMove {
  from: Square;
  to: Square;
}

@Injectable()
export class AiService {
  /** Score the positions after one legal move for Position.turn (CFG-14). */
  chooseEasyMove({ board, turn }: Position): AiMove | null {
    const opponent = turn === 'RED' ? 'BLACK' : 'RED';
    let bestMove: AiMove | null = null;
    let bestScore = -Infinity;

    for (const [index, piece] of board.entries()) {
      if (piece?.side !== turn) continue;
      const from = indexToSquare(index);
      for (const to of generateLegalMoves(board, from)) {
        const next = setPiece(setPiece(board, from, null), to, piece);
        // An immediate win takes priority over the static score. Opponent replies are not scored.
        if (evaluateGameEnd({ board: next, turn: opponent }).end?.winner === turn) {
          return { from, to };
        }

        const score = evaluatePosition(next, turn);
        if (score > bestScore) {
          bestScore = score;
          bestMove = { from, to };
        }
      }
    }

    return bestMove;
  }
}
