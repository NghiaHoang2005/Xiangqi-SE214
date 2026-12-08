import { describe, expect, it } from 'vitest';
import { END_REASONS } from '@xiangqi/shared';
import { describeResult } from './matchResult';

describe('describeResult', () => {
  it('tells the winner and the loser apart, with the reason in words', () => {
    const result = { winner: 'RED', endReason: 'CHECKMATE' } as const;

    expect(describeResult(result, 'RED')).toEqual({
      outcome: 'WIN',
      title: 'Bạn đã thắng!',
      reason: 'Chiếu bí: Đối thủ không còn nước thoát.',
    });
    expect(describeResult(result, 'BLACK')).toEqual({
      outcome: 'LOSS',
      title: 'Bạn đã thua',
      reason: 'Chiếu bí: Bạn không còn nước thoát.',
    });
  });

  it('reports a draw without a winner or loser', () => {
    expect(describeResult({ winner: null, endReason: 'DRAW_AGREEMENT' }, 'RED')).toEqual({
      outcome: 'DRAW',
      title: 'Ván đấu hòa',
      reason: 'Hai bên đã thỏa thuận hòa.',
    });
  });

  it('names the sides when the viewer has no seat', () => {
    expect(describeResult({ winner: 'BLACK', endReason: 'TIMEOUT' }, null)).toEqual({
      outcome: 'NEUTRAL',
      title: 'Phe Đen thắng',
      reason: 'Phe Đỏ đã hết giờ.',
    });
  });

  it('words every end reason of FR-19', () => {
    for (const endReason of END_REASONS) {
      const winner = endReason === 'DRAW_AGREEMENT' ? null : 'RED';
      expect(describeResult({ winner, endReason }, 'BLACK').reason.length).toBeGreaterThan(0);
    }
    expect(describeResult({ winner: 'RED', endReason: 'RESIGN' }, 'BLACK').reason).toBe(
      'Bạn đã đầu hàng.',
    );
    expect(describeResult({ winner: 'RED', endReason: 'DISCONNECT_FORFEIT' }, 'RED').reason).toBe(
      'Đối thủ mất kết nối quá thời hạn cho phép nên bị xử thua.',
    );
  });
});
