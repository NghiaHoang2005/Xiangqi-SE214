import {
  ErrorCode,
  HISTORY_PAGE_SIZE_MAX,
  HISTORY_RANGE_DAYS,
  matchCode,
  type HistoryItem,
  type HistoryOutcome,
  type HistoryRangeDays,
  type HistorySummary,
  type MatchResult,
  type Side,
  type Square,
} from '@xiangqi/shared';
import type { HistoryExport, HistoryExportQuery, HistoryService } from '../history';
import { demoMatchesOn, MOCK_DEMO_HISTORY_KEY, type DemoMatch } from './demoMatches';
import { MOCK_MATCHES_KEY, type StoredMatch } from './match';
import { MOCK_SESSION_KEY, type StoredSession } from './session';
import { delay, fail, readJson, type KeyValueStorage } from './util';

const DAY_MS = 24 * 60 * 60 * 1000;

// Generating 48 legal games takes a moment; one guest gets the same set for the whole day.
const demoCache = new Map<string, Played[]>();
function cachedDemo(guestId: string, now: number): Played[] {
  const key = `${guestId}|${Math.floor(now / DAY_MS)}`;
  let list = demoCache.get(key);
  if (!list) {
    list = demoMatchesOn(guestId, now).map(fromDemo);
    demoCache.set(key, list);
  }
  return list;
}

/** A finished match with what the history list, the summary and the PGN export need. */
interface Played {
  item: HistoryItem;
  moves: { from: Square; to: Square }[];
  opening: string | null;
  myRating: number | null;
}

const outcomeOf = (result: MatchResult, mySide: Side): HistoryOutcome =>
  result.winner === null ? 'DRAW' : result.winner === mySide ? 'WIN' : 'LOSS';

function fromStored(match: StoredMatch, guestId: string): Played | null {
  const mySide = (['RED', 'BLACK'] as const).find((s) => match.players[s].guestId === guestId);
  if (!mySide || match.status !== 'FINISHED' || !match.result || match.endedAt === null)
    return null;
  const acks = Object.values(match.moves).sort((a, b) => a.ply - b.ply);
  const opponentSide: Side = mySide === 'RED' ? 'BLACK' : 'RED';
  const startedAt = acks.length > 0 ? Date.parse(acks[0]!.committedAt) : match.endedAt;
  return {
    item: {
      matchId: match.matchId,
      code: matchCode(match.matchId),
      mode: match.mode,
      timeControl: match.timeControl,
      mySide,
      opponent: {
        kind: 'HUMAN',
        name: match.players[opponentSide].nickname ?? 'Khách',
        rating: null,
        aiDifficulty: null,
        aiApproxRating: null,
      },
      outcome: outcomeOf(match.result, mySide),
      endReason: match.result.endReason,
      eloDelta: null,
      plies: acks.length,
      durationMs: Math.max(0, match.endedAt - startedAt),
      startedAt: new Date(startedAt).toISOString(),
      endedAt: new Date(match.endedAt).toISOString(),
    },
    moves: acks.map((a) => ({ from: a.from, to: a.to })),
    opening: null,
    myRating: null,
  };
}

function fromDemo(match: DemoMatch): Played {
  return {
    item: {
      matchId: match.matchId,
      code: matchCode(match.matchId),
      mode: match.mode,
      timeControl: match.timeControl,
      mySide: match.mySide,
      opponent: match.opponent,
      outcome: match.outcome,
      endReason: match.endReason,
      eloDelta: match.eloDelta,
      plies: match.moves.length,
      durationMs: match.endedAt - match.startedAt,
      startedAt: new Date(match.startedAt).toISOString(),
      endedAt: new Date(match.endedAt).toISOString(),
    },
    moves: match.moves,
    opening: match.opening,
    myRating: match.myRating,
  };
}

