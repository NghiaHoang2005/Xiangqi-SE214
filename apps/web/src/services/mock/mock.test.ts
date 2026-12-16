import { INITIAL_FEN } from '@xiangqi/rules';
import {
  isMoveRejection,
  isValidJoinCode,
  ROOM_IDLE_TTL_MS,
  TIME_CONTROL_PRESETS,
  type GameEndedPayload,
  type MatchStartedPayload,
  type MoveAcceptedPayload,
  type RoomView,
  type TimeControl,
} from '@xiangqi/shared';
import { describe, expect, it } from 'vitest';
import { ApiRequestError } from '../../lib/errors';
import type { Services } from '../types';
import {
  createMemoryBus,
  createMemoryStorage,
  createMockServices,
  MOCK_AI_UNAVAILABLE_KEY,
  MOCK_ERROR_CODES,
  MOCK_REJECT_NEXT_MOVE_KEY,
  type MockEvent,
} from '.';
import { MOCK_MATCHES_KEY, type StoredMatch } from './match';
import { MOCK_SESSION_IDLE_MS } from './session';

const CLOCK: TimeControl = { initialMinutes: 10, incrementSeconds: 5 };

function createWorld() {
  let time = 1_000_000;
  const shared = createMemoryStorage();
  const bus = createMemoryBus<MockEvent>();
  return {
    shared,
    now: () => time,
    advance: (ms: number) => (time += ms),
    tab(): Services {
      return createMockServices({
        latencyMs: 0,
        sessionStorage: createMemoryStorage(),
        sharedStorage: shared,
        bus,
        now: () => time,
      });
    },
  };
}

async function rejection(p: Promise<unknown>): Promise<ApiRequestError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ApiRequestError) return err;
    throw err;
  }
  throw new Error('expected a rejection');
}

async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ApiRequestError) return err.error.code;
    throw err;
  }
  throw new Error('expected a rejection');
}

describe('mock session', () => {
  it('creates a guest once and reuses it while active (A1)', async () => {
    const world = createWorld();
    const tab = world.tab();
    const first = await tab.session.bootstrap();
    const again = await tab.session.bootstrap();
    expect(first.isNew).toBe(true);
    expect(again).toMatchObject({ guestId: first.guestId, isNew: false });
    expect(Date.parse(again.expiresAt)).toBe(world.now() + MOCK_SESSION_IDLE_MS);
  });

  it('creates a new guest after 30 days without activity', async () => {
    const world = createWorld();
    const tab = world.tab();
    const first = await tab.session.bootstrap();
    world.advance(MOCK_SESSION_IDLE_MS + 1);
    const next = await tab.session.bootstrap();
    expect(next.isNew).toBe(true);
    expect(next.guestId).not.toBe(first.guestId);
  });

  it('validates nickname length (2-20), normalizes it and allows clearing it', async () => {
    const tab = createWorld().tab();
    await tab.session.bootstrap();
    expect(await errorCode(tab.session.setNickname('a'))).toBe('VALIDATION_FAILED');
    expect(await errorCode(tab.session.setNickname('x'.repeat(21)))).toBe('VALIDATION_FAILED');
    expect((await tab.session.setNickname('  Kỳ   Thủ  ')).nickname).toBe('Kỳ Thủ');
    expect((await tab.session.setNickname('   ')).nickname).toBeNull();
  });
});

