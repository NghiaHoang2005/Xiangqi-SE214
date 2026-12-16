import { performance } from 'node:perf_hooks';
import type { Position } from '@xiangqi/rules';
import { AI_BUDGET, type AiDifficulty } from '@xiangqi/shared';
import { searchAlphaBeta } from './alpha-beta';
import { chooseEasyMove } from './easy';
import { legalMoves, type AiMove } from './moves';

export interface SearchRequest {
  position: Position;
  difficulty: AiDifficulty;
  startedAt: number;
}

export interface WorkerSearchResult {
  move: AiMove | null;
  completedDepth: number;
  elapsedMs: number;
  source: 'search' | 'fallback' | 'no-legal-move';
}

/** All CPU work, including fallback preparation, belongs to the worker. */
export function runWorkerSearch(
  { position, difficulty, startedAt }: SearchRequest,
  now = () => performance.now(),
  search = searchAlphaBeta,
): WorkerSearchResult {
  const budget = AI_BUDGET[difficulty];
  const deadline = budget.maxMs === undefined ? Infinity : startedAt + budget.maxMs;
  const shouldStop = () => now() >= deadline;
  const finish = (
    move: AiMove | null,
    completedDepth: number,
    source: WorkerSearchResult['source'],
  ) => ({ move, completedDepth, source, elapsedMs: now() - startedAt });
  if (shouldStop()) throw new Error('AI_DEADLINE_EXCEEDED');
  const first = legalMoves(position).next();
  // Never publish a fallback prepared outside the budget.
  if (shouldStop()) throw new Error('AI_DEADLINE_EXCEEDED');
  if (first.done) return finish(null, 0, 'no-legal-move');
  if (difficulty === 'EASY') return finish(chooseEasyMove(position), 1, 'search');
  let best = finish(first.value.move, 0, 'fallback');
  const initialDepth = difficulty === 'HARD' ? 1 : budget.maxPly;
  for (let depth = initialDepth; depth <= budget.maxPly; depth++) {
    if (shouldStop()) break;
    const result = search(position, { maxPly: depth, shouldStop });
    if (result.status === 'interrupted') break;
    best = finish(result.move, depth, 'search');
  }
  return { ...best, elapsedMs: now() - startedAt };
}
