/**
 * Public Elo leaderboard (US-44, UC-20, FR-38, BR-33, AC-28).
 * REST under `/api/leaderboard`, documented in docs/api-leaderboard.md.
 * Never exposes account emails, tokens, or authentication metadata.
 */

export const LEADERBOARD_TIERS = [
  'GRANDMASTER',
  'MASTER',
  'EXPERT',
  'INTERMEDIATE',
  'NOVICE',
] as const;

export type LeaderboardTier = (typeof LEADERBOARD_TIERS)[number];
export type LeaderboardTierFilter = LeaderboardTier | 'ALL';

export const LEADERBOARD_TIER_FILTERS = ['ALL', ...LEADERBOARD_TIERS] as const;

export const LEADERBOARD_PAGE_SIZE_DEFAULT = 10;
export const LEADERBOARD_PAGE_SIZE_MAX = 50;
/** Only the global top N ranks are listed in `items`; `me` still carries the caller's real rank. */
export const LEADERBOARD_TOP_LIMIT = 100;

export type LeaderboardFormOutcome = 'WIN' | 'DRAW' | 'LOSS';

export interface LeaderboardQuery {
  page: number;
  pageSize: number;
  tier: LeaderboardTierFilter;
  q?: string;
}

export interface LeaderboardEntry {
  /** 1-based global rank ordered by elo DESC, wins DESC, achievedAt ASC. */
  rank: number;
  /** Public player display name (nickname); never an email address or token. */
  nickname: string;
  elo: number;
  tier: LeaderboardTier;
  matchesPlayed: number;
  wins: number;
  draws: number;
  losses: number;
  /** wins / matchesPlayed in 0..1; 0 when matchesPlayed is 0. */
  winRate: number;
  /** Up to five latest ranked match outcomes, newest first. */
  recentForm: LeaderboardFormOutcome[];
  /** ISO 8601 timestamp when the player reached their current Elo (tie-breaker). */
  achievedAt: string;
}

export interface LeaderboardPageResponse {
  items: LeaderboardEntry[];
  /** Global top 3 entries (for the podium), independent of table paging/filters. */
  podium: LeaderboardEntry[];
  /** Signed-in player's global ranking if they have an account; null for guests. */
  me: LeaderboardEntry | null;
  page: number;
  pageSize: number;
  total: number;
  updatedAt: string;
}

/** Mock Elo tier thresholds (pending backend confirmation). */
export function tierForElo(elo: number): LeaderboardTier {
  if (elo >= 2400) return 'GRANDMASTER';
  if (elo >= 2100) return 'MASTER';
  if (elo >= 1800) return 'EXPERT';
  if (elo >= 1400) return 'INTERMEDIATE';
  return 'NOVICE';
}

export type LeaderboardSortable = Pick<
  LeaderboardEntry,
  'elo' | 'wins' | 'achievedAt' | 'nickname'
>;

/**
 * AC-28 / US-44 canonical ordering:
 * 1. Higher Elo first
 * 2. More ranked wins first
 * 3. Earlier timestamp of reaching the rating first
 */
export function compareLeaderboardEntries(a: LeaderboardSortable, b: LeaderboardSortable): number {
  if (b.elo !== a.elo) return b.elo - a.elo;
  if (b.wins !== a.wins) return b.wins - a.wins;
  const timeDiff = Date.parse(a.achievedAt) - Date.parse(b.achievedAt);
  if (timeDiff !== 0) return timeDiff;
  return a.nickname.localeCompare(b.nickname);
}
