import type { Match, PrismaClient } from '@prisma/client';
import { createInitialPosition, parseFen, stateHash, toFen, type Position } from '@xiangqi/rules';
import { ErrorCode, TIME_CONTROL_PRESETS, type SubmitMoveRequest } from '@xiangqi/shared';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'socket.io';
import { describe, expect, it, vi } from 'vitest';
import { DomainException } from '../../common/domain.exception';
import { GameGateway } from '../../gateway/game.gateway';
import type { GuestSessionService } from '../auth/guest-session.service';
import type { RoomService } from '../room/room.service';
import { MatchRepository } from './match.repository';
import { MatchService } from './match.service';
import { ClockScheduler } from '../clock/clock.scheduler';
import { ClockService } from '../clock/clock.service';

function fixture() {
  const position = createInitialPosition();
  const match = {
    matchId: randomUUID(),
    redGuestId: randomUUID(),
    blackGuestId: randomUUID(),
    mode: 'PVP',
    timeControl: { initialMinutes: 10, incrementSeconds: 0 },
    turn: 'RED',
    status: 'IN_PROGRESS',
    version: 0,
    snapshot: position,
    clocks: { redMs: 600_000, blackMs: 600_000, turnStartedAt: '2026-11-29T10:00:00.000Z' },
  } as unknown as Match;
  const request: SubmitMoveRequest = {
    matchId: match.matchId,
    moveId: randomUUID(),
    version: 0,
    from: { file: 0, rank: 3 },
    to: { file: 0, rank: 4 },
  };
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ match_id: match.matchId }]),
    match: {
      findUniqueOrThrow: vi.fn().mockResolvedValue(match),
      update: vi.fn().mockImplementation(async ({ data }) => ({ ...match, ...data })),
    },
    guestSession: {
      findMany: vi.fn().mockResolvedValue([
        { guestId: match.redGuestId, nickname: 'Red' },
        { guestId: match.blackGuestId, nickname: 'Black' },
      ]),
    },
    move: {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockImplementation(async ({ data }) => ({
        ...data,
        capture: data.capture ?? null,
        createdAt: data.createdAt,
      })),
    },
  };
  const transaction = vi.fn().mockImplementation(async (work) => work(tx));
  const clock = new ClockService();
  const now = vi.spyOn(clock, 'now').mockReturnValue(new Date('2026-11-29T10:00:00.000Z'));
  const repository = new MatchRepository(
    { $transaction: transaction } as unknown as PrismaClient,
    clock,
  );
  const service = new MatchService(repository, clock);
  return { match, request, tx, transaction, service, now };
}

