import { INITIAL_FEN } from '@xiangqi/rules';
import { ErrorCode, type ReplayPlayer, type ReplayView, type Side } from '@xiangqi/shared';
import type { ReplayService } from '../replay';
import { demoMatchesOn, MOCK_DEMO_HISTORY_KEY, type DemoMatch } from './demoMatches';
import { MOCK_MATCHES_KEY, type StoredMatch } from './match';
import { MOCK_SESSION_KEY, type StoredSession } from './session';
import { delay, fail, readJson, type KeyValueStorage } from './util';

// Same as matchCode() of the history contract; kept here so the replay builds on its own.
const codeOf = (matchId: string) => `M-${matchId.replace(/-/g, '').slice(0, 4).toUpperCase()}`;
const other = (side: Side): Side => (side === 'RED' ? 'BLACK' : 'RED');

const human = (name: string | null): ReplayPlayer => ({
  kind: 'HUMAN',
  name,
  rating: null,
  eloDelta: null,
  aiDifficulty: null,
});

function fromStored(match: StoredMatch): ReplayView {
  const acks = Object.values(match.moves).sort((a, b) => a.ply - b.ply);
  const startedAt = acks.length > 0 ? Date.parse(acks[0]!.committedAt) : match.endedAt!;
  return {
    matchId: match.matchId,
    code: codeOf(match.matchId),
    mode: match.mode,
    timeControl: match.timeControl,
    mySide: 'RED', // set by the caller
    players: {
      RED: human(match.players.RED.nickname),
      BLACK: human(match.players.BLACK.nickname),
    },
    result: match.result!,
    opening: null,
    initialFen: INITIAL_FEN,
    moves: acks.map((a) => ({
      ply: a.ply,
      side: a.side,
      from: a.from,
      to: a.to,
      capture: a.capture,
      clocks: a.clocks,
      atMs: Date.parse(a.committedAt) - startedAt,
    })),
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(match.endedAt!).toISOString(),
  };
}

function fromDemo(match: DemoMatch): ReplayView {
  const me = match.mySide;
  const opponent: ReplayPlayer = {
    kind: match.opponent.kind,
    name: match.opponent.name,
    rating: match.opponent.rating,
    eloDelta: match.eloDelta === null ? null : -match.eloDelta,
    aiDifficulty: match.opponent.aiDifficulty,
  };
  const winner = match.outcome === 'DRAW' ? null : match.outcome === 'WIN' ? me : other(me);
  const step = (match.endedAt - match.startedAt) / Math.max(1, match.moves.length);
  return {
    matchId: match.matchId,
    code: codeOf(match.matchId),
    mode: match.mode,
    timeControl: match.timeControl,
    mySide: me,
    players: {
      [me]: { ...human(null), rating: match.myRating, eloDelta: match.eloDelta },
      [other(me)]: opponent,
    } as Record<Side, ReplayPlayer>,
    result: { winner, endReason: match.endReason },
    opening: match.opening,
    initialFen: INITIAL_FEN,
    moves: match.moves.map((m, i) => ({
      ply: i + 1,
      side: m.side,
      from: m.from,
      to: m.to,
      capture: m.capture,
      clocks: m.clocks,
      atMs: Math.round(step * (i + 1)),
    })),
    startedAt: new Date(match.startedAt).toISOString(),
    endedAt: new Date(match.endedAt).toISOString(),
  };
}

export function createMockReplayService(
  opts: {
    sessionStorage?: KeyValueStorage;
    sharedStorage?: KeyValueStorage;
    latencyMs?: number;
    now?: () => number;
  } = {},
): ReplayService {
  const session = opts.sessionStorage ?? window.sessionStorage;
  const shared = opts.sharedStorage ?? window.localStorage;
  const latencyMs = opts.latencyMs ?? Number(import.meta.env.VITE_MOCK_LATENCY_MS ?? 300);
  const now = opts.now ?? Date.now;

  return {
    async get(matchId) {
      await delay(latencyMs);
      const guest = readJson<StoredSession>(session, MOCK_SESSION_KEY);
      if (!guest) fail(ErrorCode.ACCESS_DENIED, 'No guest session');

      const stored = readJson<Record<string, StoredMatch>>(shared, MOCK_MATCHES_KEY)?.[matchId];
      if (stored) {
        // PVP: only the two guests; PVE: only its owner (the only guest in it). AC-20.
        const mySide = (['RED', 'BLACK'] as const).find(
          (s) => stored.players[s].guestId === guest.guestId,
        );
        if (!mySide) fail(ErrorCode.ACCESS_DENIED, 'Not a player of this match');
        if (stored.status !== 'FINISHED' || !stored.result || stored.endedAt === null) {
          fail(ErrorCode.NOT_FOUND, 'Match is not finished');
        }
        return { ...fromStored(stored), mySide };
      }

      if (shared.getItem(MOCK_DEMO_HISTORY_KEY) === '1') {
        const demo = demoMatchesOn(guest.guestId, now()).find((m) => m.matchId === matchId);
        if (demo) return fromDemo(demo);
      }
      // Another guest's demo match looks the same as a missing one from here.
      return fail(ErrorCode.NOT_FOUND, 'Match not found');
    },
  };
}
