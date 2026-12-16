import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { createInitialPosition, parseFen, generateLegalMoves } from '@xiangqi/rules';

const require = createRequire(import.meta.url);
const { AiWorkerService } = require('../dist/modules/ai/ai-worker.service.js');
const service = new AiWorkerService();
console.log(`Runtime: ${process.version}`);
try {
  for (const [name, position] of [
    ['opening', createInitialPosition()],
    ['midgame', parseFen('3k5/9/r8/9/r8/9/R1p6/9/9/4K4 w')],
    ['endgame', parseFen('3k5/9/9/9/6p2/2P6/9/9/9/4K4 w')],
  ]) {
    for (const difficulty of ['MEDIUM', 'HARD']) {
      const before = structuredClone(position);
      const start = performance.now();
      const result = await service.chooseMove(position, difficulty);
      assert.deepEqual(position, before);
      assert.ok(result.move);
      assert.ok(
        generateLegalMoves(position.board, result.move.from).some(
          (to) => to.file === result.move.to.file && to.rank === result.move.to.rank,
        ),
      );
      console.log(
        JSON.stringify({
          name,
          difficulty,
          ...result,
          wallMs: Math.round(performance.now() - start),
        }),
      );
    }
  }
} finally {
  await service.onModuleDestroy();
}
