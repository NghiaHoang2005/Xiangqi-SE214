import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Prisma } from '@prisma/client';
import {
  INITIAL_FEN,
  generateLegalMoves,
  getPiece,
  parseFen,
  setPiece,
  stateHash,
  toFen,
} from '@xiangqi/rules';
import type { ErrorCode, GuestSessionView, ReplayMove, ReplayView } from '@xiangqi/shared';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AccountTokens, ACCESS_COOKIE } from '../auth/account-tokens';
import { AppModule } from '../../app.module';
import { configureApp } from '../../bootstrap';
import { PrismaService } from '../../database/prisma.service';
import { TEST_DATABASE_URL, hasTestDb, resetTestDatabase } from '../../test/test-db';

interface PlayedMove {
  move: ReplayMove;
  fen: string;
}

type Guest = GuestSessionView & { cookie: string };
type MatchSetup = Pick<
  Prisma.MatchUncheckedCreateInput,
  | 'mode'
  | 'redAccountId'
  | 'blackAccountId'
  | 'redGuestId'
  | 'blackGuestId'
  | 'aiSide'
  | 'aiDifficulty'
  | 'status'
  | 'winner'
>;

const timeControl = { initialMinutes: 10, incrementSeconds: 5 };
const startedAt = new Date(Date.now() - 120_000);
const endedAt = new Date(startedAt.getTime() + 18_000);
const initialCaptureFen = '3k5/9/9/9/9/9/p8/9/9/R3K4 w';

const captureGame: PlayedMove[] = [
  {
    move: {
      ply: 1,
      side: 'RED',
      from: { file: 0, rank: 0 },
      to: { file: 0, rank: 3 },
      capture: { side: 'BLACK', type: 'SOLDIER' },
      clocks: { redMs: 600_000, blackMs: 600_000 },
      atMs: 5_000,
    },
    fen: '3k5/9/9/9/9/9/R8/9/9/4K4 b',
  },
  {
    move: {
      ply: 2,
      side: 'BLACK',
      from: { file: 3, rank: 9 },
      to: { file: 3, rank: 8 },
      capture: null,
      clocks: { redMs: 600_000, blackMs: 598_000 },
      atMs: 12_000,
    },
    fen: '9/3k5/9/9/9/9/R8/9/9/4K4 w',
  },
  {
    move: {
      ply: 3,
      side: 'RED',
      from: { file: 0, rank: 3 },
      to: { file: 0, rank: 4 },
      capture: null,
      clocks: { redMs: 601_000, blackMs: 598_000 },
      atMs: 16_000,
    },
    fen: '9/3k5/9/9/9/R8/9/9/9/4K4 b',
  },
];

const aiOpening: PlayedMove = {
  move: {
    ply: 1,
    side: 'RED',
    from: { file: 0, rank: 3 },
    to: { file: 0, rank: 4 },
    capture: null,
    clocks: { redMs: 600_000, blackMs: 600_000 },
    atMs: 5_000,
  },
  fen: 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/P8/2P1P1P1P/1C5C1/9/RNBAKABNR b',
};

