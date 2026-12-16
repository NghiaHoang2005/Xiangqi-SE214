import type { Board } from '@xiangqi/rules';
import {
  BOARD_FILES,
  BOARD_RANKS,
  indexToSquare,
  type Piece,
  type PieceType,
  type Side,
  type Square,
} from '@xiangqi/shared';

const MATERIAL_VALUE: Record<PieceType, number> = {
  GENERAL: 0, // The Rules Engine ends the game before a general can be captured.
  ADVISOR: 200,
  ELEPHANT: 200,
  HORSE: 400,
  CHARIOT: 900,
  CANNON: 450,
  SOLDIER: 100,
};

export function materialValue(type: PieceType): number {
  return MATERIAL_VALUE[type];
}

function positionBonus({ type, side }: Piece, { file, rank }: Square): number {
  const homeRank = side === 'RED' ? rank : BOARD_RANKS - 1 - rank;
  const centerFile = (BOARD_FILES - 1) / 2;
  const fileCentrality = centerFile - Math.abs(file - centerFile);
  const rankCentrality = Math.min(rank, BOARD_RANKS - 1 - rank);

  switch (type) {
    case 'GENERAL':
      return fileCentrality * 3 - homeRank * 8;
    case 'ADVISOR':
    case 'ELEPHANT':
      return fileCentrality * 4;
    case 'HORSE':
      return fileCentrality * 6 + rankCentrality * 6;
    case 'CHARIOT':
      return fileCentrality * 2 + rankCentrality * 3;
    case 'CANNON':
      return fileCentrality * 4 + rankCentrality * 3;
    case 'SOLDIER':
      // Crossing the river adds a new sideways attack and makes central files more valuable.
      return homeRank * 6 + (homeRank >= BOARD_RANKS / 2 ? 20 + fileCentrality * 3 : 0);
  }
}

/** Static material and position score. Positive values favor the requested side. */
export function evaluatePosition(board: Board, side: Side): number {
  let score = 0;
  for (const [index, piece] of board.entries()) {
    if (!piece) continue;
    const value = materialValue(piece.type) + positionBonus(piece, indexToSquare(index));
    score += piece.side === side ? value : -value;
  }
  return score;
}
