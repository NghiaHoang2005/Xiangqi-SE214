import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const serverRequire = createRequire(resolve(import.meta.dirname, '../../apps/server/package.json'));
const { io } = serverRequire('socket.io-client');
const { ClientEvent, ServerEvent, SystemEvent } = serverRequire('@xiangqi/shared');
const { parseFen, stateHash } = serverRequire('@xiangqi/rules');

const FIXTURE = JSON.parse(
  readFileSync(resolve(import.meta.dirname, 'fixtures/pvp-50-plies.json'), 'utf8'),
);

function envInt(name, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid integer for ${name}: ${raw}`);
  }
  return Math.max(min, Math.min(max, parsed));
}

function parseReconnectPlies(raw, movesPerMatch) {
  if (raw === undefined || raw === '') {
    return [19, 36].filter((ply) => ply > 0 && ply < movesPerMatch);
  }
  if (raw === 'none' || raw === '0') return [];
  return raw
    .split(',')
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((ply) => Number.isFinite(ply) && ply > 0 && ply < movesPerMatch)
    .sort((a, b) => a - b);
}

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const MATCH_COUNT = envInt('MATCH_COUNT', 20, 1, 200);
const MOVES_PER_MATCH = envInt('MOVES_PER_MATCH', 50, 1, 500);
const MOVE_PACE_MS = envInt('MOVE_PACE_MS', 120, 0, 5000);
const RECONNECT_PLIES = parseReconnectPlies(process.env.RECONNECT_PLIES, MOVES_PER_MATCH);
// Server AiWorkerService enforces AI_WORKER_LIMIT = 2 with 0 queued jobs (SCRUM-187).
const AI_VUS = envInt('AI_VUS', 1, 0, 2);
const AI_TURNS_PER_VU = envInt('AI_TURNS_PER_VU', 18, 0, 100);
const RTT_BASELINE_SAMPLES = envInt('RTT_BASELINE_SAMPLES', 30, 1, 200);
const RTT_LOADED_SAMPLES = envInt('RTT_LOADED_SAMPLES', 35, 1, 500);
const RTT_LOADED_INTERVAL_MS = envInt('RTT_LOADED_INTERVAL_MS', 250, 50, 5000);
const ACK_TIMEOUT_MS = envInt('ACK_TIMEOUT_MS', 15_000, 1000, 60_000);
const AI_TIMEOUT_MS = envInt('AI_TIMEOUT_MS', 15_000, 2000, 60_000);
const SUMMARY_JSON = process.env.SUMMARY_JSON || '';

const EXPECTED_TOTAL_MOVES = MATCH_COUNT * MOVES_PER_MATCH;
const EXPECTED_TOTAL_AI_TURNS = AI_VUS * AI_TURNS_PER_VU;
const DIFFICULTIES = ['EASY', 'MEDIUM', 'HARD'];

const stats = {
  socketRtt: [],
  rttBaseline: [],
  rttLoaded: [],
  httpHealthRtt: [],
  submitMoveAccepted: [],
  submitMoveAck: [],
  moveOpponentDelivery: [],
  reconnectTotal: [],
  reconnectJoinMatch: [],
  aiTurnOverall: [],
  aiTurnEasy: [],
  aiTurnMedium: [],
  aiTurnHard: [],
  movesCommitted: 0,
  matchesCompleted: 0,
  reconnectsCompleted: 0,
  aiTurnsCompleted: 0,
  hashChecksPassed: 0,
  hashChecksTotal: 0,
  errors: [],
};

const openSockets = new Set();

function moveAtPly(ply) {
  if (ply <= FIXTURE.moves.length) {
    return FIXTURE.moves[ply - 1];
  }
  const offset = (ply - FIXTURE.moves.length - 1) % FIXTURE.extensionCycle.length;
  return FIXTURE.extensionCycle[offset];
}

function assertAck(ack, label) {
  if (!ack || ack.ok !== true) {
    const code = ack?.error?.code ?? 'UNKNOWN';
    const message = ack?.error?.message ?? 'No ACK error body';
    throw new Error(`${label} failed with ${code}: ${message}`);
  }
  return ack.data;
}

function checkStateHash(fen, expectedHash) {
  stats.hashChecksTotal += 1;
  const computed = stateHash(parseFen(fen));
  if (computed !== expectedHash) {
    throw new Error(
      `NFR-06 stateHash mismatch for FEN "${fen}": computed=${computed} server=${expectedHash}`,
    );
  }
  stats.hashChecksPassed += 1;
}

async function createGuestSession(nickname) {
  const response = await fetch(`${BASE_URL}/api/guest-session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(nickname ? { nickname } : {}),
    signal: AbortSignal.timeout(ACK_TIMEOUT_MS),
  });
  if (response.status !== 201) {
    throw new Error(`POST /api/guest-session returned ${response.status}`);
  }
  const setCookie = response.headers.get('set-cookie') || '';
  const match = setCookie.match(/(?:^|[;\s,])(xq_rt=[\w-]{43})/);
  if (!match) {
    throw new Error('POST /api/guest-session did not return an xq_rt cookie');
  }
  const body = await response.json();
  return { guestId: body.guestId, nickname: body.nickname, cookie: match[1] };
}

