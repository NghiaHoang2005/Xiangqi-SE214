import { INITIAL_FEN } from '@xiangqi/rules';
import type { AiDifficulty, Side } from '@xiangqi/shared';
import { describe, expect, it, vi } from 'vitest';
import type { Services } from '../types';
import {
  createMemoryBus,
  createMemoryStorage,
  createMockServices,
  MOCK_AI_FAIL_NEXT_TURN_KEY,
  storeAIMatch,
  type MockEvent,
} from '.';

const RED_CANNON = { file: 1, rank: 2 };
const CENTRE = { file: 4, rank: 2 };

async function aiMatch(humanSide: Side = 'RED', difficulty: AiDifficulty = 'MEDIUM') {
  const shared = createMemoryStorage();
  const bus = createMemoryBus<MockEvent>();
  const human: Services = createMockServices({
    latencyMs: 0,
    aiThinkMs: 0,
    sessionStorage: createMemoryStorage(),
    sharedStorage: shared,
    bus,
  });
  const guest = await human.session.bootstrap();
  const matchId = crypto.randomUUID();
  await storeAIMatch(shared, {
    matchId,
    human: { guestId: guest.guestId, nickname: guest.nickname },
    humanSide,
    difficulty,
    timeControl: { initialMinutes: 10, incrementSeconds: 0 },
    at: Date.now(),
  });
  const events: MockEvent[] = [];
  bus.subscribe((event) => events.push(event));
  const types = () => events.map((e) => e.type);
  return { shared, human, matchId, events, types };
}

