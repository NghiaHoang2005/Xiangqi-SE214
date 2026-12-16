import { Controller, Get, Query } from '@nestjs/common';
import {
  ErrorCode,
  LEADERBOARD_PAGE_SIZE_DEFAULT,
  LEADERBOARD_PAGE_SIZE_MAX,
  LEADERBOARD_TIER_FILTERS,
  tierForElo,
  type LeaderboardEntry,
  type LeaderboardPageResponse,
} from '@xiangqi/shared';
import { DomainException } from '../../common/domain.exception';
import { PrismaService } from '../../database/prisma.service';

const TIER_MIN = {
  ALL: -2147483648,
  GRANDMASTER: 2400,
  MASTER: 2100,
  EXPERT: 1800,
  INTERMEDIATE: 1400,
  NOVICE: -2147483648,
};
const TIER_UPPER = {
  ALL: 2147483648,
  GRANDMASTER: 2147483648,
  MASTER: 2400,
  EXPERT: 2100,
  INTERMEDIATE: 1800,
  NOVICE: 1400,
};

type RankingRow = Omit<LeaderboardEntry, 'tier' | 'matchesPlayed' | 'winRate'> & {
  bucket: 'items' | 'podium';
};

function invalid(field: string, allowed?: readonly unknown[]): never {
  throw new DomainException(ErrorCode.VALIDATION_FAILED, undefined, undefined, { field, allowed });
}

function readPage(value: unknown, fallback: number, max: number, field: string): number {
  if (value === undefined) return fallback;
  const n = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : 0;
  if (!Number.isSafeInteger(n) || n < 1 || n > max) invalid(field);
  return n;
}

@Controller('leaderboard')
export class LeaderboardController {
  constructor(private readonly db: PrismaService) {}

  @Get()
  async list(@Query() query: Record<string, unknown>): Promise<LeaderboardPageResponse> {
    const pageSize = readPage(
      query.pageSize,
      LEADERBOARD_PAGE_SIZE_DEFAULT,
      LEADERBOARD_PAGE_SIZE_MAX,
      'pageSize',
    );
    const page = readPage(query.page, 1, Math.floor(2_147_483_647 / pageSize), 'page');
    const tier = LEADERBOARD_TIER_FILTERS.find((entry) => entry === (query.tier ?? 'ALL'));
    if (!tier) invalid('tier', LEADERBOARD_TIER_FILTERS);
    if (query.q !== undefined && (typeof query.q !== 'string' || query.q.length > 128))
      invalid('q');
    const search = typeof query.q === 'string' ? query.q.trim() : '';
    const offset = (page - 1) * pageSize;
    const min = TIER_MIN[tier];
    const upper = TIER_UPPER[tier];
    const [result] = await this.db.$queryRaw<Array<{ total: number; entries: RankingRow[] }>>`
      WITH ranked AS (
        SELECT account_id, elo, ranked_wins AS wins, ranked_draws AS draws, ranked_losses AS losses,
          elo_achieved_at AS "achievedAt",
          CASE WHEN nickname IS NULL OR btrim(nickname) = '' OR strpos(nickname, '@') > 0
            THEN 'Kỳ thủ' ELSE nickname END AS nickname,
          row_number() OVER (
            ORDER BY elo DESC, ranked_wins DESC, elo_achieved_at ASC, account_id ASC
          )::integer AS rank
        FROM account
      ), filtered AS (
        SELECT * FROM ranked WHERE elo >= ${min} AND elo < ${upper}
          AND (${search} = '' OR strpos(lower(nickname), lower(${search})) > 0)
      ), selected AS (
        SELECT p.*, 'items' AS bucket FROM (
          SELECT * FROM filtered ORDER BY rank LIMIT ${pageSize} OFFSET ${offset}
        ) p
        UNION ALL
        SELECT top.*, 'podium' AS bucket FROM (SELECT * FROM ranked ORDER BY rank LIMIT 3) top
      )
      SELECT (SELECT count(*)::integer FROM filtered) AS total,
        COALESCE(jsonb_agg(jsonb_build_object(
          'bucket', s.bucket, 'rank', s.rank, 'nickname', s.nickname, 'elo', s.elo,
          'wins', s.wins, 'draws', s.draws, 'losses', s.losses, 'achievedAt', s."achievedAt",
          'recentForm', ARRAY(
            SELECT CASE WHEN winner IS NULL THEN 'DRAW'
              WHEN (winner = 'RED' AND red_account_id = s.account_id)
                OR (winner = 'BLACK' AND black_account_id = s.account_id) THEN 'WIN'
              ELSE 'LOSS' END
            FROM rating_settlement
            WHERE red_account_id = s.account_id OR black_account_id = s.account_id
            ORDER BY settled_at DESC, match_id DESC LIMIT 5
          )
        ) ORDER BY s.rank), '[]'::jsonb) AS entries
      FROM selected s
    `;
    const items: LeaderboardEntry[] = [];
    const podium: LeaderboardEntry[] = [];
    for (const { bucket, ...row } of result.entries) {
      const matchesPlayed = row.wins + row.draws + row.losses;
      const entry = {
        ...row,
        achievedAt: new Date(row.achievedAt).toISOString(),
        tier: tierForElo(row.elo),
        matchesPlayed,
        winRate: matchesPlayed ? row.wins / matchesPlayed : 0,
      };
      (bucket === 'items' ? items : podium).push(entry);
    }
    return {
      items,
      podium,
      me: null,
      page,
      pageSize,
      total: result.total,
      updatedAt: new Date().toISOString(),
    };
  }
}
