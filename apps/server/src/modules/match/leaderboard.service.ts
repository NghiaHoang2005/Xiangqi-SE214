import { Injectable } from '@nestjs/common';
import {
  ErrorCode,
  LEADERBOARD_PAGE_SIZE_DEFAULT,
  LEADERBOARD_PAGE_SIZE_MAX,
  LEADERBOARD_TIER_FILTERS,
  LEADERBOARD_TOP_LIMIT,
  tierForElo,
  type LeaderboardEntry,
  type LeaderboardPageResponse,
  type LeaderboardQuery,
  type LeaderboardTierFilter,
} from '@xiangqi/shared';
import { DomainException } from '../../common/domain.exception';
import { LeaderboardRepository, type LeaderboardRow } from './leaderboard.repository';

const INT_MIN = -2_147_483_648;
const INT_LIMIT = 2_147_483_648;

/** Elo range per tier filter, minElo <= elo < maxElo; matches tierForElo. */
const TIER_RANGE: Record<LeaderboardTierFilter, [minElo: number, maxElo: number]> = {
  ALL: [INT_MIN, INT_LIMIT],
  GRANDMASTER: [2400, INT_LIMIT],
  MASTER: [2100, 2400],
  EXPERT: [1800, 2100],
  INTERMEDIATE: [1400, 1800],
  NOVICE: [INT_MIN, 1400],
};

function invalid(field: string, allowed?: readonly (string | number)[]): never {
  throw new DomainException(ErrorCode.VALIDATION_FAILED, undefined, undefined, { field, allowed });
}

function positiveInt(value: unknown, fallback: number, max: number, field: string): number {
  if (value === undefined) return fallback;
  const n = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : 0;
  if (!Number.isSafeInteger(n) || n < 1 || n > max) invalid(field);
  return n;
}

/** Validates raw query-string values into a LeaderboardQuery (400 VALIDATION_FAILED otherwise). */
export function parseLeaderboardQuery(query: Record<string, unknown>): LeaderboardQuery {
  const pageSize = positiveInt(
    query.pageSize,
    LEADERBOARD_PAGE_SIZE_DEFAULT,
    LEADERBOARD_PAGE_SIZE_MAX,
    'pageSize',
  );
  const page = positiveInt(query.page, 1, Math.floor(2_147_483_647 / pageSize), 'page');
  const tier = LEADERBOARD_TIER_FILTERS.find((entry) => entry === (query.tier ?? 'ALL'));
  if (!tier) invalid('tier', LEADERBOARD_TIER_FILTERS);
  if (query.q !== undefined && (typeof query.q !== 'string' || query.q.length > 128)) invalid('q');
  const q = typeof query.q === 'string' ? query.q.trim() : '';
  return { page, pageSize, tier, ...(q ? { q } : {}) };
}

function toEntry(stored: LeaderboardRow): LeaderboardEntry {
  const { bucket, ...row } = stored;
  void bucket;
  const matchesPlayed = row.wins + row.draws + row.losses;
  return {
    ...row,
    achievedAt: new Date(row.achievedAt).toISOString(),
    tier: tierForElo(row.elo),
    matchesPlayed,
    winRate: matchesPlayed ? row.wins / matchesPlayed : 0,
  };
}

/** Public Elo leaderboard (US-44, FR-38, AC-28). */
@Injectable()
export class LeaderboardService {
  constructor(private readonly repository: LeaderboardRepository) {}

  /** `accountId` is the signed-in caller, or null for guests and visitors. */
  async page(query: LeaderboardQuery, accountId: string | null): Promise<LeaderboardPageResponse> {
    const [minElo, maxElo] = TIER_RANGE[query.tier];
    const { total, rows } = await this.repository.slice({
      minElo,
      maxElo,
      topLimit: LEADERBOARD_TOP_LIMIT,
      search: query.q ?? '',
      limit: query.pageSize,
      offset: (query.page - 1) * query.pageSize,
      accountId,
    });
    const items = rows.filter((row) => row.bucket === 'items').map(toEntry);
    const podium = rows.filter((row) => row.bucket === 'podium').map(toEntry);
    const me = rows.find((row) => row.bucket === 'me');
    return {
      items,
      podium,
      me: me ? toEntry(me) : null,
      page: query.page,
      pageSize: query.pageSize,
      total,
      updatedAt: new Date().toISOString(),
    };
  }
}
