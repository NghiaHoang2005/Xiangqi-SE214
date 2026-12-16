import type { EndReason, MatchResult, Side } from '@xiangqi/shared';

export type MatchOutcome = 'WIN' | 'LOSS' | 'DRAW' | 'NEUTRAL';

export interface ResultView {
  outcome: MatchOutcome;
  /** Headline, never colour-only (NFR-16). */
  title: string;
  /** The end reason in words (FR-19, AC-07). */
  reason: string;
}

const SIDE_NAME: Record<Side, string> = { RED: 'Phe Đỏ', BLACK: 'Phe Đen' };

/** Who the sentence is about: "Bạn" / "Đối thủ" for a seated player, else the side name. */
function subject(side: Side, mySide: Side | null): string {
  if (mySide === null) return SIDE_NAME[side];
  return side === mySide ? 'Bạn' : 'Đối thủ';
}

function reasonText(reason: EndReason, loser: Side | null, mySide: Side | null): string {
  const who = loser ? subject(loser, mySide) : '';
  switch (reason) {
    case 'CHECKMATE':
      return loser ? `Chiếu bí: ${who} không còn nước thoát.` : 'Chiếu bí.';
    case 'STALEMATE':
      return loser ? `Hết nước đi: ${who} không còn nước đi hợp lệ.` : 'Hết nước đi hợp lệ.';
    case 'RESIGN':
      return loser ? `${who} đã đầu hàng.` : 'Một bên đã đầu hàng.';
    case 'DRAW_AGREEMENT':
      return 'Hai bên đã thỏa thuận hòa.';
    case 'TIMEOUT':
      return loser ? `${who} đã hết giờ.` : 'Một bên đã hết giờ.';
    case 'DISCONNECT_FORFEIT':
      return loser
        ? `${who} mất kết nối quá thời hạn cho phép nên bị xử thua.`
        : 'Một bên mất kết nối quá thời hạn cho phép.';
  }
}

/** Turns the server result into the texts of the result screen (UC-13, FR-19). */
export function describeResult(result: MatchResult, mySide: Side | null): ResultView {
  const { winner, endReason } = result;
  const loser: Side | null = winner ? (winner === 'RED' ? 'BLACK' : 'RED') : null;
  const reason = reasonText(endReason, loser, mySide);
  if (winner === null) return { outcome: 'DRAW', title: 'Ván đấu hòa', reason };
  if (mySide === null) return { outcome: 'NEUTRAL', title: `${SIDE_NAME[winner]} thắng`, reason };
  return winner === mySide
    ? { outcome: 'WIN', title: 'Bạn đã thắng!', reason }
    : { outcome: 'LOSS', title: 'Bạn đã thua', reason };
}