describe('MatchService SubmitMove', () => {
  it.each(TIME_CONTROL_PRESETS)(
    'charges only the mover and adds the saved increment for %j',
    async (control) => {
      const { service, match, request, tx, now } = fixture();
      const initial = control.initialMinutes * 60_000;
      match.timeControl = { ...control };
      match.clocks = {
        redMs: initial,
        blackMs: initial,
        turnStartedAt: '2026-11-29T10:00:00.000Z',
      };
      now.mockReturnValue(new Date('2026-11-29T10:00:03.000Z'));
      const first = await service.submitMove(match.redGuestId!, request);
      expect(first.payload.clocks).toEqual({
        redMs: initial - 3000 + control.incrementSeconds * 1000,
        blackMs: initial,
      });
      expect(first.payload.committedAt).toBe('2026-11-29T10:00:03.000Z');
      const written = tx.match.update.mock.calls[0][0].data;
      expect(written.clocks.turnStartedAt).toBe(first.payload.committedAt);
      Object.assign(match, written);
      tx.move.findUnique.mockResolvedValue(await tx.move.create.mock.results[0].value);
      now.mockReturnValue(new Date('2026-11-29T10:00:08.000Z'));
      expect(await service.submitMove(match.redGuestId!, request)).toEqual({
        ...first,
        replayed: true,
      });
      expect(tx.match.update).toHaveBeenCalledTimes(1);
      expect(tx.move.create).toHaveBeenCalledTimes(1);
      const snapshot = await service.getSnapshot(match.blackGuestId!, match.matchId);
      expect(snapshot.clocks).toEqual({
        redMs: first.payload.clocks.redMs,
        blackMs: initial - 5000,
      });
      tx.move.findUnique.mockResolvedValue(null);
      const black = await service.submitMove(match.blackGuestId!, {
        ...request,
        moveId: randomUUID(),
        version: 1,
        from: { file: 0, rank: 6 },
        to: { file: 0, rank: 5 },
      });
      expect(black.payload.clocks).toEqual({
        redMs: first.payload.clocks.redMs,
        blackMs: initial - 5000 + control.incrementSeconds * 1000,
      });
    },
  );

  it('projects consecutive rejected snapshots without resetting or pausing the running clock', async () => {
    const { service, match, request, tx, now } = fixture();
    const illegal = { ...request, to: { file: 1, rank: 3 } };
    for (const elapsed of [1000, 3000]) {
      now.mockReturnValue(new Date(Date.parse('2026-11-29T10:00:00.000Z') + elapsed));
      await expect(service.submitMove(match.redGuestId!, illegal)).rejects.toMatchObject({
        code: 'MOVE_ILLEGAL',
        details: { snapshot: { clocks: { redMs: 600000 - elapsed, blackMs: 600000 } } },
      });
    }
    expect(tx.match.update).not.toHaveBeenCalled();
    expect((await service.submitMove(match.redGuestId!, request)).payload.clocks.redMs).toBe(
      597000,
    );
  });

  it.each([599999, 600000, 600001])(
    'checks the exact deadline before committing at elapsed=%s',
    async (elapsed) => {
      const { service, match, request, tx, now } = fixture();
      now.mockReturnValue(new Date(Date.parse('2026-11-29T10:00:00.000Z') + elapsed));
      const published = vi.fn();
      service.timeoutEvents.on('timeout', published);
      if (elapsed < 600000) {
        expect((await service.submitMove(match.redGuestId!, request)).payload.clocks.redMs).toBe(1);
        expect(published).not.toHaveBeenCalled();
      } else {
        await expect(service.submitMove(match.redGuestId!, request)).rejects.toMatchObject({
          code: 'GAME_FINISHED',
          details: { snapshot: { status: 'FINISHED', clocks: { redMs: 0, blackMs: 600000 } } },
        });
        expect(tx.move.create).not.toHaveBeenCalled();
        expect(published).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('does not publish TIMEOUT if its transaction fails to commit', async () => {
    const { service, match, request, transaction, now } = fixture();
    now.mockReturnValue(new Date('2026-11-29T10:10:00.000Z'));
    const published = vi.fn();
    service.timeoutEvents.on('timeout', published);
    const work = transaction.getMockImplementation()!;
    transaction.mockImplementation(async (callback) => {
      await work(callback);
      throw new Error('Commit failed');
    });
    await expect(service.submitMove(match.redGuestId!, request)).rejects.toThrow('Commit failed');
    expect(published).not.toHaveBeenCalled();
  });

  it.each(['MOVE_ILLEGAL', 'NOT_YOUR_TURN', 'STALE_STATE', 'GAME_FINISHED'] as const)(
    'returns %s with the complete locked snapshot through the failed Ack',
    async (code) => {
      const { service, match, request, tx, transaction } = fixture();
      if (code === 'MOVE_ILLEGAL') request.to = { file: 1, rank: 3 };
      if (code === 'NOT_YOUR_TURN') {
        match.turn = 'BLACK';
        match.snapshot = parseFen(toFen(createInitialPosition()).replace(/ w$/, ' b')) as never;
      }
      if (code === 'STALE_STATE') match.version = 3;
      if (code === 'GAME_FINISHED') {
        Object.assign(match, { status: 'FINISHED', winner: 'BLACK', endReason: 'RESIGN' });
      }
      const before = JSON.stringify(match);
      const { runHandler } = await import('../../gateway/run-handler');
      const ack = await runHandler({ requestId: 'rejected-request' }, () =>
        service.submitMove(match.redGuestId!, request),
      );
      expect(ack).toEqual({
        ok: false,
        requestId: 'rejected-request',
        error: {
          code,
          message: code,
          requestId: 'rejected-request',
          details: {
            moveId: request.moveId,
            snapshot: {
              matchId: match.matchId,
              mode: 'PVP',
              timeControl: match.timeControl,
              version: match.version,
              status: match.status,
              players: {
                RED: { guestId: match.redGuestId, nickname: 'Red' },
                BLACK: { guestId: match.blackGuestId, nickname: 'Black' },
              },
              turn: match.turn,
              fen: toFen(match.snapshot as unknown as Position),
              stateHash: stateHash(match.snapshot as unknown as Position),
              checkState: 'NONE',
              lastMove: null,
              ply: 0,
              clocks: { redMs: 600_000, blackMs: 600_000 },
              serverTime: expect.any(String),
              result: code === 'GAME_FINISHED' ? { winner: 'BLACK', endReason: 'RESIGN' } : null,
            },
          },
        },
      });
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(tx.move.create).not.toHaveBeenCalled();
      expect(tx.match.update).not.toHaveBeenCalled();
      expect(JSON.stringify(match)).toBe(before);
    },
  );

  it('materializes lastMove and players before releasing the decision lock', async () => {
    const { service, match, request, tx, transaction } = fixture();
    request.version = 9;
    const lastMove = { from: { file: 0, rank: 6 }, to: { file: 0, rank: 5 } };
    tx.move.findFirst.mockResolvedValue({
      ply: 7,
      fromSquare: lastMove.from,
      toSquare: lastMove.to,
      checkState: 'CHECK',
    });
    let locked = false;
    tx.guestSession.findMany.mockImplementation(async () => {
      expect(locked).toBe(true);
      return [
        { guestId: match.redGuestId, nickname: 'Red' },
        { guestId: match.blackGuestId, nickname: 'Black' },
      ];
    });
    transaction.mockImplementation(async (work) => {
      locked = true;
      const result = await work(tx);
      locked = false;
      Object.assign(match, { version: 10, turn: 'BLACK' });
      return result;
    });
    await expect(service.submitMove(match.redGuestId!, request)).rejects.toMatchObject({
      code: 'STALE_STATE',
      details: { snapshot: { version: 0, turn: 'RED', lastMove, ply: 7, checkState: 'CHECK' } },
    });
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it.each(['anonymous', 'outsider', 'missing'])(
    'does not disclose rejection details to %s',
    async (sender) => {
      const { service, match, request, tx } = fixture();
      if (sender === 'missing') tx.$queryRaw.mockResolvedValue([]);
      const guestId =
        sender === 'anonymous' ? '' : sender === 'outsider' ? randomUUID() : match.redGuestId!;
      const { runHandler } = await import('../../gateway/run-handler');
      const ack = await runHandler(undefined, () => service.submitMove(guestId, request));
      expect(ack.ok).toBe(false);
      if (ack.ok) throw new Error('Expected denial');
      expect(ack.error.code).toBe(sender === 'missing' ? 'NOT_FOUND' : 'ACCESS_DENIED');
      expect(ack.error.details).toBeUndefined();
      expect(tx.guestSession.findMany).not.toHaveBeenCalled();
      expect(tx.move.findFirst).not.toHaveBeenCalled();
    },
  );

  it('reduces the locked position and persists the complete move and snapshot', async () => {
    const { service, match, request, tx } = fixture();
    const before = JSON.stringify(match.snapshot);
    const { payload, replayed } = await service.submitMove(match.redGuestId!, request);
    expect(replayed).toBe(false);
    expect(payload).toMatchObject({
      matchId: match.matchId,
      moveId: request.moveId,
      ply: 1,
      version: 1,
      actorType: 'HUMAN',
      side: 'RED',
      turn: 'BLACK',
      capture: null,
      from: request.from,
      to: request.to,
      committedAt: '2026-11-29T10:00:00.000Z',
      clocks: { redMs: 600_000, blackMs: 600_000 },
    });
    const next = parseFen(payload.fen);
    expect(payload.stateHash).toBe(stateHash(next));
    expect(tx.match.update).toHaveBeenCalledWith({
      where: { matchId: match.matchId },
      data: { snapshot: next, clocks: match.clocks, turn: 'BLACK', version: 1 },
    });
    expect(tx.move.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        clockAfter: match.clocks,
        stateHash: payload.stateHash,
        ply: 1,
      }),
    });
    expect(JSON.stringify(match.snapshot)).toBe(before);
  });

  it.each([
    ['version', -1],
    ['version', 0.5],
    ['version', '0'],
    ['moveId', 'not-a-uuid'],
    ['moveId', '00000000-0000-1000-8000-000000000000'],
    ['from', null],
    ['from', { file: 9, rank: 0 }],
    ['to', { file: 1, rank: -1 }],
    ['to', { file: 1.5, rank: 2 }],
  ])('rejects malformed %s before opening a transaction (%j)', async (field, value) => {
    const { service, match, request, transaction } = fixture();
    await expect(
      service.submitMove(match.redGuestId!, { ...request, [field]: value } as SubmitMoveRequest),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED, details: { field } });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('handles missing bodies, malformed and unknown matches', async () => {
    const { service, match, request, tx } = fixture();
    await expect(service.submitMove(match.redGuestId!, undefined)).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
    await expect(
      service.submitMove(match.redGuestId!, { ...request, matchId: 'invalid' }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    tx.$queryRaw.mockResolvedValue([]);
    await expect(service.submitMove(match.redGuestId!, request)).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it('checks the seat under the lock before reading a replay or disclosing state', async () => {
    const { service, request, tx } = fixture();
    await expect(service.submitMove(randomUUID(), request)).rejects.toMatchObject({
      code: ErrorCode.ACCESS_DENIED,
    });
    expect(tx.move.findUnique).not.toHaveBeenCalled();
    expect(tx.move.create).not.toHaveBeenCalled();
  });

  it.each([
    ['status', 'FINISHED', ErrorCode.GAME_FINISHED],
    ['version', 1, ErrorCode.STALE_STATE],
    ['turn', 'BLACK', ErrorCode.NOT_YOUR_TURN],
  ])('rejects %s mismatches without writes', async (field, value, code) => {
    const { service, match, request, tx } = fixture();
    Object.assign(match, { [field]: value });
    await expect(service.submitMove(match.redGuestId!, request)).rejects.toMatchObject({ code });
    expect(tx.move.create).not.toHaveBeenCalled();
    expect(tx.match.update).not.toHaveBeenCalled();
  });

  it.each([
    [
      { file: 0, rank: 4 },
      { file: 0, rank: 5 },
    ],
    [
      { file: 0, rank: 6 },
      { file: 0, rank: 5 },
    ],
    [
      { file: 0, rank: 3 },
      { file: 1, rank: 3 },
    ],
  ])('rejects empty sources, enemy pieces and illegal geometry', async (from, to) => {
    const { service, match, request, tx } = fixture();
    await expect(
      service.submitMove(match.redGuestId!, { ...request, from, to }),
    ).rejects.toMatchObject({ code: ErrorCode.MOVE_ILLEGAL });
    expect(tx.move.create).not.toHaveBeenCalled();
  });

  it('uses the engine to reject exposing facing generals', async () => {
    const { service, match, request } = fixture();
    Object.assign(match, { snapshot: parseFen('4k4/9/9/9/4R4/9/9/9/9/4K4 w') });
    await expect(
      service.submitMove(match.redGuestId!, {
        ...request,
        from: { file: 4, rank: 5 },
        to: { file: 3, rank: 5 },
      }),
    ).rejects.toMatchObject({ code: ErrorCode.MOVE_ILLEGAL });
  });

  it('persists captures and check using the rules engine', async () => {
    const { service, match, request } = fixture();
    Object.assign(match, { snapshot: parseFen('4k4/4p4/4R4/9/9/4P4/9/9/9/4K4 w') });
    const { payload } = await service.submitMove(match.redGuestId!, {
      ...request,
      from: { file: 4, rank: 7 },
      to: { file: 4, rank: 8 },
    });
    expect(payload.capture).toEqual({ type: 'SOLDIER', side: 'BLACK' });
    expect(payload.checkState).toBe('CHECK');
  });

  it('replays the original Ack after the match advances or finishes', async () => {
    const { service, match, request, tx } = fixture();
    const first = await service.submitMove(match.redGuestId!, request);
    tx.move.findUnique.mockResolvedValue(await tx.move.create.mock.results[0].value);
    Object.assign(match, { version: 9, turn: 'RED', status: 'FINISHED' });
    const retry = await service.submitMove(match.redGuestId!, request);
    expect(retry).toEqual({ payload: first.payload, replayed: true, ended: null });
    expect(tx.move.create).toHaveBeenCalledTimes(1);
    expect(tx.match.update).toHaveBeenCalledTimes(1);
    await expect(
      service.submitMove(match.redGuestId!, { ...request, to: { file: 2, rank: 4 } }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED, details: { field: 'moveId' } });
  });

  describe('game end', () => {
    // RED general at e0 (4,0); BLACK general at d9. BLACK chariots cover d, f and rank 1,
    // so the RED general has no exit. A RED chariot on the e file can still move.
    function cornered(redChariot: { file: number; rank: number }) {
      const board: Position['board'] = Array.from({ length: 90 }, () => null);
      const put = (file: number, rank: number, piece: NonNullable<Position['board'][number]>) => {
        board[rank * 9 + file] = piece;
      };
      put(4, 0, { type: 'GENERAL', side: 'RED' });
      put(3, 9, { type: 'GENERAL', side: 'BLACK' });
      put(3, 2, { type: 'CHARIOT', side: 'BLACK' });
      put(5, 2, { type: 'CHARIOT', side: 'BLACK' });
      put(0, 1, { type: 'CHARIOT', side: 'BLACK' });
      put(8, 5, { type: 'CHARIOT', side: 'BLACK' });
      put(redChariot.file, redChariot.rank, { type: 'CHARIOT', side: 'RED' });
      return { board, turn: 'BLACK' } as Position;
    }

    it.each([
      // BLACK chariot 8,5 -> 4,5 checks along the e file; the RED chariot at 8,8 cannot block.
      ['CHECKMATE', { file: 8, rank: 8 }, { file: 8, rank: 5 }, { file: 4, rank: 5 }],
      // BLACK captures the last RED chariot: RED is not in check but cannot move.
      ['STALEMATE', { file: 8, rank: 4 }, { file: 8, rank: 5 }, { file: 8, rank: 4 }],
    ] as const)(
      'finishes the match on %s and returns GameEnded once',
      async (reason, red, from, to) => {
        const { service, match, request, tx } = fixture();
        Object.assign(match, { turn: 'BLACK', snapshot: cornered(red) });
        const { payload, ended } = await service.submitMove(match.blackGuestId!, {
          ...request,
          from,
          to,
        });
        expect(payload).toMatchObject({
          side: 'BLACK',
          turn: 'RED',
          checkState: reason,
          version: 1,
        });
        expect(tx.match.update).toHaveBeenCalledWith({
          where: { matchId: match.matchId },
          data: expect.objectContaining({
            status: 'FINISHED',
            winner: 'BLACK',
            endReason: reason,
            endedAt: expect.any(Date),
            version: 1,
          }),
        });
        expect(ended).toEqual({
          matchId: match.matchId,
          version: 1,
          winner: 'BLACK',
          endReason: reason,
          clocks: { redMs: 600_000, blackMs: 600_000 },
          endedAt: expect.any(String),
        });

        tx.move.findUnique.mockResolvedValue(await tx.move.create.mock.results[0].value);
        const retry = await service.submitMove(match.blackGuestId!, { ...request, from, to });
        expect(retry).toEqual({ payload, replayed: true, ended: null });
      },
    );

    it('keeps the match in progress when the checked side can still answer', async () => {
      const { service, match, request, tx } = fixture();
      // The RED chariot at 0,3 can block on 4,3.
      Object.assign(match, { turn: 'BLACK', snapshot: cornered({ file: 0, rank: 3 }) });
      const { payload, ended } = await service.submitMove(match.blackGuestId!, {
        ...request,
        from: { file: 8, rank: 5 },
        to: { file: 4, rank: 5 },
      });
      expect(payload.checkState).toBe('CHECK');
      expect(ended).toBeNull();
      expect(tx.match.update.mock.calls[0][0].data).not.toHaveProperty('status');
    });
  });

  it('supports Black without deriving side or ply from version', async () => {
    const { service, match, request, tx } = fixture();
    Object.assign(match, {
      turn: 'BLACK',
      version: 7,
      snapshot: parseFen(toFen(createInitialPosition()).replace(/ w$/, ' b')),
    });
    tx.move.findFirst.mockResolvedValue({ ply: 3 });
    const { payload } = await service.submitMove(match.blackGuestId!, {
      ...request,
      version: 7,
      from: { file: 0, rank: 6 },
      to: { file: 0, rank: 5 },
    });
    expect(payload).toMatchObject({ side: 'BLACK', turn: 'RED', ply: 4, version: 8 });
  });
});

describe('SubmitMove gateway boundary', () => {
  function gateway(service: MatchService) {
    const requireGuest = vi.fn().mockResolvedValue({ guestId: 'authenticated-guest' });
    const client = {
      data: { guestId: 'handshake-guest' },
      handshake: { headers: { cookie: `xq_rt=${'t'.repeat(43)}` } },
    } as unknown as Socket;
    const instance = new GameGateway(
      { require: requireGuest } as unknown as GuestSessionService,
      {} as RoomService,
      service,
      new ClockScheduler(),
    );
    return { instance, client, requireGuest };
  }

  it.each(['MOVE_ILLEGAL', 'NOT_YOUR_TURN', 'STALE_STATE', 'GAME_FINISHED'] as const)(
    'does not broadcast %s and allows the next operation in the match queue',
    async (code) => {
      const { service, request, match } = fixture();
      if (code === 'MOVE_ILLEGAL') request.to = { file: 1, rank: 3 };
      if (code === 'NOT_YOUR_TURN') match.turn = 'BLACK';
      if (code === 'STALE_STATE') request.version = 9;
      if (code === 'GAME_FINISHED') match.status = 'FINISHED';
      const { instance, client, requireGuest } = gateway(service);
      requireGuest.mockResolvedValue({ guestId: match.redGuestId });
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit });
      instance.server = { to } as never;
      request.requestId = 'rejection-id';
      expect(await instance.submitMove(client, request)).toMatchObject({
        ok: false,
        requestId: 'rejection-id',
        error: {
          code,
          requestId: 'rejection-id',
          details: { moveId: request.moveId, snapshot: { matchId: match.matchId, version: 0 } },
        },
      });
      expect(to).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
      match.status = 'IN_PROGRESS';
      match.turn = 'RED';
      request.version = 0;
      request.to = { file: 0, rank: 4 };
      expect(await instance.submitMove(client, request)).toMatchObject({ ok: true });
      expect(emit).toHaveBeenCalledTimes(1);
    },
  );

  it('reauthenticates and uses the authenticated identity', async () => {
    const submitMove = vi.fn().mockResolvedValue({ payload: { version: 1 }, replayed: false });
    const { instance, client, requireGuest } = gateway({ submitMove } as unknown as MatchService);
    const { request } = fixture();
    expect(await instance.submitMove(client, request)).toMatchObject({
      ok: true,
      data: { version: 1 },
    });
    expect(requireGuest).toHaveBeenCalledWith('t'.repeat(43));
    expect(submitMove).toHaveBeenCalledWith('authenticated-guest', request);
    requireGuest.mockRejectedValue(new DomainException(ErrorCode.ACCESS_DENIED));
    expect(await instance.submitMove(client, request)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.ACCESS_DENIED },
    });
    expect(submitMove).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'does not ACK until the transaction settles (failure=%s)',
    async (fail) => {
      const { service, request, match, transaction } = fixture();
      let release!: () => void;
      const pendingCommit = new Promise<void>((resolve) => {
        release = resolve;
      });
      const original = transaction.getMockImplementation()!;
      transaction.mockImplementation(async (work) => {
        const result = await original(work);
        await pendingCommit;
        if (fail) throw new Error('Simulated transaction commit failure');
        return result;
      });
      const { instance, client, requireGuest } = gateway(service);
      requireGuest.mockResolvedValue({ guestId: match.redGuestId });
      let settled = false;
      const response = instance.submitMove(client, request).then((ack) => {
        settled = true;
        return ack;
      });
      await vi.waitFor(() => expect(transaction).toHaveBeenCalled());
      expect(settled).toBe(false);
      release();
      expect(await response).toMatchObject(
        fail
          ? { ok: false, error: { code: ErrorCode.INTERNAL_ERROR } }
          : { ok: true, data: { version: 1 } },
      );
    },
  );
});

describe('MatchService timeout pre-filter', () => {
  it('returns only matches whose side to move has run out, without locking', async () => {
    const clock = new ClockService();
    vi.spyOn(clock, 'now').mockReturnValue(new Date('2026-11-29T10:05:00.000Z'));
    const clocks = (redMs: number, blackMs = 600_000) => ({
      redMs,
      blackMs,
      turnStartedAt: '2026-11-29T10:00:00.000Z',
    });
    const runningMatches = vi.fn().mockResolvedValue([
      { matchId: 'expired', status: 'IN_PROGRESS', turn: 'RED', clocks: clocks(300_000) },
      { matchId: 'time-left', status: 'IN_PROGRESS', turn: 'RED', clocks: clocks(300_001) },
      {
        matchId: 'black-to-move',
        status: 'IN_PROGRESS',
        turn: 'BLACK',
        clocks: clocks(0, 300_001),
      },
    ]);
    const withLockedMatch = vi.fn();
    const service = new MatchService(
      { runningMatches, withLockedMatch } as unknown as MatchRepository,
      clock,
    );
    expect(await service.expiredMatchIds()).toEqual(['expired']);
    expect(withLockedMatch).not.toHaveBeenCalled();
  });

  it('skips a match with a corrupt clock reference instead of failing the sweep', async () => {
    const clock = new ClockService();
    vi.spyOn(clock, 'now').mockReturnValue(new Date('2026-11-29T10:05:00.000Z'));
    const runningMatches = vi.fn().mockResolvedValue([
      {
        matchId: 'corrupt',
        status: 'IN_PROGRESS',
        turn: 'RED',
        clocks: { redMs: 0, blackMs: 0, turnStartedAt: 'not-a-date' },
      },
      {
        matchId: 'expired',
        status: 'IN_PROGRESS',
        turn: 'RED',
        clocks: { redMs: 1, blackMs: 600_000, turnStartedAt: '2026-11-29T10:00:00.000Z' },
      },
    ]);
    const service = new MatchService({ runningMatches } as unknown as MatchRepository, clock);
    expect(await service.expiredMatchIds()).toEqual(['expired']);
  });
});
