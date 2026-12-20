import {
  compareLeaderboardEntries,
  ErrorCode,
  LEADERBOARD_PAGE_SIZE_DEFAULT,
  LEADERBOARD_PAGE_SIZE_MAX,
  LEADERBOARD_TOP_LIMIT,
  LEADERBOARD_TIER_FILTERS,
  tierForElo,
  type LeaderboardEntry,
  type LeaderboardFormOutcome,
  type LeaderboardPageResponse,
  type LeaderboardQuery,
} from '@xiangqi/shared';
import type { LeaderboardService } from '../leaderboard';
import { MOCK_ACCOUNTS_KEY, MOCK_AUTH_KEY } from './account';
import { createMemoryStorage, delay, fail, readJson, type KeyValueStorage } from './util';

/** Set to `'1'` in localStorage to inspect the UC-20 A1 empty state in mock mode. */
export const MOCK_EMPTY_LEADERBOARD_KEY = 'xq.mock.emptyLeaderboard';

function safeBrowserStorage(pick: () => Storage): KeyValueStorage {
  try {
    return pick();
  } catch {
    return createMemoryStorage();
  }
}

interface RawPlayer {
  nickname: string;
  elo: number;
  wins: number;
  draws: number;
  losses: number;
  recentForm: LeaderboardFormOutcome[];
  achievedAt: string;
  isCurrentUser?: boolean;
}

