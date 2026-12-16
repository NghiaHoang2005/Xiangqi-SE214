import { beforeEach, describe, expect, it } from 'vitest';
import { ApiRequestError } from '../../lib/errors';
import { DEMO_MATCH_COUNT, MOCK_DEMO_HISTORY_KEY } from './demoMatches';
import { createMockHistoryService } from './history';
import { MOCK_MATCHES_KEY, type StoredMatch } from './match';
import { MOCK_SESSION_KEY } from './session';
import { createMemoryStorage } from './util';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
let session = createMemoryStorage();
let shared = createMemoryStorage();

function service() {
  return createMockHistoryService({
    sessionStorage: session,
    sharedStorage: shared,
    latencyMs: 0,
    now: () => NOW,
  });
}

function finished(
  id: string,
  guestId: string,
  side: 'RED' | 'BLACK',
  winner: 'RED' | 'BLACK' | null,
  endedAt: number,
) {
  const other = side === 'RED' ? 'BLACK' : 'RED';
  return {
    matchId: id,
    mode: 'PVP',
    version: 3,
    timeControl: { initialMinutes: 10, incrementSeconds: 5 },
    turn: 'RED',
    fen: '',
    players: { [side]: { guestId, nickname: null }, [other]: { guestId: 'opp', nickname: 'Hoa' } },
    status: 'FINISHED',
    clocks: { redMs: 1, blackMs: 1 },
    turnStartedAt: endedAt,
    checkState: 'NONE',
    lastMove: null,
    result: { winner, endReason: winner ? 'RESIGN' : 'DRAW_AGREEMENT' },
    endedAt,
    moves: {},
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

describe('mock history (US-35)', () => {
  it('lists only the current guest’s finished matches, newest first, with outcome from their side', async () => {
    shared.setItem(
      MOCK_MATCHES_KEY,
      JSON.stringify({
        a: finished('a', 'me', 'BLACK', 'BLACK', NOW - 2 * DAY),
        b: finished('b', 'me', 'RED', null, NOW - DAY),
        c: finished('c', 'someone-else', 'RED', 'RED', NOW - DAY),
        d: finished('d', 'me', 'RED', 'BLACK', NOW - 40 * DAY), // past retention
      }),
    );
    const page = await service().list({
      page: 1,
      pageSize: 10,
      mode: 'ALL',
      outcome: 'ALL',
      rangeDays: 30,
    });
    expect(page.total).toBe(2);
    expect(page.items.map((i) => [i.matchId, i.outcome, i.opponent.name])).toEqual([
      ['b', 'DRAW', 'Hoa'],
      ['a', 'WIN', 'Hoa'],
    ]);
  });

  it('pages and filters the demo data on the server side', async () => {
    shared.setItem(MOCK_DEMO_HISTORY_KEY, '1');
    const s = service();
    const all = await s.list({ page: 1, pageSize: 10, mode: 'ALL', outcome: 'ALL', rangeDays: 30 });
    expect(all.total).toBe(DEMO_MATCH_COUNT);
    expect(all.items).toHaveLength(10);
    const last = await s.list({
      page: 5,
      pageSize: 10,
      mode: 'ALL',
      outcome: 'ALL',
      rangeDays: 30,
    });
    expect(last.items).toHaveLength(8);

    const ranked = await s.list({
      page: 1,
      pageSize: 50,
      mode: 'PVP_RANKED',
      outcome: 'WIN',
      rangeDays: 30,
    });
    expect(ranked.items.every((i) => i.mode === 'PVP_RANKED' && i.outcome === 'WIN')).toBe(true);
    const ai = await s.list({
      page: 1,
      pageSize: 50,
      mode: 'PVE',
      outcome: 'ALL',
      rangeDays: 30,
      q: 'ai master',
    });
    expect(ai.total).toBeGreaterThan(0);
    expect(ai.items.every((i) => i.opponent.kind === 'AI' && i.eloDelta === null)).toBe(true);
  });

  it('summarises the range separately from the list, and has no Elo for a plain guest', async () => {
    shared.setItem(
      MOCK_MATCHES_KEY,
      JSON.stringify({ a: finished('a', 'me', 'RED', 'RED', NOW - DAY) }),
    );
    const summary = await service().summary(30);
    expect(summary).toMatchObject({
      total: 1,
      wins: 1,
      draws: 0,
      losses: 0,
      winRate: 1,
      rating: null,
    });
    expect(summary.recentForm).toEqual(['WIN']);

    shared.setItem(MOCK_DEMO_HISTORY_KEY, '1');
    expect((await service().summary(30)).report?.accuracy).toBeNull();
  });

  it('exports the filtered matches as PGN with ICCS moves', async () => {
    shared.setItem(MOCK_DEMO_HISTORY_KEY, '1');
    const file = await service().exportPgn({ mode: 'PVP', outcome: 'ALL', rangeDays: 30 });
    expect(file.filename).toMatch(/\.pgn$/);
    expect(file.pgn).toContain('[Game "Chinese Chess"]');
    expect(file.pgn).toMatch(/1\. [a-i]\d[a-i]\d /);
  });

  it('escapes quotes in PGN tags', async () => {
    const m = finished('a', 'me', 'RED', 'RED', NOW - DAY);
    m.players.BLACK.nickname = 'Ha"Noi\\';
    shared.setItem(MOCK_MATCHES_KEY, JSON.stringify({ a: m }));
    const file = await service().exportPgn({ mode: 'ALL', outcome: 'ALL', rangeDays: 30 });
    expect(file.pgn).toContain('[Black "Ha\\"Noi\\\\"]');
  });

  it('rejects a range the server does not offer', async () => {
    await expect(
      service().list({ page: 1, pageSize: 10, mode: 'ALL', outcome: 'ALL', rangeDays: 90 as 30 }),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });
});
