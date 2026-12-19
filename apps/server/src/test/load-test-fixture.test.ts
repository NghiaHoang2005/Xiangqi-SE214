import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  INITIAL_FEN,
  createInitialPosition,
  evaluateGameEnd,
  generateLegalMoves,
  getPiece,
  setPiece,
  stateHash,
  toFen,
  type Position,
} from '@xiangqi/rules';
import type { Side, Square } from '@xiangqi/shared';
import { describe, expect, it } from 'vitest';

interface FixtureMove {
  ply?: number;
  side?: Side;
  from: Square;
  to: Square;
  note: string;
}

interface LoadTestFixture {
  initialFen: string;
  expectedFinalFen: string;
  expectedFinalStateHash: string;
  thresholds: {
    rttP95Ms: number;
    submitMoveAcceptedP95Ms: number;
    reconnectP95Ms: number;
    aiTurnP95Ms: number;
  };
  moves: FixtureMove[];
  extensionCycle: FixtureMove[];
  aiOpeningMoves: FixtureMove[];
}

const FIXTURE_PATH = resolve(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'scripts',
  'load-test',
  'fixtures',
  'pvp-50-plies.json',
);

function applyLegalMove(position: Position, move: FixtureMove) {
  const piece = getPiece(position.board, move.from);
  expect(piece, `Missing piece at ${JSON.stringify(move.from)} (${move.note})`).not.toBeNull();
  expect(piece!.side).toBe(position.turn);
  if (move.side) expect(move.side).toBe(position.turn);

  const legalTargets = generateLegalMoves(position.board, move.from);
  expect(
    legalTargets.some((sq) => sq.file === move.to.file && sq.rank === move.to.rank),
    `Illegal move ${JSON.stringify(move.from)} -> ${JSON.stringify(move.to)} (${move.note})`,
  ).toBe(true);

  const captured = getPiece(position.board, move.to);
  const next: Position = {
    board: setPiece(setPiece(position.board, move.from, null), move.to, piece!),
    turn: position.turn === 'RED' ? 'BLACK' : 'RED',
  };
  const evaluation = evaluateGameEnd(next);
  return { piece: piece!, captured, next, evaluation };
}

describe('SCRUM-222 load-test Xiangqi fixture', () => {
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as LoadTestFixture;

  it('replays all 50 plies legally across all 7 piece types with captures and check', () => {
    expect(fixture.initialFen).toBe(INITIAL_FEN);
    expect(fixture.moves).toHaveLength(50);
    expect(fixture.thresholds).toEqual({
      rttP95Ms: 100,
      submitMoveAcceptedP95Ms: 500,
      reconnectP95Ms: 2000,
      aiTurnP95Ms: 2000,
    });

    let position = createInitialPosition();
    const pieceTypes = new Set<string>();
    let captures = 0;
    let checks = 0;

    fixture.moves.forEach((move, index) => {
      expect(move.ply).toBe(index + 1);
      const { piece, captured, next, evaluation } = applyLegalMove(position, move);
      pieceTypes.add(piece.type);
      if (captured) captures += 1;
      if (evaluation.checkState === 'CHECK') checks += 1;
      expect(evaluation.end, `Premature end at ply ${index + 1}`).toBeNull();
      position = next;
    });

    expect(pieceTypes.size).toBe(7);
    expect(captures).toBeGreaterThanOrEqual(1);
    expect(checks).toBeGreaterThanOrEqual(1);
    expect(toFen(position)).toBe(fixture.expectedFinalFen);
    expect(stateHash(position)).toBe(fixture.expectedFinalStateHash);

    // Verify extension cycle remains legal for extended runs (>50 plies/match).
    for (let repeat = 0; repeat < 3; repeat += 1) {
      for (const move of fixture.extensionCycle) {
        const { next, evaluation } = applyLegalMove(position, move);
        expect(evaluation.end).toBeNull();
        position = next;
      }
    }
    expect(toFen(position)).toBe(fixture.expectedFinalFen);
    expect(stateHash(position)).toBe(fixture.expectedFinalStateHash);
  });

  it('provides legal opening moves for PVE AI turns', () => {
    expect(fixture.aiOpeningMoves.length).toBeGreaterThanOrEqual(5);
    for (const move of fixture.aiOpeningMoves) {
      const { next, evaluation } = applyLegalMove(createInitialPosition(), move);
      expect(evaluation.end).toBeNull();
      expect(next.turn).toBe('BLACK');
    }
  });
});