const DEMO_PLAYERS: readonly RawPlayer[] = [
  {
    nickname: 'LaiLyHuynh',
    elo: 2685,
    wins: 386,
    draws: 48,
    losses: 86,
    recentForm: ['WIN', 'WIN', 'WIN', 'WIN', 'WIN'],
    achievedAt: '2026-11-01T09:00:00Z',
  },
  {
    nickname: 'NguyenThanhBao',
    elo: 2540,
    wins: 336,
    draws: 52,
    losses: 94,
    recentForm: ['WIN', 'WIN', 'DRAW', 'WIN', 'WIN'],
    achievedAt: '2026-11-02T14:20:00Z',
  },
  {
    nickname: 'UongDuongBac',
    elo: 2490,
    wins: 289,
    draws: 55,
    losses: 91,
    recentForm: ['WIN', 'LOSS', 'WIN', 'WIN', 'DRAW'],
    achievedAt: '2026-11-03T11:10:00Z',
  },
  {
    nickname: 'TrenhAoaDong',
    elo: 2430,
    wins: 250,
    draws: 44,
    losses: 96,
    recentForm: ['WIN', 'WIN', 'LOSS', 'DRAW', 'WIN'],
    achievedAt: '2026-11-04T16:00:00Z',
  },
  {
    nickname: 'TranVanNinh',
    elo: 2360,
    wins: 218,
    draws: 40,
    losses: 92,
    recentForm: ['DRAW', 'WIN', 'WIN', 'LOSS', 'WIN'],
    achievedAt: '2026-11-05T08:30:00Z',
  },
  {
    nickname: 'HoangGiaKhanh',
    elo: 2290,
    wins: 194,
    draws: 38,
    losses: 88,
    recentForm: ['WIN', 'LOSS', 'WIN', 'WIN', 'LOSS'],
    achievedAt: '2026-11-06T10:15:00Z',
  },
  {
    nickname: 'PhamQuocBao',
    elo: 2210,
    wins: 170,
    draws: 31,
    losses: 84,
    recentForm: ['WIN', 'DRAW', 'WIN', 'LOSS', 'WIN'],
    achievedAt: '2026-11-07T19:45:00Z',
  },
  {
    nickname: 'VuHuyCuong',
    elo: 2140,
    wins: 158,
    draws: 29,
    losses: 79,
    recentForm: ['LOSS', 'WIN', 'WIN', 'DRAW', 'WIN'],
    achievedAt: '2026-11-08T07:50:00Z',
  },
  {
    nickname: 'DoanNghia',
    elo: 2140,
    wins: 158,
    draws: 30,
    losses: 82,
    recentForm: ['WIN', 'DRAW', 'LOSS', 'WIN', 'WIN'],
    achievedAt: '2026-11-09T12:00:00Z',
  },
  {
    nickname: 'KyThuHaNoi',
    elo: 2050,
    wins: 142,
    draws: 25,
    losses: 77,
    recentForm: ['WIN', 'WIN', 'LOSS', 'WIN', 'DRAW'],
    achievedAt: '2026-11-10T15:40:00Z',
  },
  {
    nickname: 'TranHaoNam',
    elo: 1980,
    wins: 128,
    draws: 22,
    losses: 70,
    recentForm: ['WIN', 'LOSS', 'DRAW', 'WIN', 'WIN'],
    achievedAt: '2026-11-11T09:15:00Z',
  },
  {
    nickname: 'LeMinhTri',
    elo: 1915,
    wins: 112,
    draws: 20,
    losses: 68,
    recentForm: ['DRAW', 'WIN', 'LOSS', 'WIN', 'LOSS'],
    achievedAt: '2026-11-12T17:20:00Z',
  },
  {
    nickname: 'NguyenVanA',
    elo: 1845,
    wins: 98,
    draws: 18,
    losses: 62,
    recentForm: ['WIN', 'WIN', 'DRAW', 'LOSS', 'WIN'],
    achievedAt: '2026-11-13T11:30:00Z',
  },
  {
    nickname: 'BuiQuangHuy',
    elo: 1790,
    wins: 88,
    draws: 16,
    losses: 56,
    recentForm: ['LOSS', 'WIN', 'WIN', 'DRAW', 'LOSS'],
    achievedAt: '2026-11-14T20:00:00Z',
  },
  {
    nickname: 'PhanAnhTuan',
    elo: 1710,
    wins: 76,
    draws: 15,
    losses: 52,
    recentForm: ['WIN', 'DRAW', 'WIN', 'LOSS', 'WIN'],
    achievedAt: '2026-11-15T13:45:00Z',
  },
  {
    nickname: 'DangThanhSon',
    elo: 1640,
    wins: 64,
    draws: 14,
    losses: 48,
    recentForm: ['WIN', 'LOSS', 'WIN', 'DRAW', 'LOSS'],
    achievedAt: '2026-11-16T08:05:00Z',
  },
  {
    nickname: 'VoHoangLong',
    elo: 1560,
    wins: 55,
    draws: 12,
    losses: 45,
    recentForm: ['LOSS', 'WIN', 'DRAW', 'WIN', 'WIN'],
    achievedAt: '2026-11-17T16:30:00Z',
  },
  {
    nickname: 'HoangTuanAnh',
    elo: 1485,
    wins: 47,
    draws: 11,
    losses: 40,
    recentForm: ['WIN', 'LOSS', 'LOSS', 'WIN', 'DRAW'],
    achievedAt: '2026-11-18T14:10:00Z',
  },
  {
    nickname: 'NgoDucThinh',
    elo: 1410,
    wins: 40,
    draws: 9,
    losses: 36,
    recentForm: ['DRAW', 'WIN', 'LOSS', 'WIN', 'LOSS'],
    achievedAt: '2026-11-19T10:25:00Z',
  },
  {
    nickname: 'TruongQuocViet',
    elo: 1345,
    wins: 33,
    draws: 8,
    losses: 31,
    recentForm: ['WIN', 'WIN', 'LOSS', 'DRAW', 'LOSS'],
    achievedAt: '2026-11-20T18:50:00Z',
  },
  {
    nickname: 'LamBaoNgoc',
    elo: 1284,
    wins: 28,
    draws: 6,
    losses: 14,
    recentForm: ['WIN', 'WIN', 'LOSS', 'WIN', 'DRAW'],
    achievedAt: '2026-11-21T09:40:00Z',
  },
  {
    nickname: 'MaiXuanPhat',
    elo: 1230,
    wins: 21,
    draws: 5,
    losses: 20,
    recentForm: ['LOSS', 'WIN', 'DRAW', 'LOSS', 'WIN'],
    achievedAt: '2026-11-22T15:10:00Z',
  },
  {
    nickname: 'DinhGiaBao',
    elo: 1185,
    wins: 15,
    draws: 4,
    losses: 18,
    recentForm: ['WIN', 'LOSS', 'LOSS', 'DRAW', 'WIN'],
    achievedAt: '2026-11-23T11:55:00Z',
  },
  {
    nickname: 'HaMinhQuan',
    elo: 1120,
    wins: 9,
    draws: 3,
    losses: 14,
    recentForm: ['LOSS', 'DRAW', 'WIN', 'LOSS', 'LOSS'],
    achievedAt: '2026-11-24T07:35:00Z',
  },
];