async function connectSocket(cookie) {
  const socket = io(BASE_URL, {
    transports: ['websocket'],
    reconnection: false,
    timeout: ACK_TIMEOUT_MS,
    extraHeaders: { cookie },
  });
  openSockets.add(socket);
  await new Promise((resolveConnect, rejectConnect) => {
    const onConnect = () => {
      socket.off('connect_error', onError);
      resolveConnect();
    };
    const onError = (err) => {
      socket.off('connect', onConnect);
      rejectConnect(err);
    };
    socket.once('connect', onConnect);
    socket.once('connect_error', onError);
  });
  return socket;
}

function closeSocket(socket) {
  if (!socket) return;
  openSockets.delete(socket);
  socket.disconnect();
}

async function emitWithAck(socket, event, payload, timeoutMs = ACK_TIMEOUT_MS) {
  const startedAt = performance.now();
  const ack = await socket.timeout(timeoutMs).emitWithAck(event, payload);
  return { ack, elapsedMs: performance.now() - startedAt };
}

function waitForEvent(socket, event, predicate, timeoutMs = ACK_TIMEOUT_MS) {
  return new Promise((resolveEvent, rejectEvent) => {
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      rejectEvent(new Error(`Timed out after ${timeoutMs} ms waiting for "${event}"`));
    }, timeoutMs);
    function onEvent(payload) {
      if (predicate && !predicate(payload)) return;
      clearTimeout(timer);
      socket.off(event, onEvent);
      resolveEvent({ payload, receivedAt: performance.now() });
    }
    socket.on(event, onEvent);
  });
}

async function checkHttpProbe(path) {
  const startedAt = performance.now();
  const response = await fetch(`${BASE_URL}${path}`, {
    signal: AbortSignal.timeout(ACK_TIMEOUT_MS),
  });
  const elapsedMs = performance.now() - startedAt;
  if (!response.ok) {
    throw new Error(`GET ${path} failed with HTTP ${response.status}`);
  }
  return elapsedMs;
}

async function runRttBaseline() {
  const healthMs = await checkHttpProbe('/api/health');
  await checkHttpProbe('/api/ready');
  stats.httpHealthRtt.push(healthMs);

  const guest = await createGuestSession('SockRTTBase');
  const socket = await connectSocket(guest.cookie);
  try {
    const warmup = await emitWithAck(socket, SystemEvent.Ping, { requestId: randomUUID() });
    assertAck(warmup.ack, 'Baseline warmup Ping');

    for (let i = 0; i < RTT_BASELINE_SAMPLES; i += 1) {
      const { ack, elapsedMs } = await emitWithAck(socket, SystemEvent.Ping, {
        requestId: randomUUID(),
      });
      assertAck(ack, 'Baseline Ping');
      stats.rttBaseline.push(elapsedMs);
      stats.socketRtt.push(elapsedMs);
    }
  } finally {
    closeSocket(socket);
  }
}

