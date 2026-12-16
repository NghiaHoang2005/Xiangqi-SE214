import {
  createInitialPosition,
  evaluateGameEnd,
  generateLegalMoves,
  getPiece,
  parseFen,
  setPiece,
  type Board,
} from '@xiangqi/rules';
import { describe, expect, it } from 'vitest';
import { AiService, type AiMove } from './ai.service';
import { evaluatePosition } from './evaluation';

const square = (file: number, rank: number) => ({ file, rank });
const play = (board: Board, { from, to }: AiMove) =>
  setPiece(setPiece(board, from, null), to, getPiece(board, from));

describe('SCRUM-185 position evaluation', () => {
  it('scores equal material and mirrored positions equally', () => {
    const { board } = createInitialPosition();
    expect(evaluatePosition(board, 'RED')).toBe(0);
    expect(evaluatePosition(board, 'BLACK')).toBe(0);
  });

  it('values a chariot above a horse in the same square and scores from the chosen side', () => {
    const chariot = parseFen('3k5/9/9/9/9/9/9/9/9/R3K4 w').board;
    const horse = parseFen('3k5/9/9/9/9/9/9/9/9/N3K4 w').board;
    const redScore = evaluatePosition(chariot, 'RED');
    expect(redScore).toBeGreaterThan(evaluatePosition(horse, 'RED'));
    expect(evaluatePosition(chariot, 'BLACK')).toBe(-redScore);
  });

  it.each([
    ['RED', '3k5/9/9/9/9/2P6/9/9/9/4K4 w', '3k5/9/9/9/2P6/9/9/9/9/4K4 w'],
    ['BLACK', '4k4/9/9/9/2p6/9/9/9/9/3K5 b', '4k4/9/9/9/9/2p6/9/9/9/3K5 b'],
  ] as const)(
    'rewards a %s soldier crossing the river with unchanged material',
    (side, before, after) => {
      expect(evaluatePosition(parseFen(after).board, side)).toBeGreaterThan(
        evaluatePosition(parseFen(before).board, side),
      );
    },
  );
});

describe('SCRUM-185 Easy AI', () => {
  const ai = new AiService();

  it.each(['RED', 'BLACK'] as const)(
    'uses a legal move for %s without changing the position',
    (turn) => {
      const position = { ...createInitialPosition(), turn };
      const before = structuredClone(position);
      const move = ai.chooseEasyMove(position);
      if (!move) throw new Error('Expected a move in the starting position');

      expect(getPiece(position.board, move.from)?.side).toBe(turn);
      expect(generateLegalMoves(position.board, move.from)).toContainEqual(move.to);
      expect(position).toEqual(before);
    },
  );

  it('blocks check instead of taking a horse with a move that leaves the general in check', () => {
    const position = parseFen('3k5/9/9/4r4/n8/9/R8/5r3/9/4K4 w');
    expect(ai.chooseEasyMove(position)).toEqual({ from: square(0, 3), to: square(4, 3) });
  });

  it('scores one ply and takes the higher material even when the opponent can recapture', () => {
    const position = parseFen('3k5/9/r8/9/r8/9/R1p6/9/9/4K4 w');
    const expected: AiMove = { from: square(0, 3), to: square(0, 5) };
    expect(ai.chooseEasyMove(position)).toEqual(expected);

    const next = play(position.board, expected);
    expect(generateLegalMoves(next, square(0, 7))).toContainEqual(expected.to);
  });

  it('chooses an immediate win over a capture with a higher static score', () => {
    const position = parseFen('3k5/9/9/9/9/9/P8/r4r3/9/4K4 b');
    const move = ai.chooseEasyMove(position);
    if (!move) throw new Error('Expected an immediate winning move');
    const winningBoard = play(position.board, move);
    const capture = { from: square(0, 2), to: square(0, 3) };
    const captureBoard = play(position.board, capture);

    expect(generateLegalMoves(position.board, capture.from)).toContainEqual(capture.to);
    expect(evaluateGameEnd({ board: captureBoard, turn: 'RED' }).end).toBeNull();
    expect(evaluatePosition(captureBoard, 'BLACK')).toBeGreaterThan(
      evaluatePosition(winningBoard, 'BLACK'),
    );
    expect(evaluateGameEnd({ board: winningBoard, turn: 'RED' }).end?.winner).toBe('BLACK');
  });

  it.each([
    ['checkmate', '3k5/9/9/9/9/9/9/9/4rr3/4K4 w'],
    ['stalemate', '3k5/9/9/9/9/9/9/9/5r3/4K4 w'],
  ])('returns null in %s', (_name, fen) => {
    expect(ai.chooseEasyMove(parseFen(fen))).toBeNull();
  });
});
