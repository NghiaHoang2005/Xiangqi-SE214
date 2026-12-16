import { beforeEach, describe, expect, it } from 'vitest';
import { ApiRequestError } from '../../lib/errors';
import { demoMatchesOn, MOCK_DEMO_HISTORY_KEY } from './demoMatches';
import { MOCK_MATCHES_KEY, type StoredMatch } from './match';
import { createMockReplayService } from './replay';
import { MOCK_SESSION_KEY } from './session';
import { createMemoryStorage } from './util';

const NOW = Date.parse('2026-12-09T12:00:00Z');
let session = createMemoryStorage();
let shared = createMemoryStorage();

const service = () =>
  createMockReplayService({
    sessionStorage: session,
    sharedStorage: shared,
    latencyMs: 0,
    now: () => NOW,
  });

function stored(status: 'FINISHED' | 'ONGOING', red: string, black: string): StoredMatch {
  const at = (s: number) => new Date(NOW - 60_000 + s * 1000).toISOString();
  return {
    matchId: 'm1',
    mode: 'PVP',
    version: 3,
    timeControl: { initialMinutes: 10, incrementSeconds: 0 },
    turn: 'RED',
    fen: '',
    players: { RED: { guestId: red, nickname: 'Hoa' }, BLACK: { guestId: black, nickname: null } },
    status,
    clocks: { redMs: 1, blackMs: 1 },
    turnStartedAt: NOW,
    checkState: 'NONE',
    lastMove: null,
    result: status === 'FINISHED' ? { winner: 'RED', endReason: 'RESIGN' } : null,
    endedAt: status === 'FINISHED' ? NOW : null,
    moves: {
      b: {
        ply: 2,
        side: 'BLACK',
        from: { file: 7, rank: 9 },
        to: { file: 6, rank: 7 },
        capture: null,
        clocks: { redMs: 590_000, blackMs: 595_000 },
        committedAt: at(10),
      },
      a: {
        ply: 1,
        side: 'RED',
        from: { file: 7, rank: 2 },
        to: { file: 4, rank: 2 },
        capture: null,
        clocks: { redMs: 590_000, blackMs: 600_000 },
        committedAt: at(0),
      },
    },
  } as unknown as StoredMatch;
}

beforeEach(() => {
  session = createMemoryStorage();
  shared = createMemoryStorage();
  session.setItem(
    MOCK_SESSION_KEY,
    JSON.stringify({ guestId: 'me', nickname: null, lastSeenAt: NOW }),
  );
});

describe('mock replay (US-36)', () => {
  it('returns the whole finished match, moves in order, from the caller’s side', async () => {
    shared.setItem(MOCK_MATCHES_KEY, JSON.stringify({ m1: stored('FINISHED', 'opp', 'me') }));
    const view = await service().get('m1');
    expect(view.mySide).toBe('BLACK');
    expect(view.moves.map((m) => m.ply)).toEqual([1, 2]);
    expect(view.moves[1]!.atMs).toBe(10_000);
    expect(view.players.RED.name).toBe('Hoa');
  });

  it('denies a guest who did not play the match (AC-20)', async () => {
    shared.setItem(MOCK_MATCHES_KEY, JSON.stringify({ m1: stored('FINISHED', 'a', 'b') }));
    await expect(service().get('m1')).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  });

  it('has no replay for a match still being played, or an unknown one', async () => {
    shared.setItem(MOCK_MATCHES_KEY, JSON.stringify({ m1: stored('ONGOING', 'me', 'b') }));
    await expect(service().get('m1')).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });
    await expect(service().get('nope')).rejects.toBeInstanceOf(ApiRequestError);
  });

  it('serves the demo matches of this guest only', async () => {
    shared.setItem(MOCK_DEMO_HISTORY_KEY, '1');
    const demo = demoMatchesOn('me', NOW)[0]!;
    const view = await service().get(demo.matchId);
    expect(view.moves).toHaveLength(demo.moves.length);
    expect(view.mySide).toBe(demo.mySide);

    const someoneElse = demoMatchesOn('other', NOW)[0]!;
    await expect(service().get(someoneElse.matchId)).rejects.toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
  });
});
