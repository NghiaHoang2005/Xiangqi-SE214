import {
  ELO_HISTORY_PAGE_SIZE_DEFAULT,
  ELO_HISTORY_PAGE_SIZE_MAX,
  ErrorCode,
  INITIAL_ELO,
  type EloHistoryItem,
  type EloHistoryPageResponse,
  type EloHistoryQuery,
  type EloOutcome,
  type EndReason,
  type Side,
} from '@xiangqi/shared';
import type { EloHistoryService } from '../eloHistory';
import { MOCK_ACCOUNTS_KEY, MOCK_AUTH_KEY } from './account';
import { createMemoryStorage, delay, fail, readJson, type KeyValueStorage } from './util';

/** Set to `'1'` in localStorage to inspect the empty ranked-history state in mock mode. */
export const MOCK_EMPTY_ELO_HISTORY_KEY = 'xq.mock.emptyEloHistory';

const DAY_MS = 24 * 60 * 60 * 1000;
const OPPONENTS = [
  'TranHaoNam',
  'NguyenVanA',
  'KyThuHaNoi',
  'LeMinhTri',
  'PhamQuocBao',
  'HoangTuanAnh',
  'VuHuyCuong',
];
const DELTAS = [16, -15, 14, -14, 0, -13, 15, 13, -15, 16, -16, 0, -14, 15, 14, -15, 14, -15];
const END_REASONS: readonly EndReason[] = ['CHECKMATE', 'RESIGN', 'TIMEOUT', 'DRAW_AGREEMENT'];

function safeBrowserStorage(pick: () => Storage): KeyValueStorage {
  try {
    return pick();
  } catch {
    return createMemoryStorage();
  }
}

interface StoredCookie {
  email: string;
  expiresAt: number | null;
}

interface StoredAccount {
  accountId: string;
  email: string;
  elo: number;
}

function publicHandleFromEmail(email: string): string {
  const local = email.split('@')[0]?.trim() || 'KyThu';
  return local.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 20) || 'KyThu';
}

function buildDemoTimeline(targetElo: number, now: number): EloHistoryItem[] {
  const chronological: EloHistoryItem[] = [];
  const diff = targetElo - INITIAL_ELO;
  const baseStep = Math.trunc(diff / DELTAS.length);
  const rem = diff - baseStep * DELTAS.length;
  let running = INITIAL_ELO;

  for (let i = 0; i < DELTAS.length; i += 1) {
    const extra = i < Math.abs(rem) ? Math.sign(rem) : 0;
    const eloDelta = DELTAS[i]! + baseStep + extra;
    const eloBefore = running;
    const eloAfter = eloBefore + eloDelta;
    running = eloAfter;

    const outcome: EloOutcome = eloDelta > 0 ? 'WIN' : eloDelta < 0 ? 'LOSS' : 'DRAW';
    const endReason: EndReason = outcome === 'DRAW' ? 'DRAW_AGREEMENT' : END_REASONS[i % 3]!;
    const side: Side = i % 2 === 0 ? 'RED' : 'BLACK';
    const opponentName = OPPONENTS[i % OPPONENTS.length]!;
    const endedAt = new Date(now - (DELTAS.length - i) * DAY_MS).toISOString();

    chronological.push({
      matchId: `ranked-${i + 1}`,
      code: `M-R${String(i + 1).padStart(3, '0')}`,
      opponentName,
      opponentElo: Math.max(800, eloBefore + (i % 3 === 0 ? 15 : -12)),
      mySide: side,
      outcome,
      endReason,
      eloBefore,
      eloAfter,
      eloDelta,
      endedAt,
    });
  }

  return chronological.reverse();
}

export function createMockEloHistoryService(
  opts: {
    storage?: KeyValueStorage;
    sessionStorage?: KeyValueStorage;
    latencyMs?: number;
    now?: () => number;
  } = {},
): EloHistoryService {
  const storage = opts.storage ?? safeBrowserStorage(() => window.localStorage);
  const sessionStorage = opts.sessionStorage ?? safeBrowserStorage(() => window.sessionStorage);
  const latencyMs = opts.latencyMs ?? Number(import.meta.env.VITE_MOCK_LATENCY_MS ?? 300);
  const now = opts.now ?? Date.now;

  return {
    async list(query: EloHistoryQuery): Promise<EloHistoryPageResponse> {
      await delay(latencyMs);

      const t = now();
      const cookie =
        readJson<StoredCookie>(sessionStorage, MOCK_AUTH_KEY) ??
        readJson<StoredCookie>(storage, MOCK_AUTH_KEY);
      if (!cookie || (cookie.expiresAt !== null && cookie.expiresAt <= t)) {
        fail(ErrorCode.ACCESS_DENIED, 'Authentication required');
      }

      const accounts = readJson<Record<string, StoredAccount>>(storage, MOCK_ACCOUNTS_KEY);
      const account = accounts?.[cookie.email];
      if (!account) {
        fail(ErrorCode.ACCESS_DENIED, 'Authentication required');
      }

      if (!Number.isInteger(query.page) || query.page < 1) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid page', { field: 'page' });
      }
      if (
        !Number.isInteger(query.pageSize) ||
        query.pageSize < 1 ||
        query.pageSize > ELO_HISTORY_PAGE_SIZE_MAX
      ) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid pageSize', { field: 'pageSize' });
      }

      const nickname = publicHandleFromEmail(account.email);
      if (storage.getItem(MOCK_EMPTY_ELO_HISTORY_KEY) === '1') {
        return {
          summary: {
            nickname,
            elo: account.elo,
            peakElo: account.elo,
            lowestElo: account.elo,
            totalRanked: 0,
            wins: 0,
            draws: 0,
            losses: 0,
            winRate: 0,
            netDelta: 0,
          },
          items: [],
          page: query.page,
          pageSize: query.pageSize || ELO_HISTORY_PAGE_SIZE_DEFAULT,
          total: 0,
        };
      }

      const timeline = buildDemoTimeline(account.elo, t);
      const wins = timeline.filter((m) => m.outcome === 'WIN').length;
      const draws = timeline.filter((m) => m.outcome === 'DRAW').length;
      const losses = timeline.filter((m) => m.outcome === 'LOSS').length;
      const eloValues = [INITIAL_ELO, ...timeline.map((m) => m.eloAfter)];
      const start = (query.page - 1) * query.pageSize;

      return {
        summary: {
          nickname,
          elo: account.elo,
          peakElo: Math.max(...eloValues),
          lowestElo: Math.min(...eloValues),
          totalRanked: timeline.length,
          wins,
          draws,
          losses,
          winRate: timeline.length > 0 ? wins / timeline.length : 0,
          netDelta: account.elo - INITIAL_ELO,
        },
        items: timeline.slice(start, start + query.pageSize),
        page: query.page,
        pageSize: query.pageSize,
        total: timeline.length,
      };
    },
  };
}
