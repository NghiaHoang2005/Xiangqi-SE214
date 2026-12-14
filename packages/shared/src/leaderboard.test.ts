import { describe, expect, it } from 'vitest';
import { compareLeaderboardEntries, tierForElo } from './leaderboard';

describe('leaderboard shared helpers', () => {
  it('sorts by elo DESC, then wins DESC, then achievedAt ASC (AC-28)', () => {
    const entries = [
      { nickname: 'Later', elo: 2000, wins: 30, achievedAt: '2026-11-10T10:00:00Z' },
      { nickname: 'FewerWins', elo: 2000, wins: 25, achievedAt: '2026-11-01T10:00:00Z' },
      { nickname: 'HigherElo', elo: 2100, wins: 10, achievedAt: '2026-11-15T10:00:00Z' },
      { nickname: 'Earlier', elo: 2000, wins: 30, achievedAt: '2026-11-05T10:00:00Z' },
    ];
    const sorted = [...entries].sort(compareLeaderboardEntries);
    expect(sorted.map((e) => e.nickname)).toEqual(['HigherElo', 'Earlier', 'Later', 'FewerWins']);
  });

  it('maps Elo thresholds to mock tiers', () => {
    expect(tierForElo(2685)).toBe('GRANDMASTER');
    expect(tierForElo(2150)).toBe('MASTER');
    expect(tierForElo(1800)).toBe('EXPERT');
    expect(tierForElo(1450)).toBe('INTERMEDIATE');
    expect(tierForElo(1200)).toBe('NOVICE');
  });
});
