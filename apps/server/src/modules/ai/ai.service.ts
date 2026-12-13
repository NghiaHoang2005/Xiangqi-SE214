import { Injectable } from '@nestjs/common';
import { evaluateGameEnd, type Position } from '@xiangqi/rules';
import { evaluatePosition } from './evaluation';
import { legalMoves, playMove, type AiMove } from './moves';

export type { AiMove } from './moves';

@Injectable()
export class AiService {
  /** Score the positions after one legal move for Position.turn (CFG-14). */
  chooseEasyMove(position: Position): AiMove | null {
    let bestMove: AiMove | null = null;
    let bestScore = -Infinity;

    for (const candidate of legalMoves(position)) {
      const next = playMove(position, candidate);
      // An immediate win takes priority over the static score. Opponent replies are not scored.
      if (evaluateGameEnd(next).end?.winner === position.turn) return candidate.move;

      const score = evaluatePosition(next.board, position.turn);
      if (score > bestScore) {
        bestScore = score;
        bestMove = candidate.move;
      }
    }

    return bestMove;
  }
}