async function runRttLoaded(stopSignal) {
  const guest = await createGuestSession('SockRTTLoad');
  const socket = await connectSocket(guest.cookie);
  try {
    for (let i = 0; i < RTT_LOADED_SAMPLES; i += 1) {
      if (stopSignal.stopped && i >= 10) break;
      const { ack, elapsedMs } = await emitWithAck(socket, SystemEvent.Ping, {
        requestId: randomUUID(),
      });
      assertAck(ack, 'Loaded Ping');
      stats.rttLoaded.push(elapsedMs);
      stats.socketRtt.push(elapsedMs);

      if (i % 5 === 0) {
        stats.httpHealthRtt.push(await checkHttpProbe('/api/health'));
      }
      await delay(RTT_LOADED_INTERVAL_MS);
    }
  } finally {
    closeSocket(socket);
  }
}

async function runPvpMatch(matchNumber) {
  let redSocket = null;
  let blackSocket = null;
  try {
    await delay(((matchNumber - 1) % 20) * 10);

    const [redGuest, blackGuest] = await Promise.all([
      createGuestSession(`SRed_${matchNumber}`),
      createGuestSession(`SBlk_${matchNumber}`),
    ]);
    [redSocket, blackSocket] = await Promise.all([
      connectSocket(redGuest.cookie),
      connectSocket(blackGuest.cookie),
    ]);

    const createResult = await emitWithAck(redSocket, ClientEvent.CreateRoom, {
      requestId: randomUUID(),
      timeControl: { initialMinutes: 15, incrementSeconds: 5 },
      preferredSide: 'RED',
    });
    const room = assertAck(createResult.ack, `CreateRoom(match=${matchNumber})`);

    const redStartedWaiter = waitForEvent(
      redSocket,
      ServerEvent.MatchStarted,
      (payload) => payload?.roomId === room.roomId,
    );
    // Invite-link roomId join avoids the per-IP 10/min RoomCodeRateLimiter (SCRUM-226).
    const joinRoomResult = await emitWithAck(blackSocket, ClientEvent.JoinRoom, {
      requestId: randomUUID(),
      roomId: room.roomId,
    });
    const joinedRoom = assertAck(joinRoomResult.ack, `JoinRoom(match=${matchNumber})`);
    const matchId = joinedRoom.matchId;
    if (!matchId) throw new Error(`JoinRoom(match=${matchNumber}) did not start a match`);

    const { payload: started } = await redStartedWaiter;
    if (started.matchId !== matchId) {
      throw new Error(`MatchStarted matchId mismatch: ${started.matchId} !== ${matchId}`);
    }

    const [redJoinResult, blackJoinResult] = await Promise.all([
      emitWithAck(redSocket, ClientEvent.JoinMatch, {
        requestId: randomUUID(),
        matchId,
        afterPly: 0,
      }),
      emitWithAck(blackSocket, ClientEvent.JoinMatch, {
        requestId: randomUUID(),
        matchId,
        afterPly: 0,
      }),
    ]);
    const redInit = assertAck(redJoinResult.ack, `JoinMatch RED(match=${matchNumber})`);
    const blackInit = assertAck(blackJoinResult.ack, `JoinMatch BLACK(match=${matchNumber})`);
    checkStateHash(redInit.fen, redInit.stateHash);
    checkStateHash(blackInit.fen, blackInit.stateHash);

    let version = redInit.version;
    let lastFen = redInit.fen;
    let lastStateHash = redInit.stateHash;
    const reconnectSet = new Set(RECONNECT_PLIES);
    let pendingReconnect = null;

    for (let ply = 1; ply <= MOVES_PER_MATCH; ply += 1) {
      const planned = moveAtPly(ply);
      const isRedTurn = ply % 2 === 1;
      const activeSocket = isRedTurn ? redSocket : blackSocket;
      const opponentSocket = isRedTurn ? blackSocket : redSocket;
      const moveId = randomUUID();
      const request = {
        requestId: randomUUID(),
        matchId,
        moveId,
        version,
        from: planned.from,
        to: planned.to,
      };

      const startedAt = performance.now();
      const moverEventWaiter = waitForEvent(
        activeSocket,
        ServerEvent.MoveAccepted,
        (payload) => payload?.moveId === moveId,
      );
      const opponentOnline =
        !pendingReconnect || pendingReconnect.disconnectedSide !== (isRedTurn ? 'BLACK' : 'RED');
      const opponentEventWaiter = opponentOnline
        ? waitForEvent(
            opponentSocket,
            ServerEvent.MoveAccepted,
            (payload) => payload?.moveId === moveId,
          )
        : null;

      const ackResult = await emitWithAck(activeSocket, ClientEvent.SubmitMove, request);
      const accepted = assertAck(ackResult.ack, `SubmitMove(match=${matchNumber}, ply=${ply})`);
      const moverEvent = await moverEventWaiter;
      const opponentEvent = opponentEventWaiter ? await opponentEventWaiter : null;

      const ackDuration = ackResult.elapsedMs;
      const moverDeliveryDuration = moverEvent.receivedAt - startedAt;
      const opponentDeliveryDuration = opponentEvent
        ? opponentEvent.receivedAt - startedAt
        : moverDeliveryDuration;
      const endToEndDuration = Math.max(
        ackDuration,
        moverDeliveryDuration,
        opponentDeliveryDuration,
      );

      stats.submitMoveAck.push(ackDuration);
      stats.submitMoveAccepted.push(endToEndDuration);
      if (opponentEvent) stats.moveOpponentDelivery.push(opponentDeliveryDuration);

      if (accepted.ply !== ply || accepted.version !== version + 1) {
        throw new Error(
          `Unexpected ply/version at match=${matchNumber}: got ply=${accepted.ply} v=${accepted.version}`,
        );
      }
      if (
        moverEvent.payload.stateHash !== accepted.stateHash ||
        moverEvent.payload.fen !== accepted.fen ||
        (opponentEvent &&
          (opponentEvent.payload.stateHash !== accepted.stateHash ||
            opponentEvent.payload.fen !== accepted.fen))
      ) {
        throw new Error(`Client divergence detected at match=${matchNumber}, ply=${ply}`);
      }
      checkStateHash(accepted.fen, accepted.stateHash);

      version = accepted.version;
      lastFen = accepted.fen;
      lastStateHash = accepted.stateHash;
      stats.movesCommitted += 1;

      if (pendingReconnect) {
        const { disconnectedSide, cookie, afterPly } = pendingReconnect;
        const watcherSocket = disconnectedSide === 'RED' ? blackSocket : redSocket;
        const connectedEventWaiter = waitForEvent(
          watcherSocket,
          ServerEvent.ConnectionState,
          (payload) =>
            payload?.matchId === matchId &&
            payload?.side === disconnectedSide &&
            payload?.connectionState === 'CONNECTED',
        );

        const reconnectStart = performance.now();
        const freshSocket = await connectSocket(cookie);
        const resumeResult = await emitWithAck(freshSocket, ClientEvent.JoinMatch, {
          requestId: randomUUID(),
          matchId,
          afterPly,
        });
        const resumed = assertAck(resumeResult.ack, `Reconnect JoinMatch(match=${matchNumber})`);
        const totalReconnectDuration = performance.now() - reconnectStart;

        stats.reconnectTotal.push(totalReconnectDuration);
        stats.reconnectJoinMatch.push(resumeResult.elapsedMs);

        if (
          resumed.ply !== ply ||
          resumed.version !== version ||
          resumed.fen !== lastFen ||
          resumed.stateHash !== lastStateHash ||
          resumed.history.length !== 1 ||
          resumed.history[0].moveId !== moveId
        ) {
          throw new Error(`Reconnect catch-up mismatch at match=${matchNumber}, ply=${ply}`);
        }
        checkStateHash(resumed.fen, resumed.stateHash);
        await connectedEventWaiter;

        if (disconnectedSide === 'RED') redSocket = freshSocket;
        else blackSocket = freshSocket;
        pendingReconnect = null;
        stats.reconnectsCompleted += 1;
      } else if (reconnectSet.has(ply)) {
        const disconnectedSide = isRedTurn ? 'RED' : 'BLACK';
        const droppingSocket = isRedTurn ? redSocket : blackSocket;
        const watcherSocket = isRedTurn ? blackSocket : redSocket;
        const cookie = isRedTurn ? redGuest.cookie : blackGuest.cookie;

        const reconnectingWaiter = waitForEvent(
          watcherSocket,
          ServerEvent.ConnectionState,
          (payload) =>
            payload?.matchId === matchId &&
            payload?.side === disconnectedSide &&
            payload?.connectionState === 'RECONNECTING',
        );
        closeSocket(droppingSocket);
        const { payload: reconnectingEvent } = await reconnectingWaiter;
        const graceMs =
          Date.parse(reconnectingEvent.policyDeadline) -
          Date.parse(reconnectingEvent.disconnectedAt);
        if (graceMs !== 600_000) {
          throw new Error(`Unexpected reconnect grace window: ${graceMs} ms`);
        }
        if (disconnectedSide === 'RED') redSocket = null;
        else blackSocket = null;
        pendingReconnect = { disconnectedSide, cookie, afterPly: ply };
      }

      if (MOVE_PACE_MS > 0 && ply < MOVES_PER_MATCH) {
        await delay(MOVE_PACE_MS);
      }
    }

    if (
      MOVES_PER_MATCH === FIXTURE.moves.length &&
      (lastFen !== FIXTURE.expectedFinalFen || lastStateHash !== FIXTURE.expectedFinalStateHash)
    ) {
      throw new Error(`Final board mismatch at match=${matchNumber}`);
    }

    const blackEndWaiter = waitForEvent(
      blackSocket,
      ServerEvent.GameEnded,
      (payload) => payload?.matchId === matchId,
    );
    const resignResult = await emitWithAck(redSocket, ClientEvent.Resign, {
      requestId: randomUUID(),
      matchId,
      version,
    });
    const ended = assertAck(resignResult.ack, `Resign(match=${matchNumber})`);
    const { payload: blackEnded } = await blackEndWaiter;
    if (ended.endReason !== 'RESIGN' || blackEnded.endReason !== 'RESIGN') {
      throw new Error(`Unexpected resign end payload at match=${matchNumber}`);
    }

    stats.matchesCompleted += 1;
  } finally {
    closeSocket(redSocket);
    closeSocket(blackSocket);
  }
}

