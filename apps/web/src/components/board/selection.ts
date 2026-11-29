import { generateLegalMoves, getPiece, type Board, type Position } from '@xiangqi/rules';
import type { Side, Square } from '@xiangqi/shared';

export function isSameSquare(a: Square | null | undefined, b: Square | null | undefined): boolean {
  if (!a || !b) return false;
  return a.file === b.file && a.rank === b.rank;
}

export function squareKey(square: Square): string {
  return `${square.file}-${square.rank}`;
}

/**
 * Resolves the next selected square when the user clicks a board square (US-19 / SCRUM-157).
 * Enforces FR-08: only the current player's own pieces can be selected, and only on their turn.
 * Clicking the selected piece again deselects it; clicking another friendly piece switches selection;
 * clicking an empty square or opponent piece clears the selection.
 */
export function resolvePieceSelection(params: {
  board: Board;
  turn: Side;
  mySide: Side;
  selectedSquare: Square | null;
  clickedSquare: Square;
}): Square | null {
  const { board, turn, mySide, selectedSquare, clickedSquare } = params;
  if (turn !== mySide) return null;

  if (isSameSquare(selectedSquare, clickedSquare)) {
    return null;
  }

  const piece = getPiece(board, clickedSquare);
  if (piece && piece.side === mySide) {
    return clickedSquare;
  }

  return null;
}

/** Legal destinations for `mySide`'s piece on `from`; empty when it is not their turn or piece. */
export function legalMovesFor(position: Position, mySide: Side, from: Square): Square[] {
  if (position.turn !== mySide) return [];
  const piece = getPiece(position.board, from);
  if (!piece || piece.side !== mySide) return [];
  return generateLegalMoves(position.board, from);
}

/** Legal destinations for the selected piece from the shared rules engine (FR-08, NFR-01). */
export function getLegalMovesForSelection(params: {
  board: Board;
  turn: Side;
  mySide: Side;
  selectedSquare: Square | null;
}): Square[] {
  const { board, turn, mySide, selectedSquare } = params;
  return selectedSquare ? legalMovesFor({ board, turn }, mySide, selectedSquare) : [];
}
