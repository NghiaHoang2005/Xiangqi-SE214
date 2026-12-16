import { EventEmitter } from 'node:events';
import { createInitialPosition } from '@xiangqi/rules';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ workers: [] as EventEmitter[] }));
vi.mock('node:worker_threads', () => ({
  Worker: class extends EventEmitter {
    terminate = vi.fn(async () => 0);
    constructor() {
      super();
      state.workers.push(this);
    }
  },
}));
import { AiWorkerService } from './ai-worker.service';

const result = {
  move: { from: { file: 0, rank: 0 }, to: { file: 0, rank: 1 } },
  completedDepth: 1,
  elapsedMs: 5,
  source: 'search',
};

describe('AI worker lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers();
    state.workers.length = 0;
  });

  it('settles once, ignores late messages, cleans listeners, and reuses capacity', async () => {
    const service = new AiWorkerService();
    const task = service.chooseMove(createInitialPosition(), 'HARD');
    const worker = state.workers[0];
    worker.emit('message', result);
    worker.emit('message', { broken: true });
    worker.emit('error', new Error('late error'));
    await expect(task).resolves.toEqual(result);
    expect(worker.eventNames()).toEqual([]);
    await service.onModuleDestroy();
    await expect(service.chooseMove(createInitialPosition(), 'EASY')).rejects.toThrow(
      'AI_SHUTDOWN',
    );
  });

  it.each(['error', 'exit', 'message', 'timeout'])(
    'rejects and cleans up after %s',
    async (event) => {
      vi.useFakeTimers();
      const service = new AiWorkerService();
      const task = service.chooseMove(createInitialPosition(), 'HARD');
      const assertion = expect(task).rejects.toThrow();
      const worker = state.workers[0];
      if (event === 'timeout') await vi.advanceTimersByTimeAsync(1600);
      else worker.emit(event, event === 'error' ? new Error('crash') : event === 'exit' ? 1 : {});
      await assertion;
      expect(worker.eventNames()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      await service.onModuleDestroy();
    },
  );

  it('has no queue, isolates concurrent results, and rejects pending work on shutdown', async () => {
    const service = new AiWorkerService();
    const first = service.chooseMove(createInitialPosition(), 'HARD');
    const second = service.chooseMove(createInitialPosition(), 'MEDIUM');
    await expect(service.chooseMove(createInitialPosition(), 'EASY')).rejects.toThrow('AI_BUSY');
    state.workers[1].emit('message', { ...result, completedDepth: 3 });
    await expect(second).resolves.toMatchObject({ completedDepth: 3 });
    const pending = expect(first).rejects.toThrow('AI_SHUTDOWN');
    await service.onModuleDestroy();
    await pending;
    expect(state.workers.every((w) => w.eventNames().length === 0)).toBe(true);
  });
});