function toEntry(raw: RawPlayer, rank: number): LeaderboardEntry {
  const matchesPlayed = raw.wins + raw.draws + raw.losses;
  return {
    rank,
    nickname: raw.nickname,
    elo: raw.elo,
    tier: tierForElo(raw.elo),
    matchesPlayed,
    wins: raw.wins,
    draws: raw.draws,
    losses: raw.losses,
    winRate: matchesPlayed > 0 ? raw.wins / matchesPlayed : 0,
    recentForm: raw.recentForm,
    achievedAt: raw.achievedAt,
  };
}

/** Derive a public handle without exposing an email address (BR-33). */
function publicHandleFromEmail(email: string): string {
  const local = email.split('@')[0]?.trim() || 'KyThu';
  return local.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 20) || 'KyThu';
}

interface StoredCookie {
  email: string;
  expiresAt: number | null;
}

interface StoredAccount {
  email: string;
  elo: number;
}

function signedInRawPlayer(
  storage: KeyValueStorage,
  sessionStorage: KeyValueStorage,
  now: number,
): RawPlayer | null {
  const cookie =
    readJson<StoredCookie>(sessionStorage, MOCK_AUTH_KEY) ??
    readJson<StoredCookie>(storage, MOCK_AUTH_KEY);
  if (!cookie || (cookie.expiresAt !== null && cookie.expiresAt <= now)) return null;
  const accounts = readJson<Record<string, StoredAccount>>(storage, MOCK_ACCOUNTS_KEY);
  const acc = accounts?.[cookie.email];
  if (!acc) return null;
  return {
    nickname: publicHandleFromEmail(acc.email),
    elo: acc.elo,
    wins: 12,
    draws: 3,
    losses: 8,
    recentForm: ['WIN', 'WIN', 'LOSS', 'WIN', 'DRAW'],
    achievedAt: new Date(now).toISOString(),
    isCurrentUser: true,
  };
}

export function createMockLeaderboardService(
  opts: {
    storage?: KeyValueStorage;
    sessionStorage?: KeyValueStorage;
    latencyMs?: number;
    now?: () => number;
  } = {},
): LeaderboardService {
  const storage = opts.storage ?? safeBrowserStorage(() => window.localStorage);
  const sessionStorage = opts.sessionStorage ?? safeBrowserStorage(() => window.sessionStorage);
  const latencyMs = opts.latencyMs ?? Number(import.meta.env.VITE_MOCK_LATENCY_MS ?? 300);
  const now = opts.now ?? Date.now;

  return {
    async list(query: LeaderboardQuery): Promise<LeaderboardPageResponse> {
      await delay(latencyMs);

      if (!LEADERBOARD_TIER_FILTERS.includes(query.tier)) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid tier filter', {
          field: 'tier',
          allowed: LEADERBOARD_TIER_FILTERS,
        });
      }
      if (!Number.isInteger(query.page) || query.page < 1) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid page', { field: 'page' });
      }
      if (
        !Number.isInteger(query.pageSize) ||
        query.pageSize < 1 ||
        query.pageSize > LEADERBOARD_PAGE_SIZE_MAX
      ) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid pageSize', { field: 'pageSize' });
      }

      const t = now();
      if (storage.getItem(MOCK_EMPTY_LEADERBOARD_KEY) === '1') {
        return {
          items: [],
          podium: [],
          me: null,
          page: query.page,
          pageSize: query.pageSize || LEADERBOARD_PAGE_SIZE_DEFAULT,
          total: 0,
          updatedAt: new Date(t).toISOString(),
        };
      }

      const currentUser = signedInRawPlayer(storage, sessionStorage, t);
      const pool = currentUser ? [...DEMO_PLAYERS, currentUser] : [...DEMO_PLAYERS];
      const sorted = [...pool].sort(compareLeaderboardEntries);
      const ranked = sorted.map((player, index) => toEntry(player, index + 1));

      const podium = ranked.slice(0, 3);
      const meIndex = sorted.findIndex((player) => player.isCurrentUser);
      const me = meIndex >= 0 ? (ranked[meIndex] ?? null) : null;

      const needle = query.q?.trim().toLowerCase() ?? '';
      const filtered = ranked.filter((entry) => {
        if (entry.rank > LEADERBOARD_TOP_LIMIT) return false;
        if (query.tier !== 'ALL' && entry.tier !== query.tier) return false;
        if (needle && !entry.nickname.toLowerCase().includes(needle)) return false;
        return true;
      });

      const start = (query.page - 1) * query.pageSize;
      return {
        items: filtered.slice(start, start + query.pageSize),
        podium,
        me,
        page: query.page,
        pageSize: query.pageSize,
        total: filtered.length,
        updatedAt: new Date(t).toISOString(),
      };
    },
  };
}
