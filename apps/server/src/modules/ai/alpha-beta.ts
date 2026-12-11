import type { Position } from '@xiangqi/rules';
import { AI_BUDGET } from '@xiangqi/shared';
import { evaluatePosition } from './evaluation';
import { legalMoves, orderedLegalMoves, playMove, type AiMove } from './moves';

const WIN_SCORE = 1_000_000;

interface SearchOptions {
  /** Fixed depth for this search pass. Defaults to the Medium budget (CFG-14). */
  maxPly?: number;
  /** Check a deadline or cancellation flag from the thread running this search. */
  shouldStop?: () => boolean;
}

interface ScoredMove {
  move: AiMove | null;
  score: number;
}

export type AlphaBetaResult = ({ status: 'complete' } & ScoredMove) | { status: 'interrupted' };

/**
 * Run one CPU-bound alpha-beta pass for the side to move. Request handlers should call it
 * from a worker. An interrupted pass leaves the caller free to keep its last complete result.
 */
export function searchAlphaBeta(
  position: Position,
  { maxPly = AI_BUDGET.MEDIUM.maxPly, shouldStop }: SearchOptions = {},
): AlphaBetaResult {
  const maxSupportedPly = AI_BUDGET.HARD.maxPly;
  if (!Number.isSafeInteger(maxPly) || maxPly < 1 || maxPly > maxSupportedPly) {
    throw new RangeError(`maxPly must be an integer between 1 and ${maxSupportedPly}`);
  }
  const result = negamax(position, maxPly, 0, -Infinity, Infinity, shouldStop);
  return result ? { status: 'complete', ...result } : { status: 'interrupted' };
}

function negamax(
  position: Position,
  depth: number,
  ply: number,
  alpha: number,
  beta: number,
  shouldStop: SearchOptions['shouldStop'],
): ScoredMove | undefined {
  if (shouldStop?.()) return undefined;

  // With either checkmate or stalemate the side to move loses. Use the distance
  // from the root to reward quicker wins and to delay unavoidable losses.
  const loss = -WIN_SCORE + ply;
  if (depth === 0) {
    const hasMove = !legalMoves(position).next().done;
    const score = hasMove ? evaluatePosition(position.board, position.turn) : loss;
    return shouldStop?.() ? undefined : { move: null, score };
  }

  const moves = orderedLegalMoves(position);
  if (shouldStop?.()) return undefined;
  if (moves.length === 0) return { move: null, score: loss };

  let bestScore = -Infinity;
  let bestMove: AiMove | null = null;
  for (const candidate of moves) {
    const reply = negamax(
      playMove(position, candidate),
      depth - 1,
      ply + 1,
      -beta,
      -alpha,
      shouldStop,
    );
    if (!reply) return undefined;

    const score = -reply.score;
    if (score > bestScore) {
      bestScore = score;
      bestMove = candidate.move;
    }
    if (bestScore >= beta) break;
    alpha = Math.max(alpha, bestScore);
  }

  return shouldStop?.() ? undefined : { move: bestMove, score: bestScore };
}
