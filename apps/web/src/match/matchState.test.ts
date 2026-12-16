import { createInitialPosition, INITIAL_FEN, parseFen, stateHash, toFen } from '@xiangqi/rules';
import type { MatchSnapshot, MoveAcceptedPayload } from '@xiangqi/shared';
import { describe, expect, it } from 'vitest';
import { tryLocalMove } from './clientRules';
import {
  applyGameEnded,
  applyMoveAccepted,
  applySnapshot,
  mergeHistory,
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
    ply: 0,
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
      snapshot({ version: 4, ply: 3, lastMove: { from: CANNON_FROM, to: CANNON_TO } }),
    )!;
    expect(reloaded.lastMoveIsLive).toBe(false);
    expect(reloaded.ply).toBe(3);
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

const plies = (moves: readonly MoveAcceptedPayload[]) => moves.map((m) => m.ply);
const nthMove = (ply: number) => cannonMove({ ply, version: ply, moveId: `move-${ply}` });

describe('mergeHistory', () => {
  it('deduplicates by ply and keeps only the gap-free run from ply 1', () => {
    expect(plies(mergeHistory([nthMove(1), nthMove(2)], [nthMove(2), nthMove(3)]))).toEqual([
      1, 2, 3,
    ]);
    expect(plies(mergeHistory([nthMove(1)], [nthMove(3)]))).toEqual([1]);
    expect(plies(mergeHistory([nthMove(1), nthMove(2)], [], 1))).toEqual([1]);
  });

  it('records each applied move, so history.length is the JoinMatch cursor', () => {
    const update = applyMoveAccepted(start(), cannonMove());
    if (update.kind !== 'applied') throw new Error('expected applied');
    expect(plies(update.state.history)).toEqual([1]);

    const gap = applyMoveAccepted(start(), cannonMove({ version: 4, ply: 3 }));
    if (gap.kind !== 'applied') throw new Error('expected applied');
    expect(gap.state.history).toEqual([]);
  });
});

describe('applySnapshot', () => {
  const position = { lastMove: { from: CANNON_FROM, to: CANNON_TO } };

  it('replaces the board from the snapshot and merges catch-up history without replaying it', () => {
    const first = applySnapshot(null, { ...snapshot(), history: [] });
    if (first.kind !== 'replaced') throw new Error('expected replaced');

    const resumed = applySnapshot(first.state, {
      ...snapshot({ version: 2, ply: 2, ...position, fen: nthMove(2).fen }),
      history: [nthMove(1), nthMove(2)],
    });

    expect(resumed.kind).toBe('replaced');
    if (resumed.kind !== 'replaced') return;
    expect(resumed.state).toMatchObject({ version: 2, ply: 2, lastMoveIsLive: false });
    expect(plies(resumed.state.history)).toEqual([1, 2]);
  });

  it('keeps known history when a rejection snapshot carries none', () => {
    const update = applyMoveAccepted(start(), nthMove(1));
    if (update.kind !== 'applied') throw new Error('expected applied');

    const rejected = applySnapshot(update.state, snapshot({ version: 1, ply: 1, ...position }));

    expect(rejected.kind).toBe('replaced');
    if (rejected.kind === 'replaced') expect(plies(rejected.state.history)).toEqual([1]);
  });

  it('keeps a newer board but takes the history of a snapshot a live move overtook', () => {
    const live = applyMoveAccepted(start(), nthMove(1));
    if (live.kind !== 'applied') throw new Error('expected applied');
    const ahead = { ...live.state, version: 3, ply: 3, history: [] };

    const update = applySnapshot(ahead, {
      ...snapshot({ version: 2, ply: 2 }),
      history: [nthMove(1), nthMove(2)],
    });

    expect(update.kind).toBe('kept');
    expect(update.kind !== 'unreadable' && update.state.version).toBe(3);
    expect(update.kind !== 'unreadable' && plies(update.state.history)).toEqual([1, 2]);
  });

  it('reports a snapshot whose board cannot be read', () => {
    expect(applySnapshot(null, snapshot({ fen: 'broken' })).kind).toBe('unreadable');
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
