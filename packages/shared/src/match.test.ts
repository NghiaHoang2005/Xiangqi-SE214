import { describe, expect, it } from 'vitest';
import { calculateEloSettlement } from './match';

describe('calculateEloSettlement', () => {
  it('computes symmetric ±16 on equal 1200 ratings when RED wins and 0 on draw', () => {
    expect(calculateEloSettlement(1200, 1200, 'RED')).toEqual({
      RED: { ratingBefore: 1200, ratingAfter: 1216, delta: 16 },
      BLACK: { ratingBefore: 1200, ratingAfter: 1184, delta: -16 },
    });

    expect(calculateEloSettlement(1200, 1200, null)).toEqual({
      RED: { ratingBefore: 1200, ratingAfter: 1200, delta: 0 },
      BLACK: { ratingBefore: 1200, ratingAfter: 1200, delta: 0 },
    });
  });

  it('uses E = 1 / (1 + 10^((Rb - Ra)/400)) and K = 32 for unequal ratings', () => {
    const settled = calculateEloSettlement(1200, 1400, 'RED');
    expect(settled.RED).toEqual({ ratingBefore: 1200, ratingAfter: 1224, delta: 24 });
    expect(settled.BLACK).toEqual({ ratingBefore: 1400, ratingAfter: 1376, delta: -24 });
  });
});
