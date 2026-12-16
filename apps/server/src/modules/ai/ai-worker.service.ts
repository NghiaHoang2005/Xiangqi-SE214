import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { Position } from '@xiangqi/rules';
import { AI_BUDGET, type AiDifficulty } from '@xiangqi/shared';
import type { WorkerSearchResult } from './worker-search';

export const AI_WORKER_LIMIT = 2;
const WATCHDOG_GRACE_MS = 500;
const UNBUDGETED_WATCHDOG_MS = 30_000;

function isResult(value: unknown, maxDepth: number): value is WorkerSearchResult {
  if (!value || typeof value !== 'object') return false;
  const r = value as WorkerSearchResult;
  const square = (s: { file: number; rank: number }) =>
    s &&
    Number.isInteger(s.file) &&
    s.file >= 0 &&
    s.file < 9 &&
    Number.isInteger(s.rank) &&
    s.rank >= 0 &&
    s.rank < 10;
  return (
    Number.isInteger(r.completedDepth) &&
    r.completedDepth >= 0 &&
    r.completedDepth <= maxDepth &&
    Number.isFinite(r.elapsedMs) &&
    r.elapsedMs >= 0 &&
    (r.source === 'no-legal-move'
      ? r.move === null && r.completedDepth === 0
      : (r.source === 'fallback'
          ? r.completedDepth === 0
          : r.source === 'search' && r.completedDepth > 0) &&
        !!r.move &&
        square(r.move.from) &&
        square(r.move.to))
  );
}

@Injectable()
export class AiWorkerService implements OnModuleDestroy {
  private readonly active = new Map<Worker, () => void>();
  private closed = false;

  /** No queue: excess requests fail immediately instead of consuming their deadline waiting. */
  async chooseMove(position: Position, difficulty: AiDifficulty): Promise<WorkerSearchResult> {
    const startedAt = performance.now();
    if (this.closed) throw new Error('AI_SHUTDOWN');
    if (this.active.size >= AI_WORKER_LIMIT) throw new Error('AI_BUSY');
    if (!Object.hasOwn(AI_BUDGET, difficulty)) throw new Error('AI_INVALID_DIFFICULTY');
    const budget = AI_BUDGET[difficulty];
    // Node structured-clones workerData synchronously, isolating the caller's position.
    const worker = new Worker(join(__dirname, 'ai.worker.js'), {
      workerData: { position, difficulty, startedAt },
    });
    return new Promise<WorkerSearchResult>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, result?: WorkerSearchResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.removeListener('message', onMessage);
        worker.removeListener('exit', onExit);
        // Keep the error listener until termination has completed.
        const complete = (terminationError?: Error) => {
          worker.removeListener('error', onError);
          this.active.delete(worker);
          if (error || terminationError) reject(error ?? terminationError);
          else resolve(result!);
        };
        void worker.terminate().then(
          () => complete(),
          (error: Error) => complete(error),
        );
      };
      const onMessage = (value: unknown) => {
        if (!isResult(value, budget.maxPly)) return finish(new Error('AI_INVALID_RESULT'));
        if (
          budget.maxMs !== undefined &&
          (value.elapsedMs > budget.maxMs + WATCHDOG_GRACE_MS ||
            performance.now() - startedAt > budget.maxMs + WATCHDOG_GRACE_MS)
        ) {
          return finish(new Error('AI_WATCHDOG_TIMEOUT'));
        }
        finish(undefined, value);
      };
      const onError = (error: Error) => finish(error);
      const onExit = (code: number) => finish(new Error(`AI_WORKER_EXIT:${code}`));
      const remaining =
        budget.maxMs === undefined
          ? UNBUDGETED_WATCHDOG_MS
          : Math.max(0, startedAt + budget.maxMs + WATCHDOG_GRACE_MS - performance.now());
      const timer = setTimeout(() => finish(new Error('AI_WATCHDOG_TIMEOUT')), remaining);
      this.active.set(worker, () => finish(new Error('AI_SHUTDOWN')));
      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.on('exit', onExit);
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    const workers = [...this.active.keys()];
    for (const cancel of this.active.values()) cancel();
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
}
