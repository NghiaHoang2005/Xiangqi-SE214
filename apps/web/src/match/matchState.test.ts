import { createInitialPosition, INITIAL_FEN, parseFen, stateHash, toFen } from '@xiangqi/rules';
import type { MatchSnapshot, MoveAcceptedPayload } from '@xiangqi/shared';
import { describe, expect, it } from 'vitest';
import { tryLocalMove } from './clientRules';
import {
  applyGameEnded,
  applyMoveAccepted,
  missingPieces,
  shouldReplaceWith,
  sideOf,
  stateFromSnapshot,
  type MatchState,
} from './matchState';

const MATCH_ID = 'm1';

function snapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    matchId: MATCH_ID,
    mode: 'PVP',
    version: 0,
    status: 'IN_PROGRESS',
    timeControl: { initialMinutes: 10, incrementSeconds: 5 },
    players: {
      RED: { guestId: 'g-red', nickname: null },
      BLACK: { guestId: 'g-black', nickname: 'Bo' },
    },
    turn: 'RED',
    fen: INITIAL_FEN,
    stateHash: stateHash(parseFen(INITIAL_FEN)),
    checkState: 'NONE',
    lastMove: null,
    clocks: { redMs: 600_000, blackMs: 600_000 },
    serverTime: '2026-11-29T00:00:00.000Z',
    result: null,
    ...overrides,
  };
}

const CANNON_FROM = { file: 1, rank: 2 };
const CANNON_TO = { file: 4, rank: 2 };

function cannonMove(overrides: Partial<MoveAcceptedPayload> = {}): MoveAcceptedPayload {
  const { position } = tryLocalMove(createInitialPosition(), 'RED', CANNON_FROM, CANNON_TO)!;
  return {
    matchId: MATCH_ID,
    moveId: 'move-1',
    ply: 1,
    version: 1,
    actorType: 'HUMAN',
    side: 'RED',
    from: CANNON_FROM,
    to: CANNON_TO,
    capture: null,
    turn: 'BLACK',
    checkState: 'NONE',
    fen: toFen(position),
    stateHash: stateHash(position),
    clocks: { redMs: 602_000, blackMs: 600_000 },
    committedAt: '2026-11-29T00:00:03.000Z',
    ...overrides,
  };
}

const start = (): MatchState => stateFromSnapshot(snapshot())!;

describe('stateFromSnapshot', () => {
  it('reads the board and does not animate a move loaded from a snapshot', () => {
    const state = start();
    expect(state.position.turn).toBe('RED');
    expect(state.ply).toBe(0);
    expect(state.lastMoveIsLive).toBe(false);

    const reloaded = stateFromSnapshot(
      snapshot({ version: 3, lastMove: { from: CANNON_FROM, to: CANNON_TO } }),
    )!;
    expect(reloaded.lastMoveIsLive).toBe(false);
    expect(reloaded.ply).toBeNull();
  });

  it('keeps the move count for a snapshot at the same version, e.g. after a rejection', () => {
    const update = applyMoveAccepted(start(), cannonMove());
    if (update.kind !== 'applied') throw new Error('expected applied');
    const lastMove = { from: CANNON_FROM, to: CANNON_TO };
    const { fen, stateHash: hash } = cannonMove();
    const same = snapshot({ version: 1, turn: 'BLACK', fen, stateHash: hash, lastMove });

    expect(stateFromSnapshot(same, update.state)!.ply).toBe(1);
    expect(stateFromSnapshot({ ...same, version: 2 }, update.state)!.ply).toBeNull();
    expect(stateFromSnapshot({ ...same, matchId: 'other' }, update.state)!.ply).toBeNull();
  });

  it('returns null for a board it cannot read', () => {
    expect(stateFromSnapshot(snapshot({ fen: 'not a fen' }))).toBeNull();
  });
});

describe('applyMoveAccepted', () => {
  it('applies the server board, last move, ply and clocks', () => {
    const update = applyMoveAccepted(start(), cannonMove());
    expect(update.kind).toBe('applied');
    if (update.kind !== 'applied') return;
    expect(update.state).toMatchObject({
      version: 1,
      ply: 1,
      lastMove: { from: CANNON_FROM, to: CANNON_TO },
      lastMoveIsLive: true,
      clocks: { redMs: 602_000, blackMs: 600_000 },
    });
    expect(update.state.position.turn).toBe('BLACK');
    expect(update.state.position.board[4 + 2 * 9]).toEqual({ side: 'RED', type: 'CANNON' });
  });

  it('ignores the second copy of a move (Ack and broadcast) and other matches', () => {
    const update = applyMoveAccepted(start(), cannonMove());
    if (update.kind !== 'applied') throw new Error('expected applied');
    expect(applyMoveAccepted(update.state, cannonMove()).kind).toBe('ignored');
    expect(applyMoveAccepted(start(), cannonMove({ matchId: 'other' })).kind).toBe('ignored');
  });

  it('applies a move after a version gap, since fen is the whole board', () => {
    expect(applyMoveAccepted(start(), cannonMove({ version: 4, ply: 3 })).kind).toBe('applied');
  });

  it('asks for a resync when the hash does not match the board (NFR-06)', () => {
    expect(applyMoveAccepted(start(), cannonMove({ stateHash: 'deadbeef' })).kind).toBe('resync');
    expect(applyMoveAccepted(start(), cannonMove({ fen: 'broken' })).kind).toBe('resync');
  });
});

describe('shouldReplaceWith', () => {
  it('never rolls back past an applied move', () => {
    const update = applyMoveAccepted(start(), cannonMove());
    if (update.kind !== 'applied') throw new Error('expected applied');
    expect(shouldReplaceWith(update.state, snapshot({ version: 0 }))).toBe(false);
    expect(shouldReplaceWith(update.state, snapshot({ version: 1 }))).toBe(true);
    expect(shouldReplaceWith(update.state, snapshot({ matchId: 'other' }))).toBe(true);
    expect(shouldReplaceWith(null, snapshot())).toBe(true);
  });
});

describe('applyGameEnded', () => {
  it('finishes the match once', () => {
    const ended = applyGameEnded(start(), {
      matchId: MATCH_ID,
      version: 2,
      winner: 'BLACK',
      endReason: 'TIMEOUT',
      clocks: { redMs: 0, blackMs: 500_000 },
      endedAt: '2026-11-29T00:10:00.000Z',
    });
    expect(ended).toMatchObject({
      status: 'FINISHED',
      version: 2,
      result: { winner: 'BLACK', endReason: 'TIMEOUT' },
    });
  });
});

describe('sideOf and missingPieces', () => {
  it('finds the guest seat', () => {
    expect(sideOf(start(), 'g-black')).toBe('BLACK');
    expect(sideOf(start(), 'someone')).toBeNull();
  });

  it('lists the pieces no longer on the board', () => {
    const { board } = createInitialPosition();
    expect(missingPieces(board, 'BLACK')).toEqual([]);
    const capture = tryLocalMove(createInitialPosition(), 'RED', CANNON_FROM, {
      file: 1,
      rank: 9,
    })!;
    expect(missingPieces(capture.position.board, 'BLACK')).toEqual([
      { side: 'BLACK', type: 'HORSE' },
    ]);
  });
});
