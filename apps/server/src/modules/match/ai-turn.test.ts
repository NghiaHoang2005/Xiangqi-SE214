import { createInitialPosition, parseFen, toFen } from '@xiangqi/rules';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { ErrorCode } from '@xiangqi/shared';
import type { Match, Move } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MatchService } from './match.service';
import { MatchRepository, type MoveDecision, type MoveSubmission } from './match.repository';
import { ClockService } from '../clock/clock.service';
import type { AiWorkerService } from '../ai/ai-worker.service';

const direct = <T>(work: () => Promise<T>) => work();
const aiMove = { from: { file: 0, rank: 6 }, to: { file: 0, rank: 5 } };
function aiFixture() {
  const clock = new ClockService();
  const position = createInitialPosition();
  position.turn = 'BLACK';
  let match = {
    matchId: randomUUID(),
    mode: 'PVE',
    status: 'IN_PROGRESS',
    version: 1,
    aiSide: 'BLACK',
    aiDifficulty: 'MEDIUM',
    turn: 'BLACK',
    snapshot: position,
    clocks: { redMs: 600000, blackMs: 600000, turnStartedAt: new Date().toISOString() },
    timeControl: { initialMinutes: 10, incrementSeconds: 0 },
  } as unknown as Match;
  let locked = false;
  const timeoutLocked = vi.fn(async (_tx: unknown, row: Match, now: Date) => {
    if (!clock.expired(row, now)) return null;
    match = {
      ...row,
      status: 'FINISHED',
      version: row.version + 1,
      winner: 'RED',
      endReason: 'TIMEOUT',
      endedAt: now,
    };
    return match;
  });
  const withLockedMatch = vi.fn(
    async (_id: string, work: (tx: unknown, match: Match) => Promise<unknown>) => {
      locked = true;
      try {
        return await work({}, structuredClone(match));
      } finally {
        locked = false;
      }
    },
  );
  const commitMove = vi.fn(
    async (
      _id: string,
      version: number,
      submission: MoveSubmission,
      decide: (row: Match, now: Date) => MoveDecision,
    ) => {
      const ended = await timeoutLocked({}, match, clock.now());
      if (ended)
        return { status: 'rejected', match, timedOut: true, code: ErrorCode.GAME_FINISHED };
      if (match.version !== version || match.status !== 'IN_PROGRESS')
        return { status: 'rejected', match, code: ErrorCode.STALE_STATE };
      const decision = decide(match, clock.now());
      if (decision.kind !== 'accept') return { status: 'rejected', match, code: decision.code };
      match = {
        ...match,
        version: version + 1,
        turn: decision.turn,
        snapshot: decision.snapshot,
        clocks: decision.clocks,
        ...(decision.end ? { status: 'FINISHED', ...decision.end, endedAt: clock.now() } : {}),
      } as Match;
      const move = {
        ...submission,
        matchId: match.matchId,
        ply: 2,
        version: match.version,
        fromSquare: submission.from,
        toSquare: submission.to,
        fen: toFen(decision.snapshot as unknown as typeof position),
        clockAfter: decision.clocks,
        capture: decision.capture,
        checkState: decision.checkState,
        stateHash: decision.stateHash,
        createdAt: clock.now(),
      } as unknown as Move;
      return { status: 'accepted', match, move, replayed: false };
    },
  );
  const chooseMove = vi.fn(async () => {
    expect(locked).toBe(false);
    return { move: aiMove };
  });
  const service = new MatchService(
    { withLockedMatch, timeoutLocked, commitMove } as unknown as MatchRepository,
    clock,
    { chooseMove, onModuleDestroy: vi.fn() } as unknown as AiWorkerService,
  );
  const emit = vi.fn();
  const run = () => service.startAITurn(match.matchId, 1, direct, emit);
  return {
    service,
    run,
    emit,
    chooseMove,
    commitMove,
    get: () => match,
    change: (patch: Partial<Match>) => {
      match = { ...match, ...patch };
    },
  };
}

