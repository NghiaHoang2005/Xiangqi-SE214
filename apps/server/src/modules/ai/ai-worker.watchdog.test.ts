import { createInitialPosition } from '@xiangqi/rules';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ script: '' }));
vi.mock('node:worker_threads', async (importOriginal) => {
  const native = await importOriginal<typeof import('node:worker_threads')>();
  return {
    Worker: class extends native.Worker {
      constructor() {
        super(fixture.script, { eval: true });
      }
    },
  };
});
import { AiWorkerService } from './ai-worker.service';

describe('native worker failure containment', () => {
  const services: AiWorkerService[] = [];
  afterEach(async () => {
    await Promise.all(services.splice(0).map((s) => s.onModuleDestroy()));
  });

  it('terminates non-cooperative CPU work and releases both admission slots', async () => {
    fixture.script = 'while (true) {}';
    const service = new AiWorkerService();
    services.push(service);
    await expect(service.chooseMove(createInitialPosition(), 'HARD')).rejects.toThrow(
      'AI_WATCHDOG_TIMEOUT',
    );
    fixture.script = 'process.exit(0)';
    // A normal exit without a result is still an error; capacity is available again.
    const first = service.chooseMove(createInitialPosition(), 'EASY');
    const second = service.chooseMove(createInitialPosition(), 'EASY');
    await Promise.all([
      expect(first).rejects.toThrow('AI_WORKER_EXIT:0'),
      expect(second).rejects.toThrow('AI_WORKER_EXIT:0'),
    ]);
  }, 15_000);
});
