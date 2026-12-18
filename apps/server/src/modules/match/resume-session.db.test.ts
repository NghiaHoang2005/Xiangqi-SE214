import type { PrismaClient } from '@prisma/client';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasTestDb, resetTestDatabase } from '../../test/test-db';
import type { PrismaService } from '../../database/prisma.service';
import { RoomService } from '../room/room.service';
import { ClockService } from '../clock/clock.service';
import { MatchRepository } from './match.repository';
import { MatchService } from './match.service';

// Only the explicitly configured disposable test database may be reset.
describe.skipIf(!hasTestDb)('resume database concurrency', () => {
  let db: PrismaClient;
  let repository: MatchRepository;
  let service: MatchService;
  let rooms: RoomService;
  beforeAll(async () => {
    db = await resetTestDatabase();
    repository = new MatchRepository(db, new ClockService());
    service = new MatchService(repository, new ClockService());
    rooms = new RoomService(db as PrismaService);
  });
  afterAll(async () => {
    await db?.$disconnect();
  });
  async function fixture() {
    const guest = () =>
      db.guestSession.create({
        data: {
          reconnectTokenHash: randomBytes(32).toString('hex'),
          lastSeenAt: new Date(),
          expiresAt: new Date(Date.now() + 86400000),
        },
      });
    const red = await guest();
    const black = await guest();
    const room = await rooms.create(red.guestId, {
      timeControl: { initialMinutes: 15, incrementSeconds: 0 },
      preferredSide: 'RED',
    });
    const joined = await rooms.join(black.guestId, { roomId: room.roomId });
    const matchId = joined.started!.matchId;
    await rooms.disconnect(room.roomId, red.guestId, () => false);
    return { red: red.guestId, black: black.guestId, roomId: room.roomId, matchId };
  }
  it('serializes catch-up with SubmitMove; later catch-up has each committed move exactly once', async () => {
    for (let i = 0; i < 8; i++) {
      const f = await fixture();
      const moveId = randomUUID();
      const request = {
        matchId: f.matchId,
        moveId,
        version: 0,
        from: { file: 0, rank: 3 },
        to: { file: 0, rank: 4 },
      };
      const [resumed] = await Promise.all([
        service.resumeMatch(f.red, { matchId: f.matchId, afterPly: 0 }),
        service.submitMove(f.red, request),
      ]);
      const first = resumed.snapshot;
      expect(first.history).toHaveLength(first.ply);
      expect(first.version).toBe(first.ply);
      if (first.ply) expect(first.history.at(-1)!.fen).toBe(first.fen);
      const next = (await service.resumeMatch(f.red, { matchId: f.matchId, afterPly: first.ply }))
        .snapshot;
      const history = [...first.history, ...next.history];
      expect(history.map((m) => m.moveId)).toEqual([moveId]);
      expect(next.ply).toBe(1);
    }
  });
  it('serializes finished-board reads with a locked terminal state writer', async () => {
    const f = await fixture();
    const [resumed] = await Promise.all([
      service.resumeMatch(f.red, { matchId: f.matchId }),
      repository.withLockedMatch(f.matchId, async (tx, match) =>
        tx.match.update({
          where: { matchId: f.matchId },
          data: {
            status: 'FINISHED',
            endReason: 'RESIGN',
            winner: 'BLACK',
            endedAt: new Date(),
            version: match.version + 1,
          },
        }),
      ),
    ]);
    expect(resumed.snapshot.history).toEqual([]);
    expect(resumed.snapshot.status === 'FINISHED').toBe(resumed.snapshot.version === 1);
    const final = (await service.resumeMatch(f.red, { matchId: f.matchId })).snapshot;
    expect(final).toMatchObject({
      status: 'FINISHED',
      ply: 0,
      version: 1,
      result: { endReason: 'RESIGN' },
    });
  });
  it('uses room-before-match locks when disconnect and two resumes race', async () => {
    const f = await fixture();
    await Promise.all([
      rooms.disconnect(f.roomId, f.red, () => false),
      service.resumeMatch(f.red, { matchId: f.matchId }),
      service.resumeMatch(f.red, { matchId: f.matchId }),
    ]);
    const seat = await db.roomSeat.findUniqueOrThrow({
      where: { roomId_side: { roomId: f.roomId, side: 'RED' } },
    });
    // The point is that all three finish (no deadlock) and leave a coherent seat. Which state
    // wins is a real race: a disconnect that commits after a resume rightly marks the seat
    // RECONNECTING again, while one that commits first is a no-op and the resume reconnects.
    if (seat.connectionState === 'CONNECTED') {
      expect(seat.disconnectedAt).toBeNull();
    } else {
      expect(seat.connectionState).toBe('RECONNECTING');
      expect(seat.disconnectedAt).toBeInstanceOf(Date);
    }
  });
  it('does not let JoinRoom erase an expired deadline before JoinMatch', async () => {
    const f = await fixture();
    const disconnectedAt = new Date(Date.now() - 600001);
    await db.roomSeat.update({
      where: { roomId_side: { roomId: f.roomId, side: 'RED' } },
      data: { disconnectedAt },
    });
    await rooms.join(f.red, { roomId: f.roomId });
    await expect(service.resumeMatch(f.red, { matchId: f.matchId })).rejects.toMatchObject({
      code: 'RECONNECT_DENIED',
    });
    expect(
      await db.roomSeat.findUniqueOrThrow({
        where: { roomId_side: { roomId: f.roomId, side: 'RED' } },
      }),
    ).toMatchObject({ connectionState: 'RECONNECTING', disconnectedAt });
  });
});