describe('AI turn orchestration', () => {
  it('publishes a terminal AI move before GameEnded and never repeats it', async () => {
    const f = aiFixture();
    f.change({ snapshot: parseFen('3k5/8R/9/9/8r/9/9/3r1r3/r8/4K4 b') as never });
    f.chooseMove.mockResolvedValue({
      move: { from: { file: 8, rank: 5 }, to: { file: 4, rank: 5 } },
    });
    await f.run();
    await f.run();
    expect(f.emit.mock.calls.map(([event]) => event)).toEqual([
      'AIThinking',
      'MoveAccepted',
      'GameEnded',
    ]);
    expect(f.get()).toMatchObject({ status: 'FINISHED', endReason: 'CHECKMATE', version: 2 });
  });

  it('allows another match to proceed while one search is blocked', async () => {
    const f = aiFixture();
    const g = aiFixture();
    let release!: () => void;
    f.chooseMove.mockImplementationOnce(async () => {
      await new Promise<void>((r) => {
        release = r;
      });
      return { move: aiMove };
    });
    const pending = f.run();
    await vi.waitFor(() => expect(f.chooseMove).toHaveBeenCalled());
    await g.run();
    expect(g.get().version).toBe(2);
    release();
    await pending;
  });
  it('smokes the production worker through orchestration on representative positions and levels', async () => {
    const requireBuilt = createRequire(resolve(process.cwd(), 'package.json'));
    const BuiltWorker = (
      requireBuilt('./dist/modules/ai/ai-worker.service.js') as {
        AiWorkerService: new () => AiWorkerService;
      }
    ).AiWorkerService;
    const worker = new BuiltWorker();
    try {
      for (const [name, position] of [
        ['opening', createInitialPosition()],
        ['midgame', parseFen('3k5/9/r8/9/r8/9/R1p6/9/9/4K4 w')],
        ['endgame', parseFen('3k5/9/9/9/6p2/2P6/9/9/9/4K4 w')],
      ] as const) {
        for (const difficulty of ['EASY', 'MEDIUM', 'HARD'] as const) {
          const durations: number[] = [];
          for (let sample = 0; sample < 5; sample++) {
            const f = aiFixture();
            f.change({
              snapshot: position as never,
              turn: 'RED',
              aiSide: 'RED',
              aiDifficulty: difficulty,
            });
            f.chooseMove.mockImplementation(() => worker.chooseMove(position, difficulty) as never);
            const start = performance.now();
            await f.run();
            durations.push(performance.now() - start);
            expect(f.get().version).toBe(2);
            expect(f.emit.mock.calls.at(-1)?.[0]).toBe('MoveAccepted');
          }
          console.info(
            `AI orchestration smoke (in-memory repository, not PostgreSQL/network): ${name} ${difficulty} n=5 min=${Math.min(...durations).toFixed(1)}ms max=${Math.max(...durations).toFixed(1)}ms`,
          );
        }
      }
    } finally {
      await worker.onModuleDestroy();
    }
  }, 90000);
  it('deduplicates concurrent triggers and commits one authoritative AI move', async () => {
    const f = aiFixture();
    await Promise.all([f.run(), f.run(), f.run()]);
    expect(f.chooseMove).toHaveBeenCalledTimes(1);
    expect(f.commitMove).toHaveBeenCalledTimes(1);
    expect(f.commitMove.mock.calls[0][2]).toMatchObject({ actorType: 'AI', guestId: null });
    expect(f.emit.mock.calls.map(([event]) => event)).toEqual(['AIThinking', 'MoveAccepted']);
    expect(f.get()).toMatchObject({ version: 2, turn: 'RED' });
    await f.run();
    expect(f.chooseMove).toHaveBeenCalledTimes(1);
  });
  it.each([
    { mode: 'PVP' },
    { mode: 'RANKED' },
    { status: 'FINISHED' },
    { turn: 'RED' },
    { version: 2 },
  ])('skips ineligible state %j', async (patch) => {
    const f = aiFixture();
    f.change(patch as Partial<Match>);
    await f.run();
    expect(f.chooseMove).not.toHaveBeenCalled();
  });
  it('retries only search and announces attempts 1 and 2', async () => {
    const f = aiFixture();
    f.chooseMove.mockRejectedValueOnce(new Error('AI_BUSY'));
    await f.run();
    expect(f.chooseMove).toHaveBeenCalledTimes(2);
    expect(f.commitMove).toHaveBeenCalledTimes(1);
    expect(f.emit.mock.calls.slice(0, 2).map(([, p]) => p.attempt)).toEqual([1, 2]);
  });
  it.each(['AI_BUSY', 'AI_WATCHDOG_TIMEOUT', 'AI_UNAVAILABLE', 'null', 'illegal'])(
    'ends thinking after two search failures: %s',
    async (reason) => {
      const f = aiFixture();
      if (reason === 'null') f.chooseMove.mockResolvedValue({ move: null } as never);
      else if (reason === 'illegal')
        f.chooseMove.mockResolvedValue({
          move: { from: { file: 0, rank: 0 }, to: { file: 0, rank: 1 } },
        });
      else f.chooseMove.mockRejectedValue(new Error(reason));
      await f.run();
      expect(f.chooseMove).toHaveBeenCalledTimes(2);
      expect(f.commitMove).not.toHaveBeenCalled();
      expect(f.emit.mock.calls.at(-1)).toEqual([
        'AIError',
        expect.objectContaining({ retryable: true, reasonCode: 'AI_UNAVAILABLE', version: 1 }),
      ]);
      expect(f.get()).toMatchObject({ status: 'IN_PROGRESS', version: 1 });
    },
  );
  it.each(['version', 'finished', 'timeout'])('discards result after %s race', async (race) => {
    const f = aiFixture();
    f.chooseMove.mockImplementationOnce(async () => {
      if (race === 'version') f.change({ version: 3 });
      if (race === 'finished') f.change({ status: 'FINISHED' });
      if (race === 'timeout')
        f.change({ clocks: { redMs: 1000, blackMs: 0, turnStartedAt: new Date().toISOString() } });
      return { move: aiMove };
    });
    const ended = vi.fn();
    f.service.endEvents.on('ended', ended);
    await f.run();
    expect(f.emit.mock.calls.map(([event]) => event)).not.toContain('MoveAccepted');
    if (race === 'timeout') expect(ended).toHaveBeenCalledTimes(1);
  });
  it('checks version before retry', async () => {
    const f = aiFixture();
    f.chooseMove.mockImplementationOnce(async () => {
      f.change({ version: 3 });
      throw new Error('crash');
    });
    await f.run();
    expect(f.chooseMove).toHaveBeenCalledTimes(1);
  });
  it('never retries ambiguous commit or delivery failures', async () => {
    const f = aiFixture();
    f.commitMove.mockRejectedValue(new Error('connection lost'));
    await f.run();
    expect(f.commitMove).toHaveBeenCalledTimes(1);
    expect(f.chooseMove).toHaveBeenCalledTimes(1);
    expect(f.emit.mock.calls.at(-1)?.[0]).toBe('AIError');
    const g = aiFixture();
    g.emit.mockImplementation(() => {
      throw new Error('adapter');
    });
    await g.run();
    expect(g.commitMove).toHaveBeenCalledTimes(1);
    expect(g.get().version).toBe(2);
  });

  it('does not resubmit when a commit succeeded before its response was lost', async () => {
    const f = aiFixture();
    const persist = f.commitMove.getMockImplementation()!;
    f.commitMove.mockImplementation(async (...args) => {
      await persist(...args);
      throw new Error('transaction response lost after commit');
    });
    await f.run();
    await f.run();
    expect(f.get().version).toBe(2);
    expect(f.chooseMove).toHaveBeenCalledTimes(1);
    expect(f.commitMove).toHaveBeenCalledTimes(1);
    expect(f.emit.mock.calls.map(([event]) => event)).toEqual(['AIThinking']);
  });
  it('stops new work and discards in-flight results on shutdown', async () => {
    const f = aiFixture();
    let release!: () => void;
    f.chooseMove.mockImplementationOnce(async () => {
      await new Promise<void>((r) => {
        release = r;
      });
      return { move: aiMove };
    });
    const pending = f.run();
    await vi.waitFor(() => expect(f.chooseMove).toHaveBeenCalled());
    const stopped = f.service.onModuleDestroy();
    release();
    await Promise.all([pending, stopped]);
    await f.run();
    expect(f.commitMove).not.toHaveBeenCalled();
    expect(f.chooseMove).toHaveBeenCalledTimes(1);
  });
});