describe.skipIf(!hasTestDb)('SCRUM-197 match replay (API E2E)', () => {
  let app: INestApplication;
  let db: PrismaService;
  let baseUrl: string;
  let red: Guest;
  let black: Guest;
  let outsider: Guest;
  let pvpMatchId: string;

  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = configureApp(module.createNestApplication());
    app.useLogger(false);
    db = app.get(PrismaService);
    await app.listen(0);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

    [red, black, outsider] = await Promise.all([
      guest('Red Player'),
      guest('Black Player'),
      guest('Other Guest'),
    ]);
    pvpMatchId = await seedMatch(
      { mode: 'PVP', redGuestId: red.guestId, blackGuestId: black.guestId, winner: 'RED' },
      initialCaptureFen,
      captureGame,
    );
  });

  afterAll(async () => {
    await app?.close();
  });

  async function guest(nickname: string): Promise<Guest> {
    const response = await fetch(`${baseUrl}/api/guest-session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname }),
    });
    expect(response.status).toBe(201);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    if (!cookie) throw new Error('Guest session did not set a cookie');
    const session: GuestSessionView = await response.json();
    return { ...session, cookie };
  }

  // Seed completed games so the replay assertions use known positions and do not depend on AI search.
  async function seedMatch(
    { status = 'FINISHED', ...setup }: MatchSetup,
    initialFen = INITIAL_FEN,
    moves: PlayedMove[] = [],
  ) {
    const last = moves.at(-1);
    const snapshot = parseFen(last?.fen ?? initialFen);
    const finished = status === 'FINISHED';
    const { matchId } = await db.match.create({
      data: {
        ...setup,
        status,
        timeControl,
        turn: snapshot.turn,
        version: moves.length + Number(finished),
        snapshot: {
          turn: snapshot.turn,
          board: snapshot.board.map((piece) => piece && { ...piece }),
        },
        clocks: {
          ...(last?.move.clocks ?? { redMs: 600_000, blackMs: 600_000 }),
          turnStartedAt: (finished ? endedAt : startedAt).toISOString(),
        },
        createdAt: startedAt,
        endedAt: finished ? endedAt : null,
        endReason: finished ? 'RESIGN' : null,
      },
    });
    if (moves.length) {
      // Insert in reverse order to require the endpoint to return a chronological move list.
      await db.move.createMany({
        data: moves
          .slice()
          .reverse()
          .map(({ move, fen }) => ({
            matchId,
            ply: move.ply,
            version: move.ply,
            moveId: randomUUID(),
            actorType: move.side === setup.aiSide ? 'AI' : 'HUMAN',
            guestId: move.side === 'RED' ? setup.redGuestId : setup.blackGuestId,
            fromSquare: { ...move.from },
            toSquare: { ...move.to },
            capture: move.capture ? { ...move.capture } : undefined,
            clockAfter: { ...move.clocks },
            stateHash: stateHash(parseFen(fen)),
            fen,
            checkState: 'NONE',
            createdAt: new Date(startedAt.getTime() + move.atMs),
          })),
      });
    }
    return matchId;
  }

  function getReplay(matchId: string, cookie?: string) {
    return fetch(`${baseUrl}/api/matches/${matchId}/replay`, {
      headers: cookie ? { cookie } : {},
    });
  }

  function storedPvp() {
    return db.match.findUniqueOrThrow({
      where: { matchId: pvpMatchId },
      include: { moves: { orderBy: { ply: 'asc' } } },
    });
  }

  async function expectReplayError(response: Response, status: number, code: ErrorCode) {
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code });
  }

  it('uses account seats for ranked history and replay while retaining guest games', async () => {
    onTestFinished(() => vi.unstubAllEnvs());
    vi.stubEnv('ACCOUNT_TOKEN_SECRET', randomUUID());
    const account = async (nickname: string) => {
      const { accountId } = await db.account.create({
        data: { nickname, emailNormalized: randomUUID() + '@example.org', passwordHash: 'unused' },
      });
      return { accountId, cookie: ACCESS_COOKIE + '=' + app.get(AccountTokens).sign(accountId) };
    };
    const [a, b, other] = await Promise.all(['Alice', 'Bob', 'Carol'].map(account));
    const matchId = await seedMatch({
      mode: 'PVP_RANKED',
      redAccountId: a.accountId,
      blackAccountId: b.accountId,
      winner: 'BLACK',
    });
    await db.ratingSettlement.create({
      data: {
        matchId,
        redAccountId: a.accountId,
        blackAccountId: b.accountId,
        redBefore: 1300,
        redAfter: 1282,
        blackBefore: 1200,
        blackAfter: 1218,
        winner: 'BLACK',
        settledAt: new Date(),
      },
    });
    const history = async (cookie: string, path = '') => {
      const response = await fetch(baseUrl + '/api/history' + path, { headers: { cookie } });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await history(b.cookie, '?mode=PVP_RANKED&outcome=WIN&q=alice')).toMatchObject({
      total: 1,
      items: [
        {
          matchId,
          mySide: 'BLACK',
          outcome: 'WIN',
          opponent: { name: 'Alice', rating: 1300 },
          eloDelta: 18,
        },
      ],
    });
    expect(await history(a.cookie, '/summary')).toMatchObject({ total: 1, losses: 1 });
    expect((await history(a.cookie, '/export')).pgn).toContain('Bob');
    expect(await history(a.cookie + '; ' + red.cookie)).toMatchObject({ total: 2 });
    expect(await history(other.cookie)).toMatchObject({ total: 0 });
    expect(await history(red.cookie, '?mode=PVP_RANKED')).toMatchObject({ total: 0 });
    for (const [cookie, mySide] of [
      [a.cookie, 'RED'],
      [b.cookie, 'BLACK'],
    ]) {
      const response = await getReplay(matchId, cookie);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        mySide,
        players: {
          RED: { name: 'Alice', rating: 1300, eloDelta: -18 },
          BLACK: { name: 'Bob', rating: 1200, eloDelta: 18 },
        },
      });
    }
    for (const cookie of [other.cookie, red.cookie]) {
      await expectReplayError(await getReplay(matchId, cookie), 403, 'ACCESS_DENIED');
    }
    await expectReplayError(await getReplay(pvpMatchId, a.cookie), 403, 'ACCESS_DENIED');
  });

  it('returns the same ordered PVP replay to both players and leaves the match unchanged', async () => {
    const before = await storedPvp();
    const redResponse = await getReplay(pvpMatchId, red.cookie);
    expect(redResponse.status).toBe(200);
    const replay: ReplayView = await redResponse.json();
    expect(replay).toMatchObject({
      matchId: pvpMatchId,
      mode: 'PVP',
      mySide: 'RED',
      players: {
        RED: { kind: 'HUMAN', name: red.nickname, aiDifficulty: null },
        BLACK: { kind: 'HUMAN', name: black.nickname, aiDifficulty: null },
      },
      timeControl,
      initialFen: initialCaptureFen,
      result: { winner: 'RED', endReason: 'RESIGN' },
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
    });
    expect(replay.moves).toEqual(captureGame.map(({ move }) => move));

    let position = parseFen(replay.initialFen);
    for (const { ply, side, from, to, capture } of replay.moves) {
      expect(position.turn).toBe(side);
      const piece = getPiece(position.board, from);
      expect(piece?.side).toBe(side);
      expect(getPiece(position.board, to)).toEqual(capture);
      expect(generateLegalMoves(position.board, from)).toContainEqual(to);
      position = {
        board: setPiece(setPiece(position.board, from, null), to, piece),
        turn: side === 'RED' ? 'BLACK' : 'RED',
      };
      expect(toFen(position), `board after ply ${ply}`).toBe(captureGame[ply - 1].fen);
    }

    const blackResponse = await getReplay(pvpMatchId, black.cookie);
    expect(blackResponse.status).toBe(200);
    expect(await blackResponse.json()).toEqual({ ...replay, mySide: 'BLACK' });
    expect(await storedPvp()).toEqual(before);
  });

  it('rejects an authenticated guest outside the PVP match', async () => {
    await expectReplayError(await getReplay(pvpMatchId, outsider.cookie), 403, 'ACCESS_DENIED');
  });

  it.each(['RED', 'BLACK'] as const)(
    'limits a PVE replay to its owner playing %s',
    async (side) => {
      const owner = side === 'RED' ? red : black;
      const aiSide = side === 'RED' ? 'BLACK' : 'RED';
      const moves = aiSide === 'RED' ? [aiOpening] : [];
      const matchId = await seedMatch(
        {
          mode: 'PVE',
          redGuestId: side === 'RED' ? owner.guestId : null,
          blackGuestId: side === 'BLACK' ? owner.guestId : null,
          aiSide,
          aiDifficulty: 'MEDIUM',
          winner: aiSide,
        },
        INITIAL_FEN,
        moves,
      );

      const response = await getReplay(matchId, owner.cookie);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        matchId,
        mode: 'PVE',
        mySide: side,
        players: {
          [side]: { kind: 'HUMAN', name: owner.nickname, aiDifficulty: null },
          [aiSide]: { kind: 'AI', aiDifficulty: 'MEDIUM' },
        },
        initialFen: INITIAL_FEN,
        moves: moves.map(({ move }) => move),
        result: { winner: aiSide, endReason: 'RESIGN' },
      });

      const otherPlayer = side === 'RED' ? black : red;
      await expectReplayError(await getReplay(matchId, otherPlayer.cookie), 403, 'ACCESS_DENIED');
    },
  );

  it('rejects a replay request without a guest session', async () => {
    await expectReplayError(await getReplay(pvpMatchId), 401, 'ACCESS_DENIED');
  });

  it('hides an unfinished replay from a participant', async () => {
    const matchId = await seedMatch({
      mode: 'PVP',
      status: 'IN_PROGRESS',
      redGuestId: red.guestId,
      blackGuestId: black.guestId,
    });
    await expectReplayError(await getReplay(matchId, red.cookie), 404, 'NOT_FOUND');
  });

  it('returns NOT_FOUND for an unknown match', async () => {
    await expectReplayError(await getReplay(randomUUID(), red.cookie), 404, 'NOT_FOUND');
  });
});