async function runAiWorker(workerId) {
  const guest = await createGuestSession(`SockAI_${workerId}`);
  const socket = await connectSocket(guest.cookie);
  try {
    for (let i = 0; i < AI_TURNS_PER_VU; i += 1) {
      const difficulty = DIFFICULTIES[i % DIFFICULTIES.length];
      const opening = FIXTURE.aiOpeningMoves[(i + workerId) % FIXTURE.aiOpeningMoves.length];

      const createResult = await emitWithAck(
        socket,
        ClientEvent.CreateAIMatch,
        {
          requestId: randomUUID(),
          timeControl: { initialMinutes: 15, incrementSeconds: 0 },
          preferredSide: 'RED',
          difficulty,
        },
        AI_TIMEOUT_MS,
      );
      const created = assertAck(createResult.ack, `CreateAIMatch(${difficulty})`);
      const matchId = created.matchId;

      assertAck(
        (
          await emitWithAck(socket, ClientEvent.JoinMatch, {
            requestId: randomUUID(),
            matchId,
            afterPly: 0,
          })
        ).ack,
        `JoinMatch AI(${difficulty})`,
      );

      let aiErrorPayload = null;
      const onAiError = (payload) => {
        if (payload?.matchId === matchId) aiErrorPayload = payload;
      };
      socket.on(ServerEvent.AIError, onAiError);

      try {
        const thinkingWaiter = waitForEvent(
          socket,
          ServerEvent.AIThinking,
          (payload) => payload?.matchId === matchId && payload?.attempt === 1,
          AI_TIMEOUT_MS,
        );
        const aiMoveWaiter = waitForEvent(
          socket,
          ServerEvent.MoveAccepted,
          (payload) => payload?.matchId === matchId && payload?.actorType === 'AI',
          AI_TIMEOUT_MS,
        );

        const startedAt = performance.now();
        const humanResult = await emitWithAck(socket, ClientEvent.SubmitMove, {
          requestId: randomUUID(),
          matchId,
          moveId: randomUUID(),
          version: 0,
          from: opening.from,
          to: opening.to,
        });
        const humanAccepted = assertAck(humanResult.ack, `Human SubmitMove AI(${difficulty})`);
        checkStateHash(humanAccepted.fen, humanAccepted.stateHash);

        await thinkingWaiter;
        const aiMoveEvent = await aiMoveWaiter;
        const durationMs = aiMoveEvent.receivedAt - startedAt;

        if (aiErrorPayload) {
          throw new Error(`Received AIError on ${difficulty}: ${JSON.stringify(aiErrorPayload)}`);
        }
        checkStateHash(aiMoveEvent.payload.fen, aiMoveEvent.payload.stateHash);

        stats.aiTurnOverall.push(durationMs);
        if (difficulty === 'EASY') stats.aiTurnEasy.push(durationMs);
        else if (difficulty === 'MEDIUM') stats.aiTurnMedium.push(durationMs);
        else stats.aiTurnHard.push(durationMs);
        stats.aiTurnsCompleted += 1;

        assertAck(
          (
            await emitWithAck(socket, ClientEvent.Resign, {
              requestId: randomUUID(),
              matchId,
              version: aiMoveEvent.payload.version,
            })
          ).ack,
          `Resign AI(${difficulty})`,
        );
      } finally {
        socket.off(ServerEvent.AIError, onAiError);
      }
    }
  } finally {
    closeSocket(socket);
  }
}

