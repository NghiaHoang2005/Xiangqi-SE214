import { evaluateGameEnd, type Position } from '@xiangqi/rules';
import { evaluatePosition } from './evaluation';
import { legalMoves, playMove, type AiMove } from './moves';

/** Existing one-ply Easy search, shared with the worker without loading NestJS. */
export function chooseEasyMove(position: Position): AiMove | null {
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
