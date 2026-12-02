import type { Match, PrismaClient } from '@prisma/client';
import { createInitialPosition, parseFen, stateHash, toFen } from '@xiangqi/rules';
import { ErrorCode, type SubmitMoveRequest } from '@xiangqi/shared';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'socket.io';
import { describe, expect, it, vi } from 'vitest';
import { DomainException } from '../../common/domain.exception';
import { GameGateway } from '../../gateway/game.gateway';
import type { GuestSessionService } from '../auth/guest-session.service';
import type { RoomService } from '../room/room.service';
import { MatchRepository } from './match.repository';
import { MatchService } from './match.service';

function fixture() {
  const position = createInitialPosition();
  const match = {
    matchId: randomUUID(),
    redGuestId: randomUUID(),
    blackGuestId: randomUUID(),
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
    move: {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockImplementation(async ({ data }) => ({
        ...data,
        capture: data.capture ?? null,
        createdAt: new Date('2026-11-29T10:00:05.000Z'),
      })),
    },
  };
  const transaction = vi.fn().mockImplementation(async (work) => work(tx));
  const repository = new MatchRepository({ $transaction: transaction } as unknown as PrismaClient);
  const service = new MatchService(repository);
  return { match, request, tx, transaction, service };
}

describe('MatchService SubmitMove', () => {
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
      committedAt: '2026-11-29T10:00:05.000Z',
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
    expect(retry).toEqual({ payload: first.payload, replayed: true });
    expect(tx.move.create).toHaveBeenCalledTimes(1);
    expect(tx.match.update).toHaveBeenCalledTimes(1);
    await expect(
      service.submitMove(match.redGuestId!, { ...request, to: { file: 2, rank: 4 } }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED, details: { field: 'moveId' } });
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
    );
    return { instance, client, requireGuest };
  }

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