function summarize(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
  const avg = sorted.reduce((acc, x) => acc + x, 0) / sorted.length;
  const round = (x) => Number(x.toFixed(2));
  return {
    count: sorted.length,
    minMs: round(sorted[0]),
    avgMs: round(avg),
    p50Ms: round(percentile(0.5)),
    p95Ms: round(percentile(0.95)),
    p99Ms: round(percentile(0.99)),
    maxMs: round(sorted[sorted.length - 1]),
  };
}

function formatRow(label, metric, limitMs) {
  const limit = limitMs == null ? '—'.padStart(10) : `<= ${limitMs} ms`.padStart(10);
  if (!metric) {
    return `| ${label.padEnd(28)} |      0 |        n/a |        n/a |        n/a | ${limit} | INFO |`;
  }
  const pass = limitMs == null ? 'INFO' : metric.p95Ms <= limitMs ? 'PASS' : 'FAIL';
  const fmt = (v) => `${v.toFixed(2)} ms`.padStart(10);
  return `| ${label.padEnd(28)} | ${String(metric.count).padStart(6)} | ${fmt(metric.p50Ms)} | ${fmt(metric.p95Ms)} | ${fmt(metric.maxMs)} | ${limit} | ${pass.padEnd(4)} |`;
}

async function main() {
  const startedAt = performance.now();
  try {
    await runRttBaseline();

    const stopSignal = { stopped: false };
    const rttPromise = runRttLoaded(stopSignal).catch((error) => {
      stats.errors.push(`[rtt_loaded] ${error.message}`);
    });
    const pvpPromises = Array.from({ length: MATCH_COUNT }, (_, idx) =>
      runPvpMatch(idx + 1).catch((error) => {
        stats.errors.push(`[pvp match=${idx + 1}] ${error.message}`);
      }),
    );
    const aiPromises =
      AI_VUS > 0 && AI_TURNS_PER_VU > 0
        ? Array.from({ length: AI_VUS }, (_, idx) =>
            runAiWorker(idx + 1).catch((error) => {
              stats.errors.push(`[ai worker=${idx + 1}] ${error.message}`);
            }),
          )
        : [];

    await Promise.all([...pvpPromises, ...aiPromises]);
    stopSignal.stopped = true;
    await rttPromise;
  } finally {
    for (const socket of Array.from(openSockets)) {
      closeSocket(socket);
    }
  }

  const metrics = {
    socketRtt: summarize(stats.socketRtt),
    rttBaseline: summarize(stats.rttBaseline),
    rttLoaded: summarize(stats.rttLoaded),
    httpHealthRtt: summarize(stats.httpHealthRtt),
    submitMoveAccepted: summarize(stats.submitMoveAccepted),
    submitMoveAck: summarize(stats.submitMoveAck),
    moveOpponentDelivery: summarize(stats.moveOpponentDelivery),
    reconnectTotal: summarize(stats.reconnectTotal),
    reconnectJoinMatch: summarize(stats.reconnectJoinMatch),
    aiTurnOverall: summarize(stats.aiTurnOverall),
    aiTurnEasy: summarize(stats.aiTurnEasy),
    aiTurnMedium: summarize(stats.aiTurnMedium),
    aiTurnHard: summarize(stats.aiTurnHard),
  };

  const convergenceRate =
    stats.hashChecksTotal > 0 ? stats.hashChecksPassed / stats.hashChecksTotal : 0;

  const checks = [
    {
      name: 'RTT p95 <= 100 ms',
      passed: metrics.socketRtt !== null && metrics.socketRtt.p95Ms <= FIXTURE.thresholds.rttP95Ms,
    },
    {
      name: 'SubmitMove -> Accepted p95 <= 500 ms',
      passed:
        metrics.submitMoveAccepted !== null &&
        metrics.submitMoveAccepted.p95Ms <= FIXTURE.thresholds.submitMoveAcceptedP95Ms,
    },
    {
      name: 'Reconnect p95 <= 2000 ms',
      passed:
        RECONNECT_PLIES.length === 0 ||
        (metrics.reconnectTotal !== null &&
          metrics.reconnectTotal.p95Ms <= FIXTURE.thresholds.reconnectP95Ms),
    },
    {
      name: 'AI Turn p95 <= 2000 ms',
      passed:
        EXPECTED_TOTAL_AI_TURNS === 0 ||
        (metrics.aiTurnOverall !== null &&
          metrics.aiTurnOverall.p95Ms <= FIXTURE.thresholds.aiTurnP95Ms),
    },
    {
      name: `Committed moves >= ${EXPECTED_TOTAL_MOVES}`,
      passed: stats.movesCommitted >= EXPECTED_TOTAL_MOVES,
    },
    {
      name: `Completed matches >= ${MATCH_COUNT}`,
      passed: stats.matchesCompleted >= MATCH_COUNT,
    },
    {
      name: `Completed AI turns >= ${EXPECTED_TOTAL_AI_TURNS}`,
      passed: stats.aiTurnsCompleted >= EXPECTED_TOTAL_AI_TURNS,
    },
    {
      name: 'NFR-06 stateHash convergence == 100%',
      passed: convergenceRate === 1,
    },
    {
      name: 'Errors == 0',
      passed: stats.errors.length === 0,
    },
  ];

  const allPassed = checks.every((c) => c.passed);
  const report = {
    task: 'SCRUM-222',
    parentStory: 'SCRUM-108 (US-47)',
    driver: 'Node.js + socket.io-client 4.8.4 + @xiangqi/rules',
    timestamp: new Date().toISOString(),
    durationMs: Number((performance.now() - startedAt).toFixed(2)),
    targetUrl: BASE_URL,
    environment11_3: {
      device: process.env.DEVICE_INFO || 'Not provided (run via run-load-test.mjs)',
      browserOrClient:
        process.env.BROWSER_INFO || `Node ${process.version} + socket.io-client 4.8.4`,
      serverRuntime:
        process.env.SERVER_RUNTIME || 'Node.js + NestJS + Socket.IO 4.8.4 + PostgreSQL 16',
    },
    workload: {
      concurrentMatches: MATCH_COUNT,
      concurrentClients: MATCH_COUNT * 2,
      movesPerMatch: MOVES_PER_MATCH,
      expectedMoves: EXPECTED_TOTAL_MOVES,
      committedMoves: stats.movesCommitted,
      completedMatches: stats.matchesCompleted,
      movePaceMs: MOVE_PACE_MS,
      reconnectPlies: RECONNECT_PLIES,
      completedReconnects: stats.reconnectsCompleted,
      aiVus: AI_VUS,
      aiTurnsCompleted: stats.aiTurnsCompleted,
      stateHashConvergenceRate: convergenceRate,
      errors: stats.errors.length,
    },
    thresholds: FIXTURE.thresholds,
    checks,
    passed: allPassed,
    metrics,
    errorMessages: stats.errors,
  };

  console.log('');
  console.log('=== SCRUM-222 / US-47 Load Test Summary (socket.io-client) ===');
  console.log(`Target:  ${report.targetUrl}`);
  console.log(`Device:  ${report.environment11_3.device}`);
  console.log(`Client:  ${report.environment11_3.browserOrClient}`);
  console.log(
    `Load:    ${report.workload.completedMatches}/${MATCH_COUNT} matches (${MATCH_COUNT * 2} clients), ${report.workload.committedMoves}/${EXPECTED_TOTAL_MOVES} moves, ${report.workload.completedReconnects} reconnects, ${report.workload.aiTurnsCompleted} AI turns`,
  );
  console.log(
    `NFR-06:  stateHash convergence = ${(convergenceRate * 100).toFixed(2)}% | errors = ${stats.errors.length} | duration = ${(report.durationMs / 1000).toFixed(2)}s`,
  );
  console.log('');
  console.log(
    '| Metric                       |  Count |        p50 |        p95 |        max |     Target | Stat |',
  );
  console.log(
    '| ---------------------------- | -----: | ---------: | ---------: | ---------: | ---------: | ---- |',
  );
  console.log(
    formatRow('RTT (Socket Ping overall)', metrics.socketRtt, FIXTURE.thresholds.rttP95Ms),
  );
  console.log(formatRow('RTT (Baseline)', metrics.rttBaseline, null));
  console.log(formatRow('RTT (Under load)', metrics.rttLoaded, null));
  console.log(
    formatRow(
      'SubmitMove -> Accepted',
      metrics.submitMoveAccepted,
      FIXTURE.thresholds.submitMoveAcceptedP95Ms,
    ),
  );
  console.log(formatRow('SubmitMove -> Ack only', metrics.submitMoveAck, null));
  console.log(
    formatRow(
      'Reconnect (full WS+Join)',
      metrics.reconnectTotal,
      FIXTURE.thresholds.reconnectP95Ms,
    ),
  );
  console.log(formatRow('Reconnect (JoinMatch Ack)', metrics.reconnectJoinMatch, null));
  console.log(
    formatRow('AI Turn (overall)', metrics.aiTurnOverall, FIXTURE.thresholds.aiTurnP95Ms),
  );
  console.log(formatRow('AI Turn (EASY)', metrics.aiTurnEasy, null));
  console.log(formatRow('AI Turn (MEDIUM)', metrics.aiTurnMedium, null));
  console.log(formatRow('AI Turn (HARD)', metrics.aiTurnHard, null));
  console.log('');

  if (stats.errors.length > 0) {
    console.error('Errors recorded:');
    for (const err of stats.errors.slice(0, 20)) console.error(`  - ${err}`);
  }

  if (SUMMARY_JSON) {
    const outPath = resolve(SUMMARY_JSON);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`JSON report written to: ${outPath}`);
  }

  if (!allPassed) {
    console.error('Failed checks:');
    for (const check of checks.filter((c) => !c.passed)) {
      console.error(`  - ${check.name}`);
    }
    process.exit(1);
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
