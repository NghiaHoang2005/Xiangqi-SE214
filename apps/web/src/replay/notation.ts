import { getPiece, parseFen, setPiece, type Board } from '@xiangqi/rules';
import type { PieceType, Side, Square } from '@xiangqi/shared';

const LETTER: Record<PieceType, string> = {
  CHARIOT: 'X',
  HORSE: 'M',
  ELEPHANT: 'T',
  ADVISOR: 'S',
  GENERAL: 'Tg',
  CANNON: 'P',
  SOLDIER: 'B',
};

const NAME: Record<PieceType, string> = {
  CHARIOT: 'Xe',
  HORSE: 'Mã',
  ELEPHANT: 'Tượng',
  ADVISOR: 'Sĩ',
  GENERAL: 'Tướng',
  CANNON: 'Pháo',
  SOLDIER: 'Binh',
};

/** Pieces that move diagonally: their tiến/thoái is followed by the target file, not a distance. */
const DIAGONAL = new Set<PieceType>(['HORSE', 'ELEPHANT', 'ADVISOR']);

/** Files are numbered 1..9 from each player's own right-hand side. */
const fileNumber = (file: number, side: Side) => (side === 'RED' ? 9 - file : file + 1);

export interface MoveNotation {
  /** e.g. "P2–5" */
  short: string;
  /** e.g. "Pháo 2 bình 5" */
  long: string;
}

/**
 * Vietnamese xiangqi notation of a move, read on the board before the move:
 * piece, file, then "." tiến / "/" thoái / "–" bình, then a distance or a file.
 * Two equal pieces on one file are told apart with "t" (trước, front) / "s" (sau, back).
 */
export function moveNotation(board: Board, move: { from: Square; to: Square }): MoveNotation {
  const piece = getPiece(board, move.from);
  if (!piece) return { short: '?', long: '?' };
  const { type, side } = piece;
  const forward = side === 'RED' ? 1 : -1;

  const twins: number[] = [];
  for (let rank = 0; rank < 10; rank++) {
    const p = getPiece(board, { file: move.from.file, rank });
    if (p && p.type === type && p.side === side) twins.push(rank);
  }
  let where = String(fileNumber(move.from.file, side));
  let whereLong = where;
  if (twins.length === 2) {
    const front = forward === 1 ? Math.max(...twins) : Math.min(...twins);
    const isFront = move.from.rank === front;
    where = isFront ? 't' : 's';
    whereLong = isFront ? 'trước' : 'sau';
  }

  const dRank = (move.to.rank - move.from.rank) * forward;
  let op: string;
  let verb: string;
  let target: number;
  if (dRank === 0) {
    op = '–';
    verb = 'bình';
    target = fileNumber(move.to.file, side);
  } else {
    op = dRank > 0 ? '.' : '/';
    verb = dRank > 0 ? 'tiến' : 'thoái';
    target = DIAGONAL.has(type) ? fileNumber(move.to.file, side) : Math.abs(dRank);
  }
  return {
    short: `${LETTER[type]}${where}${op}${target}`,
    long: `${NAME[type]} ${whereLong} ${verb} ${target}`,
  };
}

/** Every position of a replay: index 0 before the first move, index n after move n. */
export function replayBoards(initialFen: string, moves: { from: Square; to: Square }[]): Board[] {
  let board = parseFen(initialFen).board;
  const boards = [board];
  for (const m of moves) {
    board = setPiece(setPiece(board, m.from, null), m.to, getPiece(board, m.from));
    boards.push(board);
  }
  return boards;
}
