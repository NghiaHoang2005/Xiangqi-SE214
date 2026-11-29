import { describe, expect, it } from 'vitest';
import { getCheckState, INITIAL_FEN, parseFen } from './index';

const stateOf = (fen: string) => {
  const { board, turn } = parseFen(fen);
  return getCheckState(board, turn);
};

describe('getCheckState', () => {
  it('reports NONE for the opening position', () => {
    expect(stateOf(INITIAL_FEN)).toBe('NONE');
  });

  it('reports CHECK while the checked side still has a way out', () => {
    // Chariot e0 checks up file e; the black general escapes to f9 (d9 would face the red general).
    expect(stateOf('4k4/9/9/9/9/9/9/9/9/3KR4 b')).toBe('CHECK');
  });

  it('reports CHECKMATE when the check cannot be escaped, for either side', () => {
    // Chariot a9 checks along rank 9, chariot i8 covers rank 8.
    expect(stateOf('R3k4/8R/9/9/9/9/9/9/9/3K5 b')).toBe('CHECKMATE');
    // Mirror for Red; the black general on file d also covers d0 (flying general).
    expect(stateOf('3k5/9/9/9/9/9/9/9/8r/r3K4 w')).toBe('CHECKMATE');
  });

  it('reports STALEMATE when the side to move is not in check but has no legal move', () => {
    // Rank 8 shut by the chariot on i8, d9 faces the red general, f9 covered by the chariot on f1.
    expect(stateOf('4k4/8R/9/9/9/9/9/9/5R3/3K5 b')).toBe('STALEMATE');
  });

  it('counts a move of any piece, not only the general', () => {
    // Same mating net, but the black chariot on a8 can capture the checking chariot on a9.
    expect(stateOf('R3k4/r7R/9/9/9/9/9/9/9/3K5 b')).toBe('CHECK');
  });
});