describe('mock rooms', () => {
  async function hostAndGuest() {
    const world = createWorld();
    const host = world.tab();
    const guest = world.tab();
    const hostSession = await host.session.bootstrap();
    const guestSession = await guest.session.bootstrap();
    return { world, host, guest, hostSession, guestSession };
  }

  it('creates a RoomView with a base64url id and a valid join code', async () => {
    const { host, hostSession } = await hostAndGuest();
    const room = await host.room.createRoom({ timeControl: CLOCK, preferredSide: 'BLACK' });
    expect(room.roomId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(isValidJoinCode(room.joinCode)).toBe(true);
    expect(room).toMatchObject({
      status: 'WAITING',
      hostGuestId: hostSession.guestId,
      hostSide: 'BLACK',
      yourSide: 'BLACK',
      matchId: null,
    });
    expect(room.seats).toEqual([
      expect.objectContaining({ side: 'BLACK', guestId: hostSession.guestId }),
    ]);
  });

  it('resolves RANDOM to a real side', async () => {
    const { host } = await hostAndGuest();
    const room = await host.room.createRoom({ timeControl: CLOCK, preferredSide: 'RANDOM' });
    expect(['RED', 'BLACK']).toContain(room.hostSide);
  });

  it('rejects an invalid config with the allowed values in details (E1)', async () => {
    const { host } = await hostAndGuest();
    const bad = { timeControl: { initialMinutes: 7, incrementSeconds: 0 }, preferredSide: 'RED' };
    await expect(host.room.createRoom(bad as never)).rejects.toMatchObject({
      error: {
        code: 'VALIDATION_FAILED',
        details: { field: 'timeControl', allowed: TIME_CONTROL_PRESETS },
      },
    });
    const badSide = { timeControl: CLOCK, preferredSide: 'GREEN' };
    await expect(host.room.createRoom(badSide as never)).rejects.toMatchObject({
      error: { code: 'VALIDATION_FAILED', details: { field: 'preferredSide' } },
    });
  });

  it('starts the match when the second guest joins by code, and tells both sides', async () => {
    const { host, guest, hostSession, guestSession } = await hostAndGuest();
    const room = await host.room.createRoom({ timeControl: CLOCK, preferredSide: 'RED' });
    const started: MatchStartedPayload[] = [];
    const updates: RoomView[] = [];
    host.room.onMatchStarted(room.roomId, (e) => started.push(e));
    host.room.onRoomUpdated(room.roomId, (r) => updates.push(r));

    const joined = await guest.room.joinRoom({ joinCode: room.joinCode.toLowerCase() });
    expect(joined).toMatchObject({ status: 'STARTED', yourSide: 'BLACK' });
    expect(joined.seats.map((s) => s.side)).toEqual(['RED', 'BLACK']);

    // RoomUpdated is per recipient: the host sees its own side.
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ status: 'STARTED', yourSide: 'RED' });

    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      matchId: joined.matchId,
      roomId: room.roomId,
      mode: 'PVP',
      version: 0,
      turn: 'RED',
      fen: INITIAL_FEN,
      clocks: { redMs: 600_000, blackMs: 600_000 },
      players: {
        RED: { guestId: hostSession.guestId },
        BLACK: { guestId: guestSession.guestId },
      },
    });
  });

  it('gives a returning guest the same seat (A1) and refuses a third guest', async () => {
    const { world, host, guest } = await hostAndGuest();
    const room = await host.room.createRoom({ timeControl: CLOCK, preferredSide: 'RED' });
    await guest.room.joinRoom({ roomId: room.roomId });
    expect((await guest.room.joinRoom({ roomId: room.roomId })).yourSide).toBe('BLACK');
    expect((await host.room.joinRoom({ roomId: room.roomId })).yourSide).toBe('RED');

    const third = world.tab();
    await third.session.bootstrap();
    expect(await errorCode(third.room.joinRoom({ roomId: room.roomId }))).toBe('ROOM_FULL');
  });

  it('answers ROOM_NOT_FOUND and ROOM_EXPIRED', async () => {
    const { world, host, guest } = await hostAndGuest();
    expect(await errorCode(guest.room.joinRoom({ joinCode: 'ZZZZZZZZ' }))).toBe('ROOM_NOT_FOUND');

    const closed = await host.room.createRoom({ timeControl: CLOCK, preferredSide: 'RED' });
    expect((await host.room.closeRoom(closed.roomId)).status).toBe('CLOSED');
    expect(await errorCode(guest.room.joinRoom({ joinCode: closed.joinCode }))).toBe(
      'ROOM_EXPIRED',
    );

    const idle = await host.room.createRoom({ timeControl: CLOCK, preferredSide: 'RED' });
    world.advance(ROOM_IDLE_TTL_MS + 1);
    expect(await errorCode(guest.room.joinRoom({ roomId: idle.roomId }))).toBe('ROOM_EXPIRED');
  });

  it('has fixed codes for trying each error by hand', async () => {
    const { guest } = await hostAndGuest();
    for (const code of Object.values(MOCK_ERROR_CODES)) expect(isValidJoinCode(code)).toBe(true);
    const join = (joinCode: string) => errorCode(guest.room.joinRoom({ joinCode }));
    expect(await join(MOCK_ERROR_CODES.expired)).toBe('ROOM_EXPIRED');
    expect(await join(MOCK_ERROR_CODES.full)).toBe('ROOM_FULL');
    expect(await join(MOCK_ERROR_CODES.network)).toBe('NETWORK_ERROR');
  });

  it('lets only the host close the room', async () => {
    const { host, guest } = await hostAndGuest();
    const room = await host.room.createRoom({ timeControl: CLOCK, preferredSide: 'RED' });
    expect(await errorCode(guest.room.closeRoom(room.roomId))).toBe('ACCESS_DENIED');
  });
});

