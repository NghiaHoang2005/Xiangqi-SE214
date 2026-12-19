import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  ClientEvent,
  ErrorCode,
  GUEST_SESSION_COOKIE,
  ServerEvent,
  type Ack,
  type CreateAIMatchResult,
  type DrawOfferPayload,
  type GameEndedPayload,
  type GuestSessionView,
  type HistoryPage,
  type HistorySummary,
  type JoinMatchResult,
  type MatchFoundPayload,
  type MoveAcceptedPayload,
  type RankedTicketView,
  type RatingUpdatedPayload,
  type ReplayView,
  type RoomView,
} from '@xiangqi/shared';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { io, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../app.module';
import { configureApp } from '../bootstrap';
import { logOutput } from '../common/structured-logger';
import { PrismaService } from '../database/prisma.service';
import { AiWorkerService } from '../modules/ai/ai-worker.service';
import { refreshHash } from '../modules/auth/account-login.service';
import { ACCESS_COOKIE, REFRESH_COOKIE } from '../modules/auth/account-tokens';
import { RankedScheduler } from '../modules/ranked/ranked.scheduler';
import { RankedService } from '../modules/ranked/ranked.service';
import { TEST_DATABASE_URL, hasTestDb, resetTestDatabase } from '../test/test-db';

const ALLOWED_LOG_KEYS = new Set([
  'timestamp',
  'level',
  'context',
  'message',
  'requestId',
  'matchId',
  'reasonCode',
  'diagnostic',
]);

const DEFAULT_TIME_CONTROL = { initialMinutes: 10, incrementSeconds: 5 } as const;
const ACCOUNT_ORIGIN = 'https://xiangqi-sec.example.test';
const ACCOUNT_SECRET = 'scrum227-security-test-secret-with-at-least-32-bytes';

interface GuestClient {
  guest: GuestSessionView;
  cookie: string;
  rawToken: string;
  setCookieHeaders: string[];
  socket: Socket;
}

interface AccountClient {
  accountId: string;
  email: string;
  password: string;
  accessToken: string;
  refreshToken: string;
  cookieHeader: string;
  setCookieHeaders: string[];
  socket: Socket;
}

function extractCookieValue(setCookies: string[], name: string): string {
  const match = setCookies
    .filter((header) => !header.includes('Expires=Thu, 01 Jan 1970'))
    .find((header) => header.startsWith(`${name}=`));
  if (!match) throw new Error(`Missing Set-Cookie header for ${name}`);
  return match.split(';')[0].slice(name.length + 1);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function loadBuiltAiWorker(): AiWorkerService {
  const requireBuilt = createRequire(resolve(process.cwd(), 'package.json'));
  const built = requireBuilt('./dist/modules/ai/ai-worker.service.js') as {
    AiWorkerService: new () => AiWorkerService;
  };
  return new built.AiWorkerService();
}

async function waitForEvent<T>(socket: Socket, event: string, timeoutMs = 4000): Promise<T> {
  return new Promise<T>((resolveEvent, rejectEvent) => {
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      rejectEvent(new Error(`Timed out waiting for socket event ${event}`));
    }, timeoutMs);
    const onEvent = (payload: T) => {
      clearTimeout(timer);
      resolveEvent(payload);
    };
    socket.once(event, onEvent);
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

describe.skipIf(!hasTestDb)('SCRUM-227 security & privacy controls (E2E)', () => {
  const originalEnv = { ...process.env };
  let app: INestApplication;
  let db: PrismaService;
  let baseUrl: string;
  const openSockets = new Set<Socket>();

  function trackSocket(socket: Socket): Socket {
    openSockets.add(socket);
    return socket;
  }

  async function connectSocket(extraHeaders: Record<string, string> = {}): Promise<Socket> {
    const socket = trackSocket(
      io(baseUrl, {
        transports: ['websocket'],
        forceNew: true,
        reconnection: false,
        extraHeaders,
      }),
    );
    await new Promise<void>((resolveConnect, rejectConnect) => {
      socket.once('connect', resolveConnect);
      socket.once('connect_error', rejectConnect);
    });
    return socket;
  }

  async function createGuest(nickname?: string): Promise<GuestClient> {
    const response = await fetch(`${baseUrl}/api/guest-session`, {
      method: 'POST',
      headers: nickname !== undefined ? { 'content-type': 'application/json' } : {},
      body: nickname !== undefined ? JSON.stringify({ nickname }) : undefined,
    });
    expect(response.status).toBe(201);
    const setCookieHeaders = response.headers.getSetCookie();
    const rawToken = extractCookieValue(setCookieHeaders, GUEST_SESSION_COOKIE);
    const cookie = `${GUEST_SESSION_COOKIE}=${rawToken}`;
    const guest = (await response.json()) as GuestSessionView;
    const socket = await connectSocket({ cookie });
    return { guest, cookie, rawToken, setCookieHeaders, socket };
  }

  async function registerAndLoginAccount(
    options: { email?: string; password?: string; origin?: string } = {},
  ): Promise<AccountClient> {
    const email = options.email ?? `qa227-${randomUUID().slice(0, 8)}@example.test`;
    const password = options.password ?? 'SecTest-Password-227!';
    const clientOrigin = options.origin ?? ACCOUNT_ORIGIN;
    const register = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    expect(register.status).toBe(201);
    const registered = (await register.json()) as { accountId: string; email: string };
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: clientOrigin },
      body: JSON.stringify({ email, password, remember: true }),
    });
    expect(login.status).toBe(200);
    const setCookieHeaders = login.headers.getSetCookie();
    const accessToken = extractCookieValue(setCookieHeaders, ACCESS_COOKIE);
    const refreshToken = extractCookieValue(setCookieHeaders, REFRESH_COOKIE);
    const cookieHeader = `${ACCESS_COOKIE}=${accessToken}; ${REFRESH_COOKIE}=${refreshToken}`;
    const socket = await connectSocket({ cookie: cookieHeader, origin: clientOrigin });
    return {
      accountId: registered.accountId,
      email: registered.email,
      password,
      accessToken,
      refreshToken,
      cookieHeader,
      setCookieHeaders,
      socket,
    };
  }

  async function emitAck<T>(
    socket: Socket,
    event: string,
    payload: Record<string, unknown> = {},
  ): Promise<Ack<T>> {
    return socket.timeout(5000).emitWithAck(event, {
      requestId: `qa227_${randomUUID().slice(0, 8)}`,
      ...payload,
    }) as Promise<Ack<T>>;
  }

  async function createPvpMatch(redName = 'RedPlayer', blackName = 'BlackPlayer') {
    const red = await createGuest(redName);
    const black = await createGuest(blackName);
    const created = await emitAck<RoomView>(red.socket, ClientEvent.CreateRoom, {
      timeControl: DEFAULT_TIME_CONTROL,
      preferredSide: 'RED',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error.message);

    // Use roomId invite join so Suite 1/2/4 never consume joinCode rate-limit tokens.
    const joined = await emitAck<RoomView>(black.socket, ClientEvent.JoinRoom, {
      roomId: created.data.roomId,
    });
    expect(joined.ok).toBe(true);
    if (!joined.ok || !joined.data.matchId) throw new Error('PVP match did not start');
    const matchId = joined.data.matchId;

    const redJoin = await emitAck<JoinMatchResult>(red.socket, ClientEvent.JoinMatch, { matchId });
    const blackJoin = await emitAck<JoinMatchResult>(black.socket, ClientEvent.JoinMatch, {
      matchId,
    });
    expect(redJoin.ok).toBe(true);
    expect(blackJoin.ok).toBe(true);
    return { red, black, room: created.data, matchId };
  }

  async function createRankedMatch() {
    const first = await registerAndLoginAccount();
    const second = await registerAndLoginAccount();
    const firstFound = waitForEvent<MatchFoundPayload>(first.socket, ServerEvent.MatchFound);
    const secondFound = waitForEvent<MatchFoundPayload>(second.socket, ServerEvent.MatchFound);

    const t1 = await emitAck<RankedTicketView>(first.socket, ClientEvent.JoinRankedQueue);
    const t2 = await emitAck<RankedTicketView>(second.socket, ClientEvent.JoinRankedQueue);
    expect(t1.ok).toBe(true);
    expect(t2.ok).toBe(true);

    await app.get(RankedService).sweep();
    const [m1, m2] = await Promise.all([firstFound, secondFound]);
    expect(m1.matchId).toBe(m2.matchId);
    const matchId = m1.matchId;

    const red = m1.mySide === 'RED' ? first : second;
    const black = m1.mySide === 'RED' ? second : first;
    const redJoin = await emitAck<JoinMatchResult>(red.socket, ClientEvent.JoinMatch, { matchId });
    const blackJoin = await emitAck<JoinMatchResult>(black.socket, ClientEvent.JoinMatch, {
      matchId,
    });
    expect(redJoin.ok).toBe(true);
    expect(blackJoin.ok).toBe(true);
    return { red, black, matchId };
  }

  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.ACCOUNT_ORIGIN = ACCOUNT_ORIGIN;
    process.env.ACCOUNT_TOKEN_SECRET = ACCOUNT_SECRET;
    process.env.ACCOUNT_COOKIE_INSECURE_LOCAL = 'false';
    process.env.TRUSTED_PROXY_CIDRS = '';
    delete process.env.WEB_ORIGIN;

    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AiWorkerService)
      .useValue(loadBuiltAiWorker())
      .overrideProvider(RankedScheduler)
      .useValue({ onModuleInit() {}, onModuleDestroy() {} })
      .compile();

    app = configureApp(module.createNestApplication());
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    db = app.get(PrismaService);
  }, 30_000);

  afterEach(() => {
    for (const socket of openSockets) socket.close();
    openSockets.clear();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app?.close();
    for (const name of [
      'DATABASE_URL',
      'ACCOUNT_ORIGIN',
      'ACCOUNT_TOKEN_SECRET',
      'ACCOUNT_COOKIE_INSECURE_LOCAL',
      'TRUSTED_PROXY_CIDRS',
      'WEB_ORIGIN',
      'NODE_ENV',
    ]) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
  });

  describe('1. Server authority & anti-cheat (turn, moves, results, lifecycle)', () => {
    it('rejects out-of-turn moves, illegal moves, stale versions, and ignores spoofed client state', async () => {
      const { red, black, matchId } = await createPvpMatch();

      // BLACK attempts to move on RED's turn while spoofing side/turn/guestId/winner/clocks/fen.
      const outOfTurn = await emitAck<MoveAcceptedPayload>(black.socket, ClientEvent.SubmitMove, {
        matchId,
        moveId: randomUUID(),
        version: 0,
        from: { file: 1, rank: 7 },
        to: { file: 4, rank: 7 },
        side: 'RED',
        turn: 'BLACK',
        guestId: red.guest.guestId,
        winner: 'BLACK',
        endReason: 'CHECKMATE',
        clocks: { redMs: 0, blackMs: 999_999 },
        fen: '4k4/9/9/9/9/9/9/9/9/4K4 b',
      });
      expect(outOfTurn.ok).toBe(false);
      if (!outOfTurn.ok) expect(outOfTurn.error.code).toBe(ErrorCode.NOT_YOUR_TURN);

      // RED attempts an illegal move (moving opponent's piece and teleporting chariot).
      const moveOpponentPiece = await emitAck<MoveAcceptedPayload>(
        red.socket,
        ClientEvent.SubmitMove,
        {
          matchId,
          moveId: randomUUID(),
          version: 0,
          from: { file: 0, rank: 9 },
          to: { file: 0, rank: 8 },
          side: 'BLACK',
          winner: 'RED',
          endReason: 'CHECKMATE',
        },
      );
      expect(moveOpponentPiece.ok).toBe(false);
      if (!moveOpponentPiece.ok) expect(moveOpponentPiece.error.code).toBe(ErrorCode.MOVE_ILLEGAL);

      const teleport = await emitAck<MoveAcceptedPayload>(red.socket, ClientEvent.SubmitMove, {
        matchId,
        moveId: randomUUID(),
        version: 0,
        from: { file: 0, rank: 0 },
        to: { file: 4, rank: 9 },
        checkState: 'CHECKMATE',
        winner: 'RED',
      });
      expect(teleport.ok).toBe(false);
      if (!teleport.ok) expect(teleport.error.code).toBe(ErrorCode.MOVE_ILLEGAL);

      // Verify zero database mutations after rejected cheating attempts.
      const beforeRow = await db.match.findUniqueOrThrow({ where: { matchId } });
      expect(beforeRow.version).toBe(0);
      expect(beforeRow.turn).toBe('RED');
      expect(beforeRow.status).toBe('IN_PROGRESS');
      expect(await db.move.count({ where: { matchId } })).toBe(0);

      // RED sends a legal opening move with spoofed terminal result & clocks; server computes truth.
      const gameEndedOnBlack: GameEndedPayload[] = [];
      black.socket.on(ServerEvent.GameEnded, (p: GameEndedPayload) => gameEndedOnBlack.push(p));

      const legalRed = await emitAck<MoveAcceptedPayload>(red.socket, ClientEvent.SubmitMove, {
        matchId,
        moveId: randomUUID(),
        version: 0,
        from: { file: 1, rank: 2 },
        to: { file: 4, rank: 2 },
        turn: 'RED',
        winner: 'RED',
        endReason: 'CHECKMATE',
        clocks: { redMs: 9_999_999, blackMs: 0 },
      });
      expect(legalRed.ok).toBe(true);
      if (legalRed.ok) {
        expect(legalRed.data.side).toBe('RED');
        expect(legalRed.data.turn).toBe('BLACK');
        expect(legalRed.data.version).toBe(1);
        expect(legalRed.data.clocks.blackMs).toBeGreaterThan(500_000);
        expect(legalRed.data.clocks.redMs).toBeLessThanOrEqual(605_000);
      }

      // RED cannot move twice in a row.
      const doubleMove = await emitAck<MoveAcceptedPayload>(red.socket, ClientEvent.SubmitMove, {
        matchId,
        moveId: randomUUID(),
        version: 1,
        from: { file: 7, rank: 2 },
        to: { file: 4, rank: 2 },
      });
      expect(doubleMove.ok).toBe(false);
      if (!doubleMove.ok) expect(doubleMove.error.code).toBe(ErrorCode.NOT_YOUR_TURN);

      // BLACK cannot submit using a stale version.
      const staleBlack = await emitAck<MoveAcceptedPayload>(black.socket, ClientEvent.SubmitMove, {
        matchId,
        moveId: randomUUID(),
        version: 0,
        from: { file: 1, rank: 7 },
        to: { file: 4, rank: 7 },
      });
      expect(staleBlack.ok).toBe(false);
      if (!staleBlack.ok) expect(staleBlack.error.code).toBe(ErrorCode.STALE_STATE);

      await sleep(100);
      expect(gameEndedOnBlack).toHaveLength(0);
      const afterRow = await db.match.findUniqueOrThrow({ where: { matchId } });
      expect(afterRow.status).toBe('IN_PROGRESS');
      expect(afterRow.winner).toBeNull();
    });

    it('prevents clients from self-declaring winners, self-accepting draw offers, or closing others rooms', async () => {
      const { red, black, matchId } = await createPvpMatch();
      const outsider = await createGuest('Intruder');

      const blackEndedEvents: GameEndedPayload[] = [];
      black.socket.on(ServerEvent.GameEnded, (p: GameEndedPayload) => blackEndedEvents.push(p));

      // Forged server-only events emitted by clients must be ignored.
      red.socket.emit(ServerEvent.GameEnded, {
        matchId,
        version: 1,
        winner: 'RED',
        endReason: 'CHECKMATE',
      });
      red.socket.emit(ServerEvent.RatingUpdated, { matchId, players: {} });
      red.socket.emit('finalizeMatch', { matchId, winner: 'RED', endReason: 'CHECKMATE' });
      await sleep(100);
      expect(blackEndedEvents).toHaveLength(0);
      expect((await db.match.findUniqueOrThrow({ where: { matchId } })).status).toBe('IN_PROGRESS');

      // RED offers draw and tries to ACCEPT its own offer by spoofing BLACK's identity.
      const offer = await emitAck<DrawOfferPayload>(red.socket, ClientEvent.DrawOffer, {
        matchId,
        version: 0,
      });
      expect(offer.ok).toBe(true);
      if (!offer.ok) throw new Error(offer.error.message);

      const selfAccept = await emitAck<DrawOfferPayload>(red.socket, ClientEvent.DrawResponse, {
        matchId,
        offerId: offer.data.offerId,
        action: 'ACCEPT',
        side: 'BLACK',
        guestId: black.guest.guestId,
      });
      expect(selfAccept.ok).toBe(false);
      if (!selfAccept.ok) expect(selfAccept.error.code).toBe(ErrorCode.ACCESS_DENIED);

      // Outsider cannot respond to draw offer, offer draw, or resign.
      const outsiderAccept = await emitAck<DrawOfferPayload>(
        outsider.socket,
        ClientEvent.DrawResponse,
        { matchId, offerId: offer.data.offerId, action: 'ACCEPT' },
      );
      expect(outsiderAccept.ok).toBe(false);
      if (!outsiderAccept.ok) expect(outsiderAccept.error.code).toBe(ErrorCode.ACCESS_DENIED);

      const outsiderResign = await emitAck<GameEndedPayload>(outsider.socket, ClientEvent.Resign, {
        matchId,
        version: 0,
        side: 'RED',
        guestId: red.guest.guestId,
      });
      expect(outsiderResign.ok).toBe(false);
      if (!outsiderResign.ok) expect(outsiderResign.error.code).toBe(ErrorCode.ACCESS_DENIED);

      // When RED resigns while spoofing winner='RED' and side='BLACK', server awards win to BLACK.
      const resign = await emitAck<GameEndedPayload>(red.socket, ClientEvent.Resign, {
        matchId,
        version: 0,
        side: 'BLACK',
        guestId: black.guest.guestId,
        winner: 'RED',
        endReason: 'CHECKMATE',
      });
      expect(resign.ok).toBe(true);
      if (resign.ok) {
        expect(resign.data.winner).toBe('BLACK');
        expect(resign.data.endReason).toBe('RESIGN');
      }

      // Non-host cannot close another host's waiting room even when spoofing hostGuestId.
      const waitingRoom = await emitAck<RoomView>(red.socket, ClientEvent.CreateRoom, {
        timeControl: DEFAULT_TIME_CONTROL,
        preferredSide: 'RED',
      });
      expect(waitingRoom.ok).toBe(true);
      if (!waitingRoom.ok) throw new Error(waitingRoom.error.message);

      const forgedClose = await emitAck<RoomView>(outsider.socket, ClientEvent.CloseRoom, {
        roomId: waitingRoom.data.roomId,
        hostGuestId: red.guest.guestId,
      });
      expect(forgedClose.ok).toBe(false);
      if (!forgedClose.ok) expect(forgedClose.error.code).toBe(ErrorCode.ACCESS_DENIED);
      const roomRow = await db.room.findUniqueOrThrow({
        where: { roomId: waitingRoom.data.roomId },
      });
      expect(roomRow.status).toBe('WAITING');
    });

    it('enforces identity and turn authority across PVP_RANKED and PVE matches', async () => {
      // Guest socket without account cookie cannot enter ranked queue.
      const guestOnly = await createGuest('GuestNoAccount');
      const guestQueue = await emitAck<RankedTicketView>(
        guestOnly.socket,
        ClientEvent.JoinRankedQueue,
        { accountId: randomUUID(), elo: 2400 },
      );
      expect(guestQueue.ok).toBe(false);
      if (!guestQueue.ok) expect(guestQueue.error.code).toBe(ErrorCode.ACCESS_DENIED);

      // Valid account cookie with foreign Origin must be rejected on socket handshake auth.
      const { red, black, matchId } = await createRankedMatch();
      const outsiderAccount = await registerAndLoginAccount();
      const evilOriginSocket = await connectSocket({
        cookie: red.cookieHeader,
        origin: 'https://evil.example.test',
      });
      const evilQueue = await emitAck<RankedTicketView>(
        evilOriginSocket,
        ClientEvent.JoinRankedQueue,
      );
      expect(evilQueue.ok).toBe(false);
      if (!evilQueue.ok) expect(evilQueue.error.code).toBe(ErrorCode.ACCESS_DENIED);

      const evilJoin = await emitAck<JoinMatchResult>(evilOriginSocket, ClientEvent.JoinMatch, {
        matchId,
      });
      expect(evilJoin.ok).toBe(false);
      if (!evilJoin.ok) expect(evilJoin.error.code).toBe(ErrorCode.ACCESS_DENIED);

      // BLACK cannot move on RED's turn in ranked; third account & guest cannot join/move/resign.
      const wrongTurnRanked = await emitAck<MoveAcceptedPayload>(
        black.socket,
        ClientEvent.SubmitMove,
        {
          matchId,
          moveId: randomUUID(),
          version: 0,
          from: { file: 1, rank: 7 },
          to: { file: 4, rank: 7 },
          accountId: red.accountId,
          side: 'RED',
        },
      );
      expect(wrongTurnRanked.ok).toBe(false);
      if (!wrongTurnRanked.ok) expect(wrongTurnRanked.error.code).toBe(ErrorCode.NOT_YOUR_TURN);

      for (const unauthorized of [outsiderAccount.socket, guestOnly.socket]) {
        const j = await emitAck<JoinMatchResult>(unauthorized, ClientEvent.JoinMatch, { matchId });
        expect(j.ok).toBe(false);
        if (!j.ok) expect(j.error.code).toBe(ErrorCode.ACCESS_DENIED);

        const m = await emitAck<MoveAcceptedPayload>(unauthorized, ClientEvent.SubmitMove, {
          matchId,
          moveId: randomUUID(),
          version: 0,
          from: { file: 1, rank: 2 },
          to: { file: 4, rank: 2 },
        });
        expect(m.ok).toBe(false);
        if (!m.ok) expect(m.error.code).toBe(ErrorCode.ACCESS_DENIED);

        const r = await emitAck<GameEndedPayload>(unauthorized, ClientEvent.Resign, {
          matchId,
          version: 0,
        });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.error.code).toBe(ErrorCode.ACCESS_DENIED);
      }

      // PVE authority: outsider cannot access, human cannot draw-offer or move AI's pieces.
      const pve = await emitAck<CreateAIMatchResult>(guestOnly.socket, ClientEvent.CreateAIMatch, {
        timeControl: DEFAULT_TIME_CONTROL,
        preferredSide: 'RED',
        difficulty: 'EASY',
      });
      expect(pve.ok).toBe(true);
      if (!pve.ok) throw new Error(pve.error.message);
      const pveOutsider = await createGuest('PveOutsider');

      const pveIntrude = await emitAck<JoinMatchResult>(pveOutsider.socket, ClientEvent.JoinMatch, {
        matchId: pve.data.matchId,
      });
      expect(pveIntrude.ok).toBe(false);
      if (!pveIntrude.ok) expect(pveIntrude.error.code).toBe(ErrorCode.ACCESS_DENIED);

      const pveDraw = await emitAck<DrawOfferPayload>(guestOnly.socket, ClientEvent.DrawOffer, {
        matchId: pve.data.matchId,
        version: pve.data.version,
      });
      expect(pveDraw.ok).toBe(false);
      if (!pveDraw.ok) expect(pveDraw.error.code).toBe(ErrorCode.VALIDATION_FAILED);

      const moveAiPiece = await emitAck<MoveAcceptedPayload>(
        guestOnly.socket,
        ClientEvent.SubmitMove,
        {
          matchId: pve.data.matchId,
          moveId: randomUUID(),
          version: pve.data.version,
          from: { file: 1, rank: 7 },
          to: { file: 4, rank: 7 },
        },
      );
      expect(moveAiPiece.ok).toBe(false);
      if (!moveAiPiece.ok) expect(moveAiPiece.error.code).toBe(ErrorCode.MOVE_ILLEGAL);
    });
  });

  describe('2. Viewing permission & broadcast isolation (live socket, replay, history)', () => {
    it('blocks outsiders from live match broadcasts, replay, history, summary, and PGN export', async () => {
      const {
        red,
        black,
        matchId: pvpMatchId,
      } = await createPvpMatch('PrivateRedAlpha', 'PrivateBlackBeta');
      const outsider = await createGuest('NosyObserver');
      const { red: rRed, matchId: rankedMatchId } = await createRankedMatch();
      const outsiderAccount = await registerAndLoginAccount();

      // Attach listeners on outsider sockets to verify zero live broadcast leakage.
      const leakedEvents: Array<{ event: string; payload: unknown }> = [];
      for (const s of [outsider.socket, outsiderAccount.socket]) {
        for (const event of [
          ServerEvent.MoveAccepted,
          ServerEvent.DrawOffer,
          ServerEvent.GameEnded,
          ServerEvent.ConnectionState,
          ServerEvent.RoomUpdated,
          ServerEvent.MatchStarted,
          ServerEvent.MatchFound,
          ServerEvent.RatingUpdated,
        ]) {
          s.on(event, (payload: unknown) => leakedEvents.push({ event, payload }));
        }
      }

      // Outsider fails to join both PVP and PVP_RANKED matches.
      const pvpDeny = await emitAck<JoinMatchResult>(outsider.socket, ClientEvent.JoinMatch, {
        matchId: pvpMatchId,
      });
      expect(pvpDeny.ok).toBe(false);
      if (!pvpDeny.ok) expect(pvpDeny.error.code).toBe(ErrorCode.ACCESS_DENIED);

      const rankedDeny = await emitAck<JoinMatchResult>(
        outsiderAccount.socket,
        ClientEvent.JoinMatch,
        { matchId: rankedMatchId },
      );
      expect(rankedDeny.ok).toBe(false);
      if (!rankedDeny.ok) expect(rankedDeny.error.code).toBe(ErrorCode.ACCESS_DENIED);

      // Play move + resign on PVP, and resign on PVP_RANKED (emitting RatingUpdated).
      const move = await emitAck<MoveAcceptedPayload>(red.socket, ClientEvent.SubmitMove, {
        matchId: pvpMatchId,
        moveId: randomUUID(),
        version: 0,
        from: { file: 1, rank: 2 },
        to: { file: 4, rank: 2 },
      });
      expect(move.ok).toBe(true);

      const pvpEnded = await emitAck<GameEndedPayload>(black.socket, ClientEvent.Resign, {
        matchId: pvpMatchId,
        version: 1,
      });
      expect(pvpEnded.ok).toBe(true);

      const ratingEvent = waitForEvent<RatingUpdatedPayload>(
        rRed.socket,
        ServerEvent.RatingUpdated,
      );
      const rankedEnded = await emitAck<GameEndedPayload>(rRed.socket, ClientEvent.Resign, {
        matchId: rankedMatchId,
        version: 0,
      });
      expect(rankedEnded.ok).toBe(true);
      await ratingEvent;

      // Also finish a PVE match owned by RED.
      const pve = await emitAck<CreateAIMatchResult>(red.socket, ClientEvent.CreateAIMatch, {
        timeControl: DEFAULT_TIME_CONTROL,
        preferredSide: 'RED',
        difficulty: 'EASY',
      });
      expect(pve.ok).toBe(true);
      if (!pve.ok) throw new Error(pve.error.message);
      const pveEnd = await emitAck<GameEndedPayload>(red.socket, ClientEvent.Resign, {
        matchId: pve.data.matchId,
        version: pve.data.version,
      });
      expect(pveEnd.ok).toBe(true);

      await sleep(150);
      expect(leakedEvents).toEqual([]);

      // Unauthenticated HTTP callers get 401 ACCESS_DENIED on replay & history endpoints.
      for (const path of [
        `/api/matches/${pvpMatchId}/replay`,
        '/api/history',
        '/api/history/summary',
        '/api/history/export',
      ]) {
        const unauth = await fetch(`${baseUrl}${path}`);
        expect(unauth.status).toBe(401);
        expect(((await unauth.json()) as { code: string }).code).toBe(ErrorCode.ACCESS_DENIED);
      }

      // Outsider guest gets 403 ACCESS_DENIED on PVP, PVE, and PVP_RANKED replays.
      for (const targetMatchId of [pvpMatchId, pve.data.matchId, rankedMatchId]) {
        const forbidden = await fetch(`${baseUrl}/api/matches/${targetMatchId}/replay`, {
          headers: { cookie: outsider.cookie },
        });
        expect(forbidden.status).toBe(403);
        const body = (await forbidden.json()) as { code: string };
        expect(body.code).toBe(ErrorCode.ACCESS_DENIED);
        expect(JSON.stringify(body)).not.toContain('PrivateRedAlpha');
      }

      // Outsider history/summary/export return zero foreign matches even when searching by nickname.
      const outsiderHistoryRes = await fetch(`${baseUrl}/api/history?q=PrivateRedAlpha`, {
        headers: { cookie: outsider.cookie },
      });
      expect(outsiderHistoryRes.status).toBe(200);
      const outsiderHistory = (await outsiderHistoryRes.json()) as HistoryPage;
      expect(outsiderHistory.total).toBe(0);
      expect(outsiderHistory.items).toEqual([]);

      const outsiderSummaryRes = await fetch(`${baseUrl}/api/history/summary`, {
        headers: { cookie: outsider.cookie },
      });
      expect(outsiderSummaryRes.status).toBe(200);
      const outsiderSummary = (await outsiderSummaryRes.json()) as HistorySummary;
      expect(outsiderSummary.total).toBe(0);

      const outsiderExportRes = await fetch(`${baseUrl}/api/history/export?q=PrivateRedAlpha`, {
        headers: { cookie: outsider.cookie },
      });
      expect(outsiderExportRes.status).toBe(200);
      const outsiderExport = (await outsiderExportRes.json()) as { filename: string; pgn: string };
      expect(outsiderExport.pgn).toBe('');

      // Legitimate participant (RED) CAN view own replay and history.
      const redReplayRes = await fetch(`${baseUrl}/api/matches/${pvpMatchId}/replay`, {
        headers: { cookie: red.cookie },
      });
      expect(redReplayRes.status).toBe(200);
      const redReplay = (await redReplayRes.json()) as ReplayView;
      expect(redReplay.matchId).toBe(pvpMatchId);
      expect(redReplay.mySide).toBe('RED');
    });
  });

  describe('3. HTTPS/WSS hardening, cookie flags, entropy, JWT defense & log privacy', () => {
    it('enforces Secure/HttpOnly/SameSite cookies, >=128-bit entropy, closed CORS, and HTTPS production policy', async () => {
      // 1. Guest cookie flags, 256-bit token entropy, and SHA-256-only DB persistence.
      const guest = await createGuest('EntropyGuest');
      expect(guest.rawToken).toMatch(/^[\w-]{43}$/); // 32 bytes = 256 bits >= 128 bits
      const guestCookieHeader = guest.setCookieHeaders.find((h) =>
        h.startsWith(`${GUEST_SESSION_COOKIE}=`),
      )!;
      expect(guestCookieHeader).toContain('; HttpOnly');
      expect(guestCookieHeader).toContain('; Secure');
      expect(guestCookieHeader).toContain('; SameSite=Lax');
      expect(guestCookieHeader).toContain('; Path=/');
      expect(JSON.stringify(guest.guest)).not.toContain(guest.rawToken);

      const guestRow = await db.guestSession.findUniqueOrThrow({
        where: { guestId: guest.guest.guestId },
      });
      expect(guestRow.reconnectTokenHash).toBe(sha256Hex(guest.rawToken));
      expect(JSON.stringify(guestRow)).not.toContain(guest.rawToken);

      // 2. Room ID cryptographic entropy (32 bytes = 256 bits >= 128 bits).
      const roomAck = await emitAck<RoomView>(guest.socket, ClientEvent.CreateRoom, {
        timeControl: DEFAULT_TIME_CONTROL,
        preferredSide: 'RED',
      });
      expect(roomAck.ok).toBe(true);
      if (roomAck.ok) {
        expect(roomAck.data.roomId).toMatch(/^[\w-]{43}$/);
      }

      // 3. Account cookies (Secure + HttpOnly + SameSite=Strict + Cache-Control: no-store) + DB hash only.
      const account = await registerAndLoginAccount();
      for (const header of account.setCookieHeaders) {
        expect(header).toContain('; HttpOnly');
        expect(header).toContain('; Secure');
        expect(header).toContain('; SameSite=Strict');
      }
      const tokenRow = await db.authToken.findUniqueOrThrow({
        where: { tokenHash: refreshHash(account.refreshToken) },
      });
      expect(JSON.stringify(tokenRow)).not.toContain(account.refreshToken);

      // 4. Production fail-closed check: HTTP origin or insecure local flag in production must fail.
      const prevNodeEnv = process.env.NODE_ENV;
      const prevInsecure = process.env.ACCOUNT_COOKIE_INSECURE_LOCAL;
      const prevOrigin = process.env.ACCOUNT_ORIGIN;
      try {
        process.env.NODE_ENV = 'production';
        process.env.ACCOUNT_COOKIE_INSECURE_LOCAL = 'true';
        process.env.ACCOUNT_ORIGIN = 'http://localhost:5173';
        const prodInsecure = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost:5173' },
          body: JSON.stringify({
            email: account.email,
            password: account.password,
            remember: false,
          }),
        });
        expect(prodInsecure.status).toBe(500);
        expect(prodInsecure.headers.get('set-cookie')).toBeNull();

        process.env.NODE_ENV = 'development';
        process.env.ACCOUNT_COOKIE_INSECURE_LOCAL = 'false';
        process.env.ACCOUNT_ORIGIN = 'http://xiangqi.example.test';
        const httpOriginRejected = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://xiangqi.example.test' },
          body: JSON.stringify({
            email: account.email,
            password: account.password,
            remember: false,
          }),
        });
        expect(httpOriginRejected.status).toBe(500);
      } finally {
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
        process.env.ACCOUNT_COOKIE_INSECURE_LOCAL = prevInsecure ?? 'false';
        process.env.ACCOUNT_ORIGIN = prevOrigin ?? ACCOUNT_ORIGIN;
      }

      // 5. Socket.IO CORS stays closed when WEB_ORIGIN is unset.
      const preflight = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling`, {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example.test' },
      });
      expect(preflight.headers.get('access-control-allow-origin')).toBeNull();

      // 6. JWT forgery rejection: alg=none, tampered sub, wrong secret, duplicate cookie header.
      const [, payloadPart, sigPart] = account.accessToken.split('.');
      const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString(
        'base64url',
      );
      const forgedNone = `${noneHeader}.${payloadPart}.`;
      const victimId = randomUUID();
      const tamperedPayload = Buffer.from(
        JSON.stringify({
          ...JSON.parse(Buffer.from(payloadPart, 'base64url').toString()),
          sub: victimId,
        }),
      ).toString('base64url');
      const tamperedJwt = `${account.accessToken.split('.')[0]}.${tamperedPayload}.${sigPart}`;
      const wrongSecretSig = createHmac('sha256', 'wrong-secret-012345678901234567890123456789')
        .update(`${account.accessToken.split('.')[0]}.${tamperedPayload}`)
        .digest('base64url');
      const wrongSecretJwt = `${account.accessToken.split('.')[0]}.${tamperedPayload}.${wrongSecretSig}`;

      for (const badCookie of [
        `${ACCESS_COOKIE}=${forgedNone}`,
        `${ACCESS_COOKIE}=${tamperedJwt}`,
        `${ACCESS_COOKIE}=${wrongSecretJwt}`,
        `${ACCESS_COOKIE}=${account.accessToken}; ${ACCESS_COOKIE}=${account.accessToken}`,
      ]) {
        const meRes = await fetch(`${baseUrl}/api/auth/me`, {
          headers: { cookie: badCookie, origin: ACCOUNT_ORIGIN },
        });
        expect(meRes.status).toBe(200);
        expect(await meRes.json()).toBeNull();
      }

      // 7. Static verification of deployment & frontend HTTPS/WSS transport configuration.
      const repoRoot = resolve(process.cwd(), '..', '..');
      const demoCompose = readFileSync(resolve(repoRoot, 'docker-compose.demo.yml'), 'utf8');
      const nginxConf = readFileSync(resolve(repoRoot, 'apps/web/nginx.conf'), 'utf8');
      const webSocketSrc = readFileSync(resolve(repoRoot, 'apps/web/src/lib/socket.ts'), 'utf8');
      const webApiSrc = readFileSync(resolve(repoRoot, 'apps/web/src/lib/api.ts'), 'utf8');

      expect(demoCompose).toContain("ACCOUNT_COOKIE_INSECURE_LOCAL: 'false'");
      expect(demoCompose).toContain('ACCOUNT_ORIGIN:');
      expect(nginxConf).toContain('proxy_set_header Upgrade $http_upgrade;');
      expect(nginxConf).toContain('proxy_set_header Connection "upgrade";');
      expect(nginxConf).toContain('proxy_set_header X-Forwarded-For $remote_addr;');
      expect(webSocketSrc).not.toMatch(/ws:\/\/|http:\/\//i);
      expect(webApiSrc).not.toMatch(/http:\/\//i);
    });

    it('never leaks tokens, cookies, credentials, secrets, PII, or client IPs in structured logs', async () => {
      const secretNickname = 'CanaryNickSecret99';
      const canaryEmail = `canary-${randomUUID().slice(0, 8)}@secret.example.test`;
      const canaryPassword = 'CanaryRightPassword!99';
      const wrongPassword = 'CanaryWrongPassword!88';
      const bearerCanary = 'eyJ_CANARY_BEARER_SECRET_TOKEN_227';
      const spoofedIp = '203.0.113.77';

      const { red, matchId } = await createPvpMatch(secretNickname, 'OtherSecretNick');
      const outsider = await createGuest('OutsiderSecretNick');
      const account = await registerAndLoginAccount({
        email: canaryEmail,
        password: canaryPassword,
      });
      const guestTokenHash = sha256Hex(red.rawToken);
      const refreshTokenHash = refreshHash(account.refreshToken);

      const writeSpy = vi.spyOn(logOutput, 'write').mockImplementation(() => {});
      try {
        const sensitiveHeaders = {
          cookie: `${red.cookie}; ${account.cookieHeader}`,
          authorization: `Bearer ${bearerCanary}`,
          'x-forwarded-for': spoofedIp,
        };

        // HTTP 401 (missing guest cookie on history)
        await fetch(`${baseUrl}/api/history`, {
          headers: {
            authorization: `Bearer ${bearerCanary}`,
            'x-forwarded-for': spoofedIp,
            'x-request-id': 'qa227_log_http_401',
          },
        });

        // HTTP 403 (outsider replay access denied)
        await fetch(`${baseUrl}/api/matches/${matchId}/replay`, {
          headers: {
            cookie: `${outsider.cookie}; ${account.cookieHeader}`,
            authorization: `Bearer ${bearerCanary}`,
            'x-forwarded-for': spoofedIp,
            'x-request-id': 'qa227_log_http_403',
          },
        });

        // HTTP 401 (wrong account password)
        await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: ACCOUNT_ORIGIN,
            authorization: `Bearer ${bearerCanary}`,
            'x-forwarded-for': spoofedIp,
            'x-request-id': 'qa227_log_login_401',
          },
          body: JSON.stringify({ email: canaryEmail, password: wrongPassword, remember: true }),
        });

        // HTTP 403 (cross-origin refresh)
        await fetch(`${baseUrl}/api/auth/refresh`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://evil.example.test',
            ...sensitiveHeaders,
            'x-request-id': 'qa227_log_csrf_403',
          },
          body: '{}',
        });

        // HTTP 400 (invalid nickname)
        await fetch(`${baseUrl}/api/guest-session/me`, {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            ...sensitiveHeaders,
            'x-request-id': 'qa227_log_http_400',
          },
          body: JSON.stringify({ nickname: 'a'.repeat(500) }),
        });

        // Socket errors: unauthenticated CreateRoom, outsider JoinMatch, illegal SubmitMove, unauth RankedQueue
        const anonSocket = await connectSocket({
          authorization: `Bearer ${bearerCanary}`,
          'x-forwarded-for': spoofedIp,
        });
        await emitAck(anonSocket, ClientEvent.CreateRoom, {
          requestId: 'qa227_log_ws_anon',
          timeControl: DEFAULT_TIME_CONTROL,
          preferredSide: 'RED',
        });
        await emitAck(outsider.socket, ClientEvent.JoinMatch, {
          requestId: 'qa227_log_ws_outsider',
          matchId,
        });
        await emitAck(red.socket, ClientEvent.SubmitMove, {
          requestId: 'qa227_log_ws_illegal',
          matchId,
          moveId: randomUUID(),
          version: 0,
          from: { file: 0, rank: 0 },
          to: { file: 4, rank: 9 },
        });
        await emitAck(red.socket, ClientEvent.JoinRankedQueue, {
          requestId: 'qa227_log_ws_ranked_unauth',
        });

        // Verify logs actually fired with requestId & reasonCode, and ONLY allowlisted fields exist.
        const lines = writeSpy.mock.calls.map(([line]) => String(line));
        expect(lines.length).toBeGreaterThanOrEqual(9);
        const joined = lines.join('');

        for (const expectedReqId of [
          'qa227_log_http_401',
          'qa227_log_http_403',
          'qa227_log_login_401',
          'qa227_log_csrf_403',
          'qa227_log_http_400',
          'qa227_log_ws_anon',
          'qa227_log_ws_outsider',
          'qa227_log_ws_illegal',
          'qa227_log_ws_ranked_unauth',
        ]) {
          expect(joined).toContain(expectedReqId);
        }

        for (const rawLine of lines) {
          const parsed = JSON.parse(rawLine) as Record<string, unknown>;
          for (const key of Object.keys(parsed)) {
            expect(ALLOWED_LOG_KEYS.has(key)).toBe(true);
          }
        }

        // Verify zero occurrences of any token, cookie, secret, hash, credential, PII, or IP.
        const forbiddenSubstrings = [
          GUEST_SESSION_COOKIE,
          ACCESS_COOKIE,
          REFRESH_COOKIE,
          red.rawToken,
          outsider.rawToken,
          guestTokenHash,
          account.accessToken,
          account.refreshToken,
          refreshTokenHash,
          bearerCanary,
          'Bearer ',
          canaryEmail,
          canaryPassword,
          wrongPassword,
          secretNickname,
          'OtherSecretNick',
          'OutsiderSecretNick',
          red.guest.guestId,
          outsider.guest.guestId,
          account.accountId,
          ACCOUNT_SECRET,
          TEST_DATABASE_URL,
          spoofedIp,
          '127.0.0.1',
        ];
        for (const secret of forbiddenSubstrings) {
          expect(joined).not.toContain(secret);
        }
      } finally {
        writeSpy.mockRestore();
      }
    });
  });
});

describe.skipIf(!hasTestDb)(
  'SCRUM-227 room-code brute-force rate limit (>10/IP/min -> 15 min block, full AppModule E2E)',
  () => {
    const originalEnv = { ...process.env };
    let app: INestApplication;
    let db: PrismaService;
    let baseUrl: string;
    const openSockets = new Set<Socket>();

    async function createGuestSession() {
      const response = await fetch(`${baseUrl}/api/guest-session`, { method: 'POST' });
      expect(response.status).toBe(201);
      const rawToken = extractCookieValue(response.headers.getSetCookie(), GUEST_SESSION_COOKIE);
      return {
        cookie: `${GUEST_SESSION_COOKIE}=${rawToken}`,
        guest: (await response.json()) as GuestSessionView,
      };
    }

    async function connectGuest(cookie: string, extraHeaders: Record<string, string> = {}) {
      const socket = io(baseUrl, {
        transports: ['websocket'],
        forceNew: true,
        reconnection: false,
        extraHeaders: { cookie, ...extraHeaders },
      });
      openSockets.add(socket);
      await new Promise<void>((resolveConnect, rejectConnect) => {
        socket.once('connect', resolveConnect);
        socket.once('connect_error', rejectConnect);
      });
      return socket;
    }

    async function emitAck<T>(
      socket: Socket,
      event: string,
      payload: Record<string, unknown> = {},
    ): Promise<Ack<T>> {
      try {
        return (await socket.timeout(5000).emitWithAck(event, {
          requestId: `qa227_rl_${randomUUID().slice(0, 8)}`,
          ...payload,
        })) as Ack<T>;
      } catch (err) {
        throw new Error(
          `emitAck(${event}, ${JSON.stringify(payload)}) failed (connected=${socket.connected}): ${String(err)}`,
        );
      }
    }

    beforeAll(async () => {
      await (await resetTestDatabase()).$disconnect();
      process.env.DATABASE_URL = TEST_DATABASE_URL;
      process.env.ACCOUNT_ORIGIN = ACCOUNT_ORIGIN;
      process.env.ACCOUNT_TOKEN_SECRET = ACCOUNT_SECRET;
      process.env.ACCOUNT_COOKIE_INSECURE_LOCAL = 'false';
      process.env.TRUSTED_PROXY_CIDRS = '';

      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(RankedScheduler)
        .useValue({ onModuleInit() {}, onModuleDestroy() {} })
        .compile();

      app = configureApp(module.createNestApplication());
      app.useLogger(false);
      await app.listen(0, '127.0.0.1');
      baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
      db = app.get(PrismaService);
    }, 30_000);

    afterEach(() => {
      for (const socket of openSockets) socket.close();
      openSockets.clear();
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await app?.close();
      for (const name of [
        'DATABASE_URL',
        'ACCOUNT_ORIGIN',
        'ACCOUNT_TOKEN_SECRET',
        'ACCOUNT_COOKIE_INSECURE_LOCAL',
        'TRUSTED_PROXY_CIDRS',
      ]) {
        if (originalEnv[name] === undefined) delete process.env[name];
        else process.env[name] = originalEnv[name];
      }
    });

    it('blocks the 11th join-code attempt within 1 min for 15 min across guest sessions while preserving roomId/JoinMatch', async () => {
      const hostSession = await createGuestSession();
      const hostSocket = await connectGuest(hostSession.cookie);
      const room1 = await emitAck<RoomView>(hostSocket, ClientEvent.CreateRoom, {
        timeControl: DEFAULT_TIME_CONTROL,
        preferredSide: 'RED',
      });
      expect(room1.ok).toBe(true);
      if (!room1.ok) throw new Error(room1.error.message);

      // Pin Date.now() to control the exact 1-minute window and 15-minute block deadline.
      const baseNow = Date.now();
      let nowMs = baseNow;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
      const writeSpy = vi.spyOn(logOutput, 'write').mockImplementation(() => {});

      try {
        // Attempts 1..10 across rotating guest sessions & spoofed X-Forwarded-For headers.
        const payloads: Array<Record<string, unknown>> = [
          { joinCode: 'AAAAAA' },
          { joinCode: 'BBBBBB' },
          { joinCode: 'CCCCCC' },
          { joinCode: 'DDDDDD' },
          { joinCode: 'EEEEEE' },
          { joinCode: '123' }, // malformed short code still counts
          { joinCode: '' }, // empty code still counts
          {}, // missing roomId/joinCode still counts
          { roomId: room1.data.roomId, joinCode: 'FFFFFF' }, // both fields still counts
          { joinCode: 'GGGGGG', ip: '198.51.100.99' }, // spoofed body ip ignored
        ];

        for (const [index, body] of payloads.entries()) {
          const attacker = await createGuestSession();
          const attackerSocket = await connectGuest(attacker.cookie, {
            'x-forwarded-for': `203.0.113.${index + 1}`,
          });
          const res = await emitAck<RoomView>(attackerSocket, ClientEvent.JoinRoom, body);
          expect(res.ok).toBe(false);
          if (!res.ok) {
            expect(res.error.code).not.toBe(ErrorCode.RATE_LIMITED);
            expect([ErrorCode.ROOM_NOT_FOUND, ErrorCode.VALIDATION_FAILED]).toContain(
              res.error.code,
            );
          }
          attackerSocket.close();
        }

        // Attempt 11 (at +30s, still inside 60s window) with REAL valid joinCode + new guest + spoofed XFF.
        nowMs = baseNow + 30_000;
        const eleventh = await createGuestSession();
        const eleventhSocket = await connectGuest(eleventh.cookie, {
          'x-forwarded-for': '198.51.100.250',
        });
        const blocked = await emitAck<RoomView>(eleventhSocket, ClientEvent.JoinRoom, {
          requestId: 'qa227_rl_11th_blocked',
          joinCode: room1.data.joinCode,
        });
        expect(blocked.ok).toBe(false);
        if (!blocked.ok) {
          expect(blocked.error.code).toBe(ErrorCode.RATE_LIMITED);
          expect(blocked.error.details).toEqual({ retryAfterMs: 15 * 60_000 });
          expect(JSON.stringify(blocked.error)).not.toContain(room1.data.joinCode);
          expect(JSON.stringify(blocked.error)).not.toContain('127.0.0.1');
        }

        // Confirm DB was untouched: room1 is still WAITING with only host seat.
        const stillWaiting = await db.room.findUniqueOrThrow({
          where: { roomId: room1.data.roomId },
          include: { seats: true },
        });
        expect(stillWaiting.status).toBe('WAITING');
        expect(stillWaiting.seats).toHaveLength(1);

        // During the 15-minute block, roomId invite link & JoinMatch remain exempt and work.
        const invitedGuest = await createGuestSession();
        const invitedSocket = await connectGuest(invitedGuest.cookie);
        const joinedByRoomId = await emitAck<RoomView>(invitedSocket, ClientEvent.JoinRoom, {
          roomId: room1.data.roomId,
        });
        expect(joinedByRoomId.ok).toBe(true);
        if (!joinedByRoomId.ok || !joinedByRoomId.data.matchId) {
          throw new Error('roomId join should remain exempt during joinCode block');
        }
        const joinMatchAck = await emitAck<JoinMatchResult>(invitedSocket, ClientEvent.JoinMatch, {
          matchId: joinedByRoomId.data.matchId,
        });
        expect(joinMatchAck.ok).toBe(true);

        // At 15 min - 1 ms: still blocked with retryAfterMs === 1 on a brand-new connection (no lock extension).
        nowMs = baseNow + 30_000 + 15 * 60_000 - 1;
        const beforeExpirySocket = await connectGuest(eleventh.cookie);
        const almostUnblocked = await emitAck<RoomView>(beforeExpirySocket, ClientEvent.JoinRoom, {
          joinCode: room1.data.joinCode,
        });
        expect(almostUnblocked.ok).toBe(false);
        if (!almostUnblocked.ok) {
          expect(almostUnblocked.error.code).toBe(ErrorCode.RATE_LIMITED);
          expect(almostUnblocked.error.details).toEqual({ retryAfterMs: 1 });
        }

        // At exactly +15 min: block expires and valid joinCode succeeds against real PostgreSQL.
        nowMs = baseNow + 30_000 + 15 * 60_000;
        const hostSocket2 = await connectGuest(hostSession.cookie);
        const room2 = await emitAck<RoomView>(hostSocket2, ClientEvent.CreateRoom, {
          timeControl: DEFAULT_TIME_CONTROL,
          preferredSide: 'RED',
        });
        expect(room2.ok).toBe(true);
        if (!room2.ok) throw new Error(room2.error.message);

        const afterExpirySocket = await connectGuest(eleventh.cookie);
        const recovered = await emitAck<RoomView>(afterExpirySocket, ClientEvent.JoinRoom, {
          joinCode: room2.data.joinCode,
        });
        expect(recovered.ok).toBe(true);
        if (recovered.ok) {
          expect(recovered.data.roomId).toBe(room2.data.roomId);
          expect(recovered.data.status).toBe('STARTED');
        }

        // Confirm RATE_LIMITED log line has requestId & reasonCode, no token/joinCode/IP.
        const rlLogs = writeSpy.mock.calls.map(([line]) => String(line)).join('');
        expect(rlLogs).toContain('qa227_rl_11th_blocked');
        expect(rlLogs).toContain(ErrorCode.RATE_LIMITED);
        expect(rlLogs).not.toContain(room1.data.joinCode);
        expect(rlLogs).not.toContain('127.0.0.1');
        expect(rlLogs).not.toContain('198.51.100.250');
      } finally {
        writeSpy.mockRestore();
        nowSpy.mockRestore();
      }
    }, 20_000);
  },
);
