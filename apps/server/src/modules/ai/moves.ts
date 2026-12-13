import { generateLegalMoves, getPiece, setPiece, type Position } from '@xiangqi/rules';
import { indexToSquare, type Piece, type Square } from '@xiangqi/shared';
import { materialValue } from './evaluation';

export interface AiMove {
  from: Square;
  to: Square;
}

interface LegalMove {
  move: AiMove;
  piece: Piece;
}

export function* legalMoves({ board, turn }: Position): Generator<LegalMove> {
  for (const [index, piece] of board.entries()) {
    if (piece?.side !== turn) continue;
    const from = indexToSquare(index);
    for (const to of generateLegalMoves(board, from)) {
      yield { move: { from, to }, piece };
    }
  }
}

/** Most valuable victim first, then least valuable attacker. Quiet moves keep engine order. */
export function orderedLegalMoves(position: Position): LegalMove[] {
  const ranked = Array.from(legalMoves(position), (candidate) => {
    const target = getPiece(position.board, candidate.move.to);
    return {
      candidate,
      victim: target ? materialValue(target.type) : -1,
      attacker: target ? materialValue(candidate.piece.type) : 0,
    };
  });
  ranked.sort((a, b) => b.victim - a.victim || a.attacker - b.attacker);
  return ranked.map(({ candidate }) => candidate);
}

export function playMove({ board, turn }: Position, { move, piece }: LegalMove): Position {
  return {
    board: setPiece(setPiece(board, move.from, null), move.to, piece),
    turn: turn === 'RED' ? 'BLACK' : 'RED',
  };
}
