import { Injectable } from '@nestjs/common';
import type { LeaderboardEntry } from '@xiangqi/shared';
import { PrismaService } from '../../database/prisma.service';

/** One ranked row as stored; the service derives tier, matchesPlayed and winRate. */
export type LeaderboardRow = Omit<
  LeaderboardEntry,
  'tier' | 'matchesPlayed' | 'winRate' | 'achievedAt'
> & {
  achievedAt: string;
  bucket: 'items' | 'podium' | 'me';
};

export interface LeaderboardSlice {
  /** Elo range of the tier filter: minElo <= elo < maxElo. */
  minElo: number;
  maxElo: number;
  /** Only global ranks up to this are listed (podium and `me` ignore it). */
  topLimit: number;
  /** Case-insensitive nickname substring; '' matches everyone. */
  search: string;
  limit: number;
  offset: number;
  /** Signed-in account whose own row is returned in the `me` bucket, if ranked. */
  accountId: string | null;
}

/**
 * Ranks only accounts with at least one settled ranked match, in the AC-28 order
 * (elo DESC, wins DESC, achievedAt ASC; account_id breaks full ties).
 */
@Injectable()
export class LeaderboardRepository {
  constructor(private readonly db: PrismaService) {}

  async slice(s: LeaderboardSlice): Promise<{ total: number; rows: LeaderboardRow[] }> {
    const [result] = await this.db.$queryRaw<Array<{ total: number; rows: LeaderboardRow[] }>>`
      WITH ranked AS (
        SELECT account_id, elo, ranked_wins AS wins, ranked_draws AS draws, ranked_losses AS losses,
          elo_achieved_at AS "achievedAt",
          CASE WHEN nickname IS NULL OR btrim(nickname) = '' OR strpos(nickname, '@') > 0
            THEN 'Kỳ thủ' ELSE nickname END AS nickname,
          row_number() OVER (
            ORDER BY elo DESC, ranked_wins DESC, elo_achieved_at ASC, account_id ASC
          )::integer AS rank
        FROM account
        WHERE ranked_wins + ranked_draws + ranked_losses > 0
      ), filtered AS (
        SELECT * FROM ranked WHERE rank <= ${s.topLimit} AND elo >= ${s.minElo} AND elo < ${s.maxElo}
          AND (${s.search} = '' OR strpos(lower(nickname), lower(${s.search})) > 0)
      ), selected AS (
        SELECT p.*, 'items' AS bucket FROM (
          SELECT * FROM filtered ORDER BY rank LIMIT ${s.limit} OFFSET ${s.offset}
        ) p
        UNION ALL
        SELECT top.*, 'podium' AS bucket FROM (SELECT * FROM ranked ORDER BY rank LIMIT 3) top
        UNION ALL
        SELECT r.*, 'me' AS bucket FROM ranked r WHERE r.account_id = ${s.accountId}::uuid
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
        ) ORDER BY s.rank), '[]'::jsonb) AS rows
      FROM selected s
    `;
    return result;
  }
}