describe('mock AI turn (US-34)', () => {
  it('plays the AI turn in a match made by CreateAIMatch', async () => {
    const bus = createMemoryBus<MockEvent>();
    const human = createMockServices({
      latencyMs: 0,
      aiThinkMs: 0,
      sessionStorage: createMemoryStorage(),
      sharedStorage: createMemoryStorage(),
      bus,
    });
    await human.session.bootstrap();
    const events: MockEvent[] = [];
    bus.subscribe((event) => events.push(event));

    const created = await human.match.createAIMatch({
      timeControl: { initialMinutes: 10, incrementSeconds: 0 },
      preferredSide: 'RED',
      difficulty: 'EASY',
    });
    expect(created.ai).toEqual({ side: 'BLACK', difficulty: 'EASY' });
    await human.match.submitMove({
      matchId: created.matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_CANNON,
      to: CENTRE,
    });

    await vi.waitFor(() => expect(events.at(-1)?.type).toBe('MoveAccepted'));
    expect(events.map((e) => e.type)).toContain('AIThinking');
    expect(events.at(-1)).toMatchObject({
      payload: { actorType: 'AI', side: 'BLACK', version: 2 },
    });
  });

  it('describes the AI seat in the snapshot', async () => {
    const { human, matchId } = await aiMatch('RED', 'HARD');
    const snapshot = await human.match.joinMatch(matchId);
    expect(snapshot).toMatchObject({ mode: 'PVE', fen: INITIAL_FEN, turn: 'RED', ply: 0 });
    expect(snapshot.ai).toEqual({ side: 'BLACK', difficulty: 'HARD' });
  });

  it('commits the AI opening move before the human plays Black, without AIThinking', async () => {
    const { human, matchId, types } = await aiMatch('BLACK');
    const snapshot = await human.match.joinMatch(matchId);
    expect(snapshot).toMatchObject({ turn: 'BLACK', ply: 1, version: 1 });
    expect(snapshot.history[0]).toMatchObject({ actorType: 'AI', side: 'RED' });
    expect(types()).not.toContain('AIThinking');
  });

  it('answers a human move with AIThinking, then an AI MoveAccepted', async () => {
    const { human, matchId, events, types } = await aiMatch();
    await human.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_CANNON,
      to: CENTRE,
    });

    await vi.waitFor(() => expect(types()).toEqual(['MoveAccepted', 'AIThinking', 'MoveAccepted']));
    expect(events[1]).toMatchObject({
      type: 'AIThinking',
      payload: { matchId, version: 1, side: 'BLACK', attempt: 1 },
    });
    expect(events[2]).toMatchObject({
      type: 'MoveAccepted',
      payload: { actorType: 'AI', side: 'BLACK', version: 2, ply: 2, turn: 'RED' },
    });
  });

  it('retries once before the move (UC-07 E2)', async () => {
    const { shared, human, matchId, events, types } = await aiMatch();
    shared.setItem(MOCK_AI_FAIL_NEXT_TURN_KEY, 'retry');
    await human.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_CANNON,
      to: CENTRE,
    });

    await vi.waitFor(() => expect(types()).toContain('AIThinking'));
    await vi.waitFor(() => expect(types().at(-1)).toBe('MoveAccepted'));
    const attempts = events.flatMap((e) => (e.type === 'AIThinking' ? [e.payload.attempt] : []));
    expect(attempts).toEqual([1, 2]);
  });

  it('sends AIError after two failures, commits nothing, and restarts on JoinMatch', async () => {
    const { shared, human, matchId, events, types } = await aiMatch();
    shared.setItem(MOCK_AI_FAIL_NEXT_TURN_KEY, 'fail');
    await human.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_CANNON,
      to: CENTRE,
    });

    await vi.waitFor(() => expect(types().at(-1)).toBe('AIError'));
    expect(events.at(-1)).toMatchObject({
      type: 'AIError',
      payload: {
        matchId,
        version: 1,
        side: 'BLACK',
        retryable: true,
        reasonCode: 'AI_UNAVAILABLE',
      },
    });
    const after = await human.match.joinMatch(matchId, 1);
    expect(after.history).toEqual([]);

    await vi.waitFor(() => expect(types().at(-1)).toBe('MoveAccepted'));
    expect(events.at(-1)).toMatchObject({ payload: { actorType: 'AI', version: 2 } });
  });

  it('marks a fatal failure as not retryable', async () => {
    const { shared, human, matchId, events, types } = await aiMatch();
    shared.setItem(MOCK_AI_FAIL_NEXT_TURN_KEY, 'fatal');
    await human.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_CANNON,
      to: CENTRE,
    });

    await vi.waitFor(() => expect(types().at(-1)).toBe('AIError'));
    expect(events.at(-1)).toMatchObject({ payload: { retryable: false } });
  });

  it('never searches again after a fatal failure, not even on a later JoinMatch', async () => {
    const { shared, human, matchId, events, types } = await aiMatch();
    shared.setItem(MOCK_AI_FAIL_NEXT_TURN_KEY, 'fatal');
    await human.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_CANNON,
      to: CENTRE,
    });
    await vi.waitFor(() => expect(types().at(-1)).toBe('AIError'));
    const thinkingBefore = types().filter((t) => t === 'AIThinking').length;

    // The JoinMatch a reconnect or reload sends: the flag is consumed, so only `stopped` blocks it.
    const snapshot = await human.match.joinMatch(matchId, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(snapshot.ai).toEqual({ side: 'BLACK', difficulty: 'MEDIUM', stopped: true });
    expect(snapshot).toMatchObject({ status: 'IN_PROGRESS', turn: 'BLACK', version: 1 });
    expect(types().filter((t) => t === 'AIThinking')).toHaveLength(thinkingBefore);
    expect(events.filter((e) => e.type === 'MoveAccepted' && e.payload.actorType === 'AI')).toEqual(
      [],
    );
  });

  it('keeps searching on a later JoinMatch after a retryable failure', async () => {
    const { shared, human, matchId, types } = await aiMatch();
    shared.setItem(MOCK_AI_FAIL_NEXT_TURN_KEY, 'fail');
    await human.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_CANNON,
      to: CENTRE,
    });
    await vi.waitFor(() => expect(types().at(-1)).toBe('AIError'));

    const snapshot = await human.match.joinMatch(matchId, 1);

    expect(snapshot.ai?.stopped).toBeUndefined();
    await vi.waitFor(() => expect(types().at(-1)).toBe('MoveAccepted'));
  });

  it('drops the AI result when the human resigns while it thinks', async () => {
    const shared = createMemoryStorage();
    const bus = createMemoryBus<MockEvent>();
    const human = createMockServices({
      latencyMs: 0,
      aiThinkMs: 30,
      sessionStorage: createMemoryStorage(),
      sharedStorage: shared,
      bus,
    });
    const guest = await human.session.bootstrap();
    const matchId = crypto.randomUUID();
    await storeAIMatch(shared, {
      matchId,
      human: { guestId: guest.guestId, nickname: null },
      humanSide: 'RED',
      difficulty: 'EASY',
      timeControl: { initialMinutes: 10, incrementSeconds: 0 },
      at: Date.now(),
    });
    const types: string[] = [];
    bus.subscribe((event) => types.push(event.type));

    await human.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_CANNON,
      to: CENTRE,
    });
    await human.match.resign({ matchId, version: 1 });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(types).toEqual(['MoveAccepted', 'AIThinking', 'GameEnded']);
  });
});