describe('mock match', () => {
  const RED_PAWN = { file: 0, rank: 3 };
  const BLACK_PAWN = { file: 0, rank: 6 };
  const ahead = (sq: { file: number; rank: number }, by: number) => ({ ...sq, rank: sq.rank + by });

  async function startedMatch() {
    const world = createWorld();
    const red = world.tab();
    const black = world.tab();
    await red.session.bootstrap();
    await black.session.bootstrap();
    const room = await red.room.createRoom({ timeControl: CLOCK, preferredSide: 'RED' });
    const { matchId } = await black.room.joinRoom({ roomId: room.roomId });
    return { world, red, black, matchId: matchId! };
  }

  it('returns the starting snapshot to the players only', async () => {
    const { world, red, matchId } = await startedMatch();
    const snapshot = await red.match.joinMatch(matchId);
    expect(snapshot).toMatchObject({
      matchId,
      version: 0,
      status: 'IN_PROGRESS',
      turn: 'RED',
      fen: INITIAL_FEN,
      checkState: 'NONE',
      lastMove: null,
      ply: 0,
      clocks: { redMs: 600_000, blackMs: 600_000 },
      result: null,
    });

    const outsider = world.tab();
    await outsider.session.bootstrap();
    expect(await errorCode(outsider.match.joinMatch(matchId))).toBe('ACCESS_DENIED');
    expect(await errorCode(red.match.joinMatch(crypto.randomUUID()))).toBe('NOT_FOUND');
  });

  it('commits a move, broadcasts it to both seats and charges the clock', async () => {
    const { world, red, black, matchId } = await startedMatch();
    const seen: MoveAcceptedPayload[] = [];
    black.match.onMoveAccepted(matchId, (m) => seen.push(m));
    world.advance(3_000);

    const ack = await red.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_PAWN,
      to: ahead(RED_PAWN, 1),
    });
    expect(ack).toMatchObject({ ply: 1, version: 1, side: 'RED', turn: 'BLACK', capture: null });
    expect(ack.clocks).toEqual({ redMs: 600_000 - 3_000 + 5_000, blackMs: 600_000 });
    expect(seen).toEqual([ack]);

    world.advance(1_000);
    expect((await black.match.joinMatch(matchId)).clocks.blackMs).toBe(599_000);
  });

  it('returns the moves after afterPly as catch-up history (US-29)', async () => {
    const { red, black, matchId } = await startedMatch();
    const first = await red.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_PAWN,
      to: ahead(RED_PAWN, 1),
    });
    const second = await black.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 1,
      from: BLACK_PAWN,
      to: ahead(BLACK_PAWN, -1),
    });

    expect((await red.match.joinMatch(matchId)).history).toEqual([first, second]);
    const resumed = await red.match.joinMatch(matchId, 1);
    expect(resumed).toMatchObject({ ply: 2, version: 2, fen: second.fen });
    expect(resumed.history).toEqual([second]);
    expect((await red.match.joinMatch(matchId, 2)).history).toEqual([]);
    expect(await errorCode(red.match.joinMatch(matchId, 3))).toBe('VALIDATION_FAILED');
    expect(await errorCode(red.match.joinMatch(matchId, -1))).toBe('VALIDATION_FAILED');
  });

  it('answers a resent moveId with the first Ack and broadcasts nothing (UC-06 E3)', async () => {
    const { red, matchId } = await startedMatch();
    const move = {
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_PAWN,
      to: ahead(RED_PAWN, 1),
    };
    const first = await red.match.submitMove(move);
    const seen: MoveAcceptedPayload[] = [];
    red.match.onMoveAccepted(matchId, (m) => seen.push(m));

    expect(await red.match.submitMove(move)).toEqual(first);
    expect(seen).toEqual([]);
    const reused = await rejection(red.match.submitMove({ ...move, to: ahead(RED_PAWN, 2) }));
    expect(reused.error).toMatchObject({ code: 'VALIDATION_FAILED', details: { field: 'moveId' } });
  });

  it.each([
    ['NOT_YOUR_TURN', 'black', 0, BLACK_PAWN, ahead(BLACK_PAWN, -1)],
    ['STALE_STATE', 'red', 7, RED_PAWN, ahead(RED_PAWN, 1)],
    ['MOVE_ILLEGAL', 'red', 0, RED_PAWN, ahead(RED_PAWN, 2)],
  ] as const)(
    'rejects %s with the authoritative snapshot',
    async (code, who, version, from, to) => {
      const match = await startedMatch();
      const moveId = crypto.randomUUID();
      const { error } = await rejection(
        match[who].match.submitMove({ matchId: match.matchId, moveId, version, from, to }),
      );
      expect(error.code).toBe(code);
      expect(isMoveRejection(error)).toBe(true);
      expect(error.details).toMatchObject({ moveId, snapshot: { version: 0, fen: INITIAL_FEN } });
    },
  );

  it('refuses a square off the board as VALIDATION_FAILED', async () => {
    const { red, matchId } = await startedMatch();
    const move = {
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_PAWN,
      to: { file: 9, rank: 0 },
    };
    const { error } = await rejection(red.match.submitMove(move));
    expect(error).toMatchObject({ code: 'VALIDATION_FAILED', details: { field: 'to' } });
    expect(isMoveRejection(error)).toBe(false);
  });

  it('rejects the next move with the code stored under the fault key, once', async () => {
    const { world, red, matchId } = await startedMatch();
    world.shared.setItem(MOCK_REJECT_NEXT_MOVE_KEY, 'STALE_STATE');
    const move = { matchId, version: 0, from: RED_PAWN, to: ahead(RED_PAWN, 1) };
    expect(await errorCode(red.match.submitMove({ ...move, moveId: crypto.randomUUID() }))).toBe(
      'STALE_STATE',
    );
    expect((await red.match.submitMove({ ...move, moveId: crypto.randomUUID() })).version).toBe(1);
  });

  it('ends the match on timeout when the late move arrives (FR-18, BR-14)', async () => {
    const { world, red, black, matchId } = await startedMatch();
    const ended: GameEndedPayload[] = [];
    black.match.onGameEnded(matchId, (e) => ended.push(e));
    world.advance(600_000);

    const { error } = await rejection(
      red.match.submitMove({
        matchId,
        moveId: crypto.randomUUID(),
        version: 0,
        from: RED_PAWN,
        to: ahead(RED_PAWN, 1),
      }),
    );
    expect(error.code).toBe('GAME_FINISHED');
    expect(error.details?.snapshot).toMatchObject({
      status: 'FINISHED',
      version: 1,
      result: { winner: 'BLACK', endReason: 'TIMEOUT' },
    });
    expect(ended).toEqual([
      expect.objectContaining({
        version: 1,
        winner: 'BLACK',
        endReason: 'TIMEOUT',
        clocks: { redMs: 0, blackMs: 600_000 },
      }),
    ]);
  });

  it('opens one draw offer, refuses a second and lets only the opponent answer (UC-09, E1)', async () => {
    const { red, black, matchId } = await startedMatch();
    const seen: string[] = [];
    black.match.onDrawOffer(matchId, (o) => seen.push(`${o.offeredBy} ${o.status}`));

    const offer = await red.match.offerDraw(matchId, 0);
    expect(offer).toMatchObject({ matchId, offeredBy: 'RED', status: 'OPEN', version: 0 });
    expect(seen).toEqual(['RED OPEN']);
    expect((await red.match.joinMatch(matchId)).drawOffer).toEqual(offer);

    expect(await errorCode(black.match.offerDraw(matchId, 0))).toBe('DRAW_OFFER_PENDING');
    expect(await errorCode(red.match.answerDraw(matchId, offer.offerId, 'ACCEPT'))).toBe(
      'ACCESS_DENIED',
    );

    const declined = await black.match.answerDraw(matchId, offer.offerId, 'DECLINE');
    expect(declined.status).toBe('DECLINED');
    expect(seen).toEqual(['RED OPEN', 'RED DECLINED']);
    expect((await red.match.joinMatch(matchId)).status).toBe('IN_PROGRESS');
  });

  it('ends the match as a draw when the opponent accepts (BR-15)', async () => {
    const { red, black, matchId } = await startedMatch();
    const ended: GameEndedPayload[] = [];
    red.match.onGameEnded(matchId, (e) => ended.push(e));
    const offer = await red.match.offerDraw(matchId, 0);

    expect((await black.match.answerDraw(matchId, offer.offerId, 'ACCEPT')).status).toBe(
      'ACCEPTED',
    );
    expect(ended).toEqual([
      expect.objectContaining({ winner: null, endReason: 'DRAW_AGREEMENT', version: 1 }),
    ]);
    expect(await errorCode(red.match.offerDraw(matchId, 1))).toBe('GAME_FINISHED');
  });

  it('voids an open offer when a move is committed (FR-17, A2)', async () => {
    const { red, black, matchId } = await startedMatch();
    const seen: string[] = [];
    red.match.onDrawOffer(matchId, (o) => seen.push(o.status));
    const offer = await black.match.offerDraw(matchId, 0);

    await red.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_PAWN,
      to: ahead(RED_PAWN, 1),
    });
    expect(seen).toEqual(['OPEN', 'EXPIRED']);
    expect((await red.match.joinMatch(matchId)).drawOffer).toBeNull();
    expect(await errorCode(red.match.answerDraw(matchId, offer.offerId, 'ACCEPT'))).toBe(
      'NOT_FOUND',
    );
  });

  it('ends the match on Resign once and repeats the same result (UC-10, E2, E3)', async () => {
    const { world, red, black, matchId } = await startedMatch();
    const ended: GameEndedPayload[] = [];
    black.match.onGameEnded(matchId, (e) => ended.push(e));
    world.advance(5_000);

    const result = await red.match.resign({ matchId, version: 0 });
    expect(result).toMatchObject({
      matchId,
      version: 1,
      winner: 'BLACK',
      endReason: 'RESIGN',
      clocks: { redMs: 595_000, blackMs: 600_000 },
    });
    expect(ended).toEqual([result]);

    // E3: a repeated Resign gets the same result and no second event.
    expect(await red.match.resign({ matchId, version: 0 })).toEqual(result);
    expect(ended).toHaveLength(1);
    // E2: the winner cannot resign a finished match.
    expect(await errorCode(black.match.resign({ matchId, version: 1 }))).toBe('GAME_FINISHED');
  });

  it('answers STALE_STATE to a Resign or DrawOffer sent for an older version', async () => {
    const { red, black, matchId } = await startedMatch();
    await red.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: RED_PAWN,
      to: ahead(RED_PAWN, 1),
    });

    expect(await errorCode(black.match.resign({ matchId, version: 0 }))).toBe('STALE_STATE');
    expect(await errorCode(black.match.offerDraw(matchId, 0))).toBe('STALE_STATE');
    // Nothing was committed: the same calls on the current version go through.
    expect((await black.match.offerDraw(matchId, 1)).status).toBe('OPEN');
    expect((await black.match.resign({ matchId, version: 1 })).endReason).toBe('RESIGN');
  });

  it('lets a fallen flag win over a late Resign (BR-18)', async () => {
    const { world, red, matchId } = await startedMatch();
    world.advance(600_000);
    expect(await errorCode(red.match.resign({ matchId, version: 0 }))).toBe('GAME_FINISHED');
    expect((await red.match.joinMatch(matchId)).result).toEqual({
      winner: 'BLACK',
      endReason: 'TIMEOUT',
    });
  });

  it('creates a PVE match with AI opening move when human chooses BLACK and avoids orphans on E2 (US-33)', async () => {
    const world = createWorld();
    const human = world.tab();
    const guestSession = await human.session.bootstrap();

    const redSnapshot = await human.match.createAIMatch({
      timeControl: { initialMinutes: 10, incrementSeconds: 5 },
      preferredSide: 'RED',
      difficulty: 'EASY',
    });
    expect(redSnapshot.mode).toBe('PVE');
    expect(redSnapshot.turn).toBe('RED');
    expect(redSnapshot.ply).toBe(0);

    const blackSnapshot = await human.match.createAIMatch({
      timeControl: { initialMinutes: 5, incrementSeconds: 0 },
      preferredSide: 'BLACK',
      difficulty: 'HARD',
    });
    expect(blackSnapshot.mode).toBe('PVE');
    expect(blackSnapshot.turn).toBe('BLACK');
    expect(blackSnapshot.ply).toBe(1);
    expect(blackSnapshot.lastMove).not.toBeNull();

    const stored = JSON.parse(world.shared.getItem(MOCK_MATCHES_KEY)!) as Record<
      string,
      StoredMatch
    >;
    expect(blackSnapshot.ai).toEqual({ side: 'RED', difficulty: 'HARD' });
    expect(stored[blackSnapshot.matchId]).toMatchObject({
      mode: 'PVE',
      ai: { side: 'RED', difficulty: 'HARD' },
      players: {
        RED: { nickname: 'Máy (Khó)' },
        BLACK: { guestId: guestSession.guestId },
      },
    });
    expect(Object.values(stored[blackSnapshot.matchId]!.moves)).toMatchObject([
      { ply: 1, actorType: 'AI', side: 'RED' },
    ]);

    world.shared.setItem(MOCK_AI_UNAVAILABLE_KEY, '1');
    expect(
      await errorCode(
        human.match.createAIMatch({
          timeControl: { initialMinutes: 10, incrementSeconds: 0 },
          preferredSide: 'RED',
          difficulty: 'MEDIUM',
        }),
      ),
    ).toBe('AI_UNAVAILABLE');
    expect(Object.keys(JSON.parse(world.shared.getItem(MOCK_MATCHES_KEY)!))).toHaveLength(2);
  });
});