function matchesQuery(p: Played, q: HistoryExportQuery, since: number): boolean {
  const { item } = p;
  if (Date.parse(item.endedAt) < since) return false;
  if (q.mode !== 'ALL' && item.mode !== q.mode) return false;
  if (q.outcome !== 'ALL' && item.outcome !== q.outcome) return false;
  const text = q.q?.trim().toLowerCase();
  return (
    !text ||
    item.opponent.name.toLowerCase().includes(text) ||
    item.code.toLowerCase().includes(text)
  );
}

function tierOf(elo: number): { tier: string; level: number } {
  if (elo >= 1800) return { tier: 'Hạng Kim Cương', level: 6 };
  if (elo >= 1500) return { tier: 'Hạng Bạch Kim', level: 5 };
  if (elo >= 1250) return { tier: 'Hạng Vàng', level: 4 };
  if (elo >= 1100) return { tier: 'Hạng Bạc', level: 3 };
  return { tier: 'Hạng Đồng', level: 2 };
}

/** PGN tag values escape backslash and quote (a nickname may contain `"`). */
const tag = (value: string) => value.replace(/[\\"]/g, (c) => `\\${c}`);

const square = (s: Square) => `${'abcdefghi'[s.file]}${s.rank}`;

/** PGN with ICCS coordinates (e.g. h2e2), the usual text format for xiangqi games. */
function toPgn(played: Played[]): string {
  return played
    .map(({ item, moves }) => {
      const red = item.mySide === 'RED' ? 'Bạn' : item.opponent.name;
      const black = item.mySide === 'BLACK' ? 'Bạn' : item.opponent.name;
      const redWins = (item.outcome === 'WIN') === (item.mySide === 'RED');
      const result = item.outcome === 'DRAW' ? '1/2-1/2' : redWins ? '1-0' : '0-1';
      const body = moves
        .map((m, i) => `${i % 2 === 0 ? `${i / 2 + 1}. ` : ''}${square(m.from)}${square(m.to)}`)
        .join(' ');
      return [
        `[Game "Chinese Chess"]`,
        `[Event "${item.code}"]`,
        `[Date "${item.endedAt.slice(0, 10).replace(/-/g, '.')}"]`,
        `[Red "${tag(red)}"]`,
        `[Black "${tag(black)}"]`,
        `[Result "${result}"]`,
        `[Format "ICCS"]`,
        '',
        `${body} ${result}`,
      ].join('\n');
    })
    .join('\n\n');
}

export function createMockHistoryService(
  opts: {
    sessionStorage?: KeyValueStorage;
    sharedStorage?: KeyValueStorage;
    latencyMs?: number;
    now?: () => number;
  } = {},
): HistoryService {
  const session = opts.sessionStorage ?? window.sessionStorage;
  const shared = opts.sharedStorage ?? window.localStorage;
  const latencyMs = opts.latencyMs ?? Number(import.meta.env.VITE_MOCK_LATENCY_MS ?? 300);
  const now = opts.now ?? Date.now;

  /** Every finished match of the current guest, newest first (real mock games + demo data). */
  function played(): Played[] {
    const guest = readJson<StoredSession>(session, MOCK_SESSION_KEY);
    if (!guest) fail(ErrorCode.ACCESS_DENIED, 'No guest session');
    const stored = Object.values(
      readJson<Record<string, StoredMatch>>(shared, MOCK_MATCHES_KEY) ?? {},
    )
      .map((m) => fromStored(m, guest.guestId))
      .filter((p): p is Played => p !== null);
    const demo =
      shared.getItem(MOCK_DEMO_HISTORY_KEY) === '1' ? cachedDemo(guest.guestId, now()) : [];
    return [...stored, ...demo].sort(
      (a, b) => Date.parse(b.item.endedAt) - Date.parse(a.item.endedAt),
    );
  }

  function checkQuery(q: HistoryExportQuery) {
    if (!(HISTORY_RANGE_DAYS as readonly number[]).includes(q.rangeDays)) {
      fail(ErrorCode.VALIDATION_FAILED, 'Invalid rangeDays', {
        field: 'rangeDays',
        allowed: HISTORY_RANGE_DAYS,
      });
    }
  }

  return {
    async list(query) {
      await delay(latencyMs);
      checkQuery(query);
      const pageSize = Math.min(Math.max(1, Math.floor(query.pageSize)), HISTORY_PAGE_SIZE_MAX);
      const page = Math.max(1, Math.floor(query.page));
      const since = now() - query.rangeDays * DAY_MS;
      const all = played().filter((p) => matchesQuery(p, query, since));
      return {
        items: all.slice((page - 1) * pageSize, page * pageSize).map((p) => p.item),
        page,
        pageSize,
        total: all.length,
      };
    },

    async summary(rangeDays: HistoryRangeDays): Promise<HistorySummary> {
      await delay(latencyMs);
      checkQuery({ rangeDays, mode: 'ALL', outcome: 'ALL' });
      const t = now();
      const all = played();
      const inRange = all.filter((p) => Date.parse(p.item.endedAt) >= t - rangeDays * DAY_MS);
      const before = all.filter((p) => {
        const at = Date.parse(p.item.endedAt);
        return at < t - rangeDays * DAY_MS && at >= t - 2 * rangeDays * DAY_MS;
      });
      const count = (list: Played[], o: HistoryOutcome) =>
        list.filter((p) => p.item.outcome === o).length;
      const rate = (list: Played[]) => (list.length === 0 ? 0 : count(list, 'WIN') / list.length);

      const ranked = all.filter((p) => p.item.mode === 'PVP_RANKED' && p.myRating !== null);
      const latest = ranked[0];
      const elo = latest ? latest.myRating! + (latest.item.eloDelta ?? 0) : null;
      const rating =
        elo === null
          ? null
          : {
              elo,
              peak: Math.max(elo, ...ranked.map((p) => p.myRating! + (p.item.eloDelta ?? 0))),
              ...tierOf(elo),
              weeklyDelta: ranked
                .filter((p) => Date.parse(p.item.endedAt) >= t - 7 * DAY_MS)
                .reduce((sum, p) => sum + (p.item.eloDelta ?? 0), 0),
            };

      // Report: the side and opening the player wins most with this month (needs 5 games).
      const today = new Date(t);
      const month = today.getMonth();
      const year = today.getFullYear();
      const thisMonth = all.filter((p) => {
        const date = new Date(p.item.endedAt);
        return date.getFullYear() === year && date.getMonth() === month && p.opening;
      });
      let report: HistorySummary['report'] = null;
      if (thisMonth.length >= 5) {
        const side: Side =
          rate(thisMonth.filter((p) => p.item.mySide === 'RED')) >=
          rate(thisMonth.filter((p) => p.item.mySide === 'BLACK'))
            ? 'RED'
            : 'BLACK';
        const onSide = thisMonth.filter((p) => p.item.mySide === side);
        const wins = onSide.filter((p) => p.item.outcome === 'WIN');
        const openings = new Map<string, number>();
        for (const p of wins) openings.set(p.opening!, (openings.get(p.opening!) ?? 0) + 1);
        const opening =
          [...openings].sort((a, b) => b[1] - a[1])[0]?.[0] ?? onSide[0]?.opening ?? '';
        report = {
          month: month + 1,
          side,
          opening,
          winRate: rate(onSide),
          accuracy: 0.78 + (onSide.length % 7) / 100,
        };
      }

      return {
        rangeDays,
        total: inRange.length,
        wins: count(inRange, 'WIN'),
        draws: count(inRange, 'DRAW'),
        losses: count(inRange, 'LOSS'),
        winRate: rate(inRange),
        winRateDelta: before.length === 0 ? null : rate(inRange) - rate(before),
        recentForm: all.slice(0, 5).map((p) => p.item.outcome),
        rating,
        report,
      };
    },

    async exportPgn(query): Promise<HistoryExport> {
      await delay(latencyMs);
      checkQuery(query);
      const since = now() - query.rangeDays * DAY_MS;
      const date = new Date(now()).toISOString().slice(0, 10);
      return {
        filename: `co-tuong-lich-su-${date}.pgn`,
        pgn: toPgn(played().filter((p) => matchesQuery(p, query, since))),
      };
    },
  };
}
