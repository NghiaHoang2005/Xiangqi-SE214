import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createInitialPosition, parseFen } from '@xiangqi/rules';
import { describe, expect, it } from 'vitest';
import type { AiWorkerService } from './ai-worker.service';
import { AiService } from './ai.service';
import { legalMoves } from './moves';

// Exercise precisely the JavaScript entry point shipped by Nest/Docker. Build first.
const requireBuilt = createRequire(resolve(process.cwd(), 'package.json'));
const BuiltService = (
  requireBuilt('./dist/modules/ai/ai-worker.service.js') as {
    AiWorkerService: new () => AiWorkerService;
  }
).AiWorkerService;

describe('production AI worker', () => {
  it('runs CPU search off the event loop and preserves a snapshot of the input', async () => {
    const service = new BuiltService();
    const position = createInitialPosition();
    const before = structuredClone(position);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    try {
      const pending = service.chooseMove(position, 'HARD');
      const result = await pending;
      expect(result.completedDepth).toBeLessThanOrEqual(5);
      expect([...legalMoves(before)].map(({ move }) => move)).toContainEqual(result.move);
      expect(position).toEqual(before);
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(timer);
      await service.onModuleDestroy();
    }
  }, 15_000);

  it('matches Easy, completes Medium, distinguishes no legal moves and snapshots caller data', async () => {
    const service = new BuiltService();
    const position = parseFen('3k5/9/9/9/6p2/2P6/9/9/9/4K4 w');
    const original = structuredClone(position);
    try {
      const pending = service.chooseMove(position, 'EASY');
      position.board.fill(null);
      expect((await pending).move).toEqual(new AiService().chooseEasyMove(original));
      expect(await service.chooseMove(original, 'MEDIUM')).toMatchObject({ completedDepth: 3 });
      expect(
        await service.chooseMove(parseFen('3k5/9/9/9/9/9/9/9/5r3/4K4 w'), 'HARD'),
      ).toMatchObject({ move: null, source: 'no-legal-move' });
    } finally {
      await service.onModuleDestroy();
    }
  }, 15_000);

  it('rejects a real worker crash and terminates in-flight workers on shutdown', async () => {
    const service = new BuiltService();
    await expect(
      service.chooseMove({ board: null, turn: 'RED' } as never, 'EASY'),
    ).rejects.toThrow();
    const first = service.chooseMove(createInitialPosition(), 'HARD');
    const second = service.chooseMove(createInitialPosition(), 'HARD');
    await expect(service.chooseMove(createInitialPosition(), 'HARD')).rejects.toThrow('AI_BUSY');
    const rejected = Promise.all([
      expect(first).rejects.toThrow('AI_SHUTDOWN'),
      expect(second).rejects.toThrow('AI_SHUTDOWN'),
    ]);
    await service.onModuleDestroy();
    await rejected;
  }, 15_000);
});
