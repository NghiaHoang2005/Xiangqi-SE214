import { check } from 'k6';
import http from 'k6/http';
import { Counter, Rate, Trend } from 'k6/metrics';
import {
  SocketIOClient,
  createGuestSession,
  delay,
  nowMs,
  uuidV4,
  verifyStateHash,
} from './lib/socket-io-client.js';

const FIXTURE = JSON.parse(open('../fixtures/pvp-50-plies.json'));

function envInt(name, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw = __ENV[name];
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

const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const MATCH_COUNT = envInt('MATCH_COUNT', 20, 1, 200);
const MOVES_PER_MATCH = envInt('MOVES_PER_MATCH', 50, 1, 500);
const MOVE_PACE_MS = envInt('MOVE_PACE_MS', 120, 0, 5000);
const RECONNECT_PLIES = parseReconnectPlies(__ENV.RECONNECT_PLIES, MOVES_PER_MATCH);
// Server AiWorkerService enforces AI_WORKER_LIMIT = 2 with 0 queued jobs (SCRUM-187).
const AI_VUS = envInt('AI_VUS', 1, 0, 2);
const AI_TURNS_PER_VU = envInt('AI_TURNS_PER_VU', 18, 0, 100);
const RTT_BASELINE_SAMPLES = envInt('RTT_BASELINE_SAMPLES', 30, 1, 200);
const RTT_LOADED_SAMPLES = envInt('RTT_LOADED_SAMPLES', 35, 1, 500);
const RTT_LOADED_INTERVAL_MS = envInt('RTT_LOADED_INTERVAL_MS', 250, 50, 5000);
const ACK_TIMEOUT_MS = envInt('ACK_TIMEOUT_MS', 15_000, 1000, 60_000);
const AI_TIMEOUT_MS = envInt('AI_TIMEOUT_MS', 15_000, 2000, 60_000);
const SUMMARY_JSON = __ENV.SUMMARY_JSON || '';

const EXPECTED_TOTAL_MOVES = MATCH_COUNT * MOVES_PER_MATCH;
const EXPECTED_TOTAL_AI_TURNS = AI_VUS * AI_TURNS_PER_VU;
const DIFFICULTIES = ['EASY', 'MEDIUM', 'HARD'];

// Custom SLA & diagnostic metrics mapped to US-47 / AC-12 / NFR-02 / NFR-03 / NFR-06 / NFR-17
const socketRttMs = new Trend('socket_rtt_ms', true);
const rttBaselineMs = new Trend('rtt_baseline_ms', true);
const rttLoadedMs = new Trend('rtt_loaded_ms', true);
const httpHealthRttMs = new Trend('http_health_rtt_ms', true);

const submitMoveAckMs = new Trend('submit_move_ack_ms', true);
const submitMoveAcceptedMs = new Trend('submit_move_accepted_ms', true);
const moveOpponentDeliveryMs = new Trend('move_opponent_delivery_ms', true);

const reconnectMs = new Trend('reconnect_ms', true);
const reconnectJoinMatchMs = new Trend('reconnect_join_match_ms', true);

const aiTurnMs = new Trend('ai_turn_ms', true);
const aiTurnEasyMs = new Trend('ai_turn_easy_ms', true);
const aiTurnMediumMs = new Trend('ai_turn_medium_ms', true);
const aiTurnHardMs = new Trend('ai_turn_hard_ms', true);

const movesCommitted = new Counter('moves_committed');
const matchesCompleted = new Counter('matches_completed');
const reconnectsCompleted = new Counter('reconnects_completed');
const aiTurnsCompleted = new Counter('ai_turns_completed');
const loadErrors = new Counter('load_errors');
const stateHashOk = new Rate('state_hash_ok');

const scenarios = {
  rtt_baseline: {
    executor: 'per-vu-iterations',
    exec: 'runRttBaseline',
    vus: 1,
    iterations: 1,
    startTime: '0s',
    maxDuration: '1m',
  },
  pvp_matches: {
    executor: 'per-vu-iterations',
    exec: 'runPvpMatch',
    vus: MATCH_COUNT,
    iterations: 1,
    startTime: '2s',
    maxDuration: '10m',
  },
  rtt_loaded: {
    executor: 'per-vu-iterations',
    exec: 'runRttLoaded',
    vus: 1,
    iterations: 1,
    startTime: '2s',
    maxDuration: '10m',
  },
};

if (AI_VUS > 0 && AI_TURNS_PER_VU > 0) {
  scenarios.ai_turns = {
    executor: 'per-vu-iterations',
    exec: 'runAiTurns',
    vus: AI_VUS,
    iterations: 1,
    startTime: '2s',
    maxDuration: '10m',
  };
}

const thresholds = {
  socket_rtt_ms: [`p(95)<=${FIXTURE.thresholds.rttP95Ms}`],
  submit_move_accepted_ms: [`p(95)<=${FIXTURE.thresholds.submitMoveAcceptedP95Ms}`],
  state_hash_ok: ['rate==1'],
  load_errors: ['count==0'],
  moves_committed: [`count>=${EXPECTED_TOTAL_MOVES}`],
  matches_completed: [`count>=${MATCH_COUNT}`],
};

if (RECONNECT_PLIES.length > 0) {
  thresholds.reconnect_ms = [`p(95)<=${FIXTURE.thresholds.reconnectP95Ms}`];
}

if (EXPECTED_TOTAL_AI_TURNS > 0) {
  thresholds.ai_turn_ms = [`p(95)<=${FIXTURE.thresholds.aiTurnP95Ms}`];
  thresholds.ai_turns_completed = [`count>=${EXPECTED_TOTAL_AI_TURNS}`];
}

export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: ['min', 'avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
};

function moveAtPly(ply) {
  if (ply <= FIXTURE.moves.length) {
    return FIXTURE.moves[ply - 1];
  }
  const offset = (ply - FIXTURE.moves.length - 1) % FIXTURE.extensionCycle.length;
  return FIXTURE.extensionCycle[offset];
}

function assertAck(ack, label) {
  if (!ack || ack.ok !== true) {
    const code = ack && ack.error ? ack.error.code : 'UNKNOWN';
    const message = ack && ack.error ? ack.error.message : 'No ACK error body';
    throw new Error(`${label} failed with ${code}: ${message}`);
  }
  return ack.data;
}

function recordHashCheck(fen, stateHash) {
  const ok = verifyStateHash(fen, stateHash);
  stateHashOk.add(ok);
  if (!ok) {
    throw new Error(`NFR-06 stateHash mismatch for FEN "${fen}" (server hash: ${stateHash})`);
  }
}

export async function runRttBaseline() {
  let socket = null;
  try {
    const healthRes = http.get(`${BASE_URL}/api/health`, { tags: { endpoint: 'health' } });
    const readyRes = http.get(`${BASE_URL}/api/ready`, { tags: { endpoint: 'ready' } });
    const probesOk = check(
      { healthRes, readyRes },
      {
        'health returns 200': ({ healthRes: r }) => r.status === 200,
        'ready returns 200': ({ readyRes: r }) => r.status === 200,
      },
    );
    if (!probesOk) {
      throw new Error(
        `Server operational probes failed (health=${healthRes.status}, ready=${readyRes.status})`,
      );
    }
    httpHealthRttMs.add(healthRes.timings.duration);

    const guest = createGuestSession(BASE_URL, 'RTTBase');
    socket = new SocketIOClient(BASE_URL, guest.cookie, { connectTimeoutMs: ACK_TIMEOUT_MS });
    await socket.connect();

    // Warm up one Ping before collecting baseline RTT samples.
    const warmup = await socket.emitWithAck('Ping', { requestId: uuidV4() }, ACK_TIMEOUT_MS);
    assertAck(warmup.ack, 'Baseline warmup Ping');

    for (let i = 0; i < RTT_BASELINE_SAMPLES; i += 1) {
      const { ack, elapsedMs } = await socket.emitWithAck(
        'Ping',
        { requestId: uuidV4() },
        ACK_TIMEOUT_MS,
      );
      assertAck(ack, 'Baseline Ping');
      rttBaselineMs.add(elapsedMs);
      socketRttMs.add(elapsedMs);
    }
  } catch (error) {
    loadErrors.add(1);
    console.error(`[rtt_baseline] ${error.message}`);
    throw error;
  } finally {
    if (socket) socket.disconnect();
  }
}

export async function runRttLoaded() {
  let socket = null;
  try {
    const guest = createGuestSession(BASE_URL, 'RTTLoad');
    socket = new SocketIOClient(BASE_URL, guest.cookie, { connectTimeoutMs: ACK_TIMEOUT_MS });
    await socket.connect();

    for (let i = 0; i < RTT_LOADED_SAMPLES; i += 1) {
      const { ack, elapsedMs } = await socket.emitWithAck(
        'Ping',
        { requestId: uuidV4() },
        ACK_TIMEOUT_MS,
      );
      assertAck(ack, 'Loaded Ping');
      rttLoadedMs.add(elapsedMs);
      socketRttMs.add(elapsedMs);

      if (i % 5 === 0) {
        const healthRes = http.get(`${BASE_URL}/api/health`, { tags: { endpoint: 'health' } });
        if (healthRes.status !== 200) {
          throw new Error(`GET /api/health returned ${healthRes.status} under load`);
        }
        httpHealthRttMs.add(healthRes.timings.duration);
      }
      await delay(RTT_LOADED_INTERVAL_MS);
    }
  } catch (error) {
    loadErrors.add(1);
    console.error(`[rtt_loaded] ${error.message}`);
    throw error;
  } finally {
    if (socket) socket.disconnect();
  }
}

export async function runPvpMatch() {
  const matchNumber = __VU;
  let redSocket = null;
  let blackSocket = null;

  try {
    // Slight deterministic stagger (0..190ms) prevents artificial handshake spike while keeping all 20 matches overlapping.
    await delay(((matchNumber - 1) % 20) * 10);

    const redGuest = createGuestSession(BASE_URL, `Red_${matchNumber}`);
    const blackGuest = createGuestSession(BASE_URL, `Blk_${matchNumber}`);

    redSocket = new SocketIOClient(BASE_URL, redGuest.cookie, { connectTimeoutMs: ACK_TIMEOUT_MS });
    blackSocket = new SocketIOClient(BASE_URL, blackGuest.cookie, {
      connectTimeoutMs: ACK_TIMEOUT_MS,
    });
    await Promise.all([redSocket.connect(), blackSocket.connect()]);

    const createAck = await redSocket.emitWithAck(
      'CreateRoom',
      {
        requestId: uuidV4(),
        timeControl: { initialMinutes: 15, incrementSeconds: 5 },
        preferredSide: 'RED',
      },
      ACK_TIMEOUT_MS,
    );
    const room = assertAck(createAck.ack, `CreateRoom(match=${matchNumber})`);

    const redStartedWaiter = redSocket.waitForEvent(
      'MatchStarted',
      (payload) => payload && payload.roomId === room.roomId,
      ACK_TIMEOUT_MS,
    );

    // Use roomId invite-link flow so 20 rooms from one IP do not trigger RoomCodeRateLimiter (SCRUM-226).
    const joinRoomAck = await blackSocket.emitWithAck(
      'JoinRoom',
      { requestId: uuidV4(), roomId: room.roomId },
      ACK_TIMEOUT_MS,
    );
    const joinedRoom = assertAck(joinRoomAck.ack, `JoinRoom(match=${matchNumber})`);
    const matchId = joinedRoom.matchId;
    if (!matchId) {
      throw new Error(`JoinRoom(match=${matchNumber}) did not start a match`);
    }

    const { payload: startedPayload } = await redStartedWaiter;
    if (startedPayload.matchId !== matchId) {
      throw new Error(`MatchStarted matchId mismatch: ${startedPayload.matchId} !== ${matchId}`);
    }

    const [redJoinAck, blackJoinAck] = await Promise.all([
      redSocket.emitWithAck(
        'JoinMatch',
        { requestId: uuidV4(), matchId, afterPly: 0 },
        ACK_TIMEOUT_MS,
      ),
      blackSocket.emitWithAck(
        'JoinMatch',
        { requestId: uuidV4(), matchId, afterPly: 0 },
        ACK_TIMEOUT_MS,
      ),
    ]);
    const redInit = assertAck(redJoinAck.ack, `JoinMatch RED(match=${matchNumber})`);
    const blackInit = assertAck(blackJoinAck.ack, `JoinMatch BLACK(match=${matchNumber})`);
    recordHashCheck(redInit.fen, redInit.stateHash);
    recordHashCheck(blackInit.fen, blackInit.stateHash);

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
      const moveId = uuidV4();
      const request = {
        requestId: uuidV4(),
        matchId,
        moveId,
        version,
        from: planned.from,
        to: planned.to,
      };

      const startedAt = nowMs();
      const moverEventWaiter = activeSocket.waitForEvent(
        'MoveAccepted',
        (payload) => payload && payload.moveId === moveId,
        ACK_TIMEOUT_MS,
      );
      const opponentOnline =
        !pendingReconnect || pendingReconnect.disconnectedSide !== (isRedTurn ? 'BLACK' : 'RED');
      const opponentEventWaiter = opponentOnline
        ? opponentSocket.waitForEvent(
            'MoveAccepted',
            (payload) => payload && payload.moveId === moveId,
            ACK_TIMEOUT_MS,
          )
        : null;

      const ackResult = await activeSocket.emitWithAck('SubmitMove', request, ACK_TIMEOUT_MS);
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

      submitMoveAckMs.add(ackDuration);
      submitMoveAcceptedMs.add(endToEndDuration);
      if (opponentEvent) {
        moveOpponentDeliveryMs.add(opponentDeliveryDuration);
      }

      if (accepted.ply !== ply || accepted.version !== version + 1) {
        throw new Error(
          `Unexpected ply/version at match=${matchNumber}: got ply=${accepted.ply} v=${accepted.version}, expected ply=${ply} v=${version + 1}`,
        );
      }
      if (
        moverEvent.payload.stateHash !== accepted.stateHash ||
        moverEvent.payload.fen !== accepted.fen ||
        (opponentEvent &&
          (opponentEvent.payload.stateHash !== accepted.stateHash ||
            opponentEvent.payload.fen !== accepted.fen))
      ) {
        stateHashOk.add(false);
        throw new Error(`Client divergence detected at match=${matchNumber}, ply=${ply}`);
      }
      recordHashCheck(accepted.fen, accepted.stateHash);

      version = accepted.version;
      lastFen = accepted.fen;
      lastStateHash = accepted.stateHash;
      movesCommitted.add(1);

      // If a player disconnected on the previous ply, reconnect now and catch up the missed move.
      if (pendingReconnect) {
        const { disconnectedSide, cookie, afterPly } = pendingReconnect;
        const missedMoveId = moveId;
        const watcherSocket = disconnectedSide === 'RED' ? blackSocket : redSocket;

        const connectedEventWaiter = watcherSocket.waitForEvent(
          'ConnectionState',
          (payload) =>
            payload &&
            payload.matchId === matchId &&
            payload.side === disconnectedSide &&
            payload.connectionState === 'CONNECTED',
          ACK_TIMEOUT_MS,
        );

        const reconnectStart = nowMs();
        const freshSocket = new SocketIOClient(BASE_URL, cookie, {
          connectTimeoutMs: ACK_TIMEOUT_MS,
        });
        await freshSocket.connect();
        const resumeResult = await freshSocket.emitWithAck(
          'JoinMatch',
          { requestId: uuidV4(), matchId, afterPly },
          ACK_TIMEOUT_MS,
        );
        const resumed = assertAck(resumeResult.ack, `Reconnect JoinMatch(match=${matchNumber})`);
        const totalReconnectDuration = nowMs() - reconnectStart;

        reconnectMs.add(totalReconnectDuration);
        reconnectJoinMatchMs.add(resumeResult.elapsedMs);

        if (
          resumed.ply !== ply ||
          resumed.version !== version ||
          resumed.fen !== lastFen ||
          resumed.stateHash !== lastStateHash ||
          !Array.isArray(resumed.history) ||
          resumed.history.length !== 1 ||
          resumed.history[0].moveId !== missedMoveId
        ) {
          stateHashOk.add(false);
          throw new Error(
            `Reconnect catch-up mismatch at match=${matchNumber}, ply=${ply}: got ply=${resumed.ply} history=${resumed.history ? resumed.history.length : 'null'}`,
          );
        }
        recordHashCheck(resumed.fen, resumed.stateHash);
        await connectedEventWaiter;

        if (disconnectedSide === 'RED') {
          redSocket = freshSocket;
        } else {
          blackSocket = freshSocket;
        }
        pendingReconnect = null;
        reconnectsCompleted.add(1);
      } else if (reconnectSet.has(ply)) {
        // Disconnect the side that just moved so the opponent advances one ply while they are offline.
        const disconnectedSide = isRedTurn ? 'RED' : 'BLACK';
        const droppingSocket = isRedTurn ? redSocket : blackSocket;
        const watcherSocket = isRedTurn ? blackSocket : redSocket;
        const cookie = isRedTurn ? redGuest.cookie : blackGuest.cookie;

        const reconnectingWaiter = watcherSocket.waitForEvent(
          'ConnectionState',
          (payload) =>
            payload &&
            payload.matchId === matchId &&
            payload.side === disconnectedSide &&
            payload.connectionState === 'RECONNECTING',
          ACK_TIMEOUT_MS,
        );
        droppingSocket.disconnect();
        const { payload: reconnectingEvent } = await reconnectingWaiter;
        const graceMs =
          Date.parse(reconnectingEvent.policyDeadline) -
          Date.parse(reconnectingEvent.disconnectedAt);
        if (graceMs !== 600_000) {
          throw new Error(`Unexpected reconnect grace window: ${graceMs} ms`);
        }

        if (disconnectedSide === 'RED') {
          redSocket = null;
        } else {
          blackSocket = null;
        }
        pendingReconnect = { disconnectedSide, cookie, afterPly: ply };
      }

      if (MOVE_PACE_MS > 0 && ply < MOVES_PER_MATCH) {
        await delay(MOVE_PACE_MS);
      }
    }

    if (MOVES_PER_MATCH === FIXTURE.moves.length) {
      if (
        lastFen !== FIXTURE.expectedFinalFen ||
        lastStateHash !== FIXTURE.expectedFinalStateHash
      ) {
        stateHashOk.add(false);
        throw new Error(
          `Final board mismatch at match=${matchNumber}: got ${lastFen}, expected ${FIXTURE.expectedFinalFen}`,
        );
      }
    }

    // Finish the match cleanly so ClockScheduler does not keep polling completed load-test games.
    const blackEndWaiter = blackSocket.waitForEvent(
      'GameEnded',
      (payload) => payload && payload.matchId === matchId,
      ACK_TIMEOUT_MS,
    );
    const resignAck = await redSocket.emitWithAck(
      'Resign',
      { requestId: uuidV4(), matchId, version },
      ACK_TIMEOUT_MS,
    );
    const ended = assertAck(resignAck.ack, `Resign(match=${matchNumber})`);
    const { payload: blackEnded } = await blackEndWaiter;
    if (ended.endReason !== 'RESIGN' || blackEnded.endReason !== 'RESIGN') {
      throw new Error(`Unexpected match end payload at match=${matchNumber}`);
    }

    matchesCompleted.add(1);
  } catch (error) {
    loadErrors.add(1);
    console.error(`[pvp_matches vu=${matchNumber}] ${error.message}`);
    throw error;
  } finally {
    if (redSocket) redSocket.disconnect();
    if (blackSocket) blackSocket.disconnect();
  }
}

export async function runAiTurns() {
  const vuId = __VU;
  let socket = null;

  try {
    const guest = createGuestSession(BASE_URL, `AILoad_${vuId}`);
    socket = new SocketIOClient(BASE_URL, guest.cookie, { connectTimeoutMs: ACK_TIMEOUT_MS });
    await socket.connect();

    for (let i = 0; i < AI_TURNS_PER_VU; i += 1) {
      const difficulty = DIFFICULTIES[i % DIFFICULTIES.length];
      const opening = FIXTURE.aiOpeningMoves[(i + vuId) % FIXTURE.aiOpeningMoves.length];

      const createAck = await socket.emitWithAck(
        'CreateAIMatch',
        {
          requestId: uuidV4(),
          timeControl: { initialMinutes: 15, incrementSeconds: 0 },
          preferredSide: 'RED',
          difficulty,
        },
        AI_TIMEOUT_MS,
      );
      const created = assertAck(createAck.ack, `CreateAIMatch(${difficulty})`);
      const matchId = created.matchId;

      const joinAck = await socket.emitWithAck(
        'JoinMatch',
        { requestId: uuidV4(), matchId, afterPly: 0 },
        ACK_TIMEOUT_MS,
      );
      assertAck(joinAck.ack, `JoinMatch AI(${difficulty})`);

      let aiErrorPayload = null;
      const offAiError = socket.on('AIError', (payload) => {
        if (payload && payload.matchId === matchId) {
          aiErrorPayload = payload;
        }
      });

      const thinkingWaiter = socket.waitForEvent(
        'AIThinking',
        (payload) => payload && payload.matchId === matchId && payload.attempt === 1,
        AI_TIMEOUT_MS,
      );
      const aiMoveWaiter = socket.waitForEvent(
        'MoveAccepted',
        (payload) => payload && payload.matchId === matchId && payload.actorType === 'AI',
        AI_TIMEOUT_MS,
      );

      // Measure conservatively from human SubmitMove emit until AI MoveAccepted arrives (docs/ai-turn-orchestrator.md).
      const startedAt = nowMs();
      const humanAck = await socket.emitWithAck(
        'SubmitMove',
        {
          requestId: uuidV4(),
          matchId,
          moveId: uuidV4(),
          version: 0,
          from: opening.from,
          to: opening.to,
        },
        ACK_TIMEOUT_MS,
      );
      const humanAccepted = assertAck(humanAck.ack, `Human SubmitMove AI(${difficulty})`);
      recordHashCheck(humanAccepted.fen, humanAccepted.stateHash);

      await thinkingWaiter;
      const aiMoveEvent = await aiMoveWaiter;
      const durationMs = aiMoveEvent.receivedAt - startedAt;
      offAiError();

      if (aiErrorPayload) {
        throw new Error(
          `Received AIError during ${difficulty} turn: ${JSON.stringify(aiErrorPayload)}`,
        );
      }
      recordHashCheck(aiMoveEvent.payload.fen, aiMoveEvent.payload.stateHash);

      aiTurnMs.add(durationMs);
      if (difficulty === 'EASY') aiTurnEasyMs.add(durationMs);
      else if (difficulty === 'MEDIUM') aiTurnMediumMs.add(durationMs);
      else aiTurnHardMs.add(durationMs);
      aiTurnsCompleted.add(1);

      // Cleanly finish the PVE match so no stale IN_PROGRESS games remain.
      const resignAck = await socket.emitWithAck(
        'Resign',
        { requestId: uuidV4(), matchId, version: aiMoveEvent.payload.version },
        ACK_TIMEOUT_MS,
      );
      assertAck(resignAck.ack, `Resign AI(${difficulty})`);
    }
  } catch (error) {
    loadErrors.add(1);
    console.error(`[ai_turns vu=${vuId}] ${error.message}`);
    throw error;
  } finally {
    if (socket) socket.disconnect();
  }
}

function metricStats(data, name) {
  const metric = data.metrics && data.metrics[name];
  if (!metric || !metric.values) return null;
  const v = metric.values;
  const round = (x) => (typeof x === 'number' && Number.isFinite(x) ? Number(x.toFixed(2)) : null);
  return {
    count: v.count ?? null,
    minMs: round(v.min),
    avgMs: round(v.avg),
    p50Ms: round(v.med),
    p95Ms: round(v['p(95)']),
    p99Ms: round(v['p(99)']),
    maxMs: round(v.max),
  };
}

function counterValue(data, name) {
  const metric = data.metrics && data.metrics[name];
  return metric && metric.values ? (metric.values.count ?? 0) : 0;
}

function rateValue(data, name) {
  const metric = data.metrics && data.metrics[name];
  return metric && metric.values ? (metric.values.rate ?? 0) : 0;
}

function formatRow(label, stats, limitMs) {
  const limit = limitMs == null ? '—'.padStart(10) : `<= ${limitMs} ms`.padStart(10);
  if (!stats || !stats.count) {
    return `| ${label.padEnd(28)} |      0 |        n/a |        n/a |        n/a | ${limit} | INFO |`;
  }
  const pass = limitMs == null ? 'INFO' : stats.p95Ms <= limitMs ? 'PASS' : 'FAIL';
  const fmt = (v) => (v == null ? 'n/a' : `${v.toFixed(2)} ms`).padStart(10);
  return `| ${label.padEnd(28)} | ${String(stats.count).padStart(6)} | ${fmt(stats.p50Ms)} | ${fmt(stats.p95Ms)} | ${fmt(stats.maxMs)} | ${limit} | ${pass.padEnd(4)} |`;
}

export function handleSummary(data) {
  const report = {
    task: 'SCRUM-222',
    parentStory: 'SCRUM-108 (US-47)',
    driver: 'k6 (HTTP + Engine.IO v4 / Socket.IO v4 WebSocket)',
    timestamp: new Date().toISOString(),
    targetUrl: BASE_URL,
    environment11_3: {
      device: __ENV.DEVICE_INFO || 'Not provided (pass DEVICE_INFO or run via run-load-test.mjs)',
      browserOrClient: __ENV.BROWSER_INFO || 'k6 (k6/websockets Engine.IO v4 / Socket.IO v4)',
      serverRuntime: __ENV.SERVER_RUNTIME || 'Node.js + NestJS + Socket.IO 4.8.4 + PostgreSQL 16',
    },
    workload: {
      concurrentMatches: MATCH_COUNT,
      concurrentClients: MATCH_COUNT * 2,
      movesPerMatch: MOVES_PER_MATCH,
      expectedMoves: EXPECTED_TOTAL_MOVES,
      committedMoves: counterValue(data, 'moves_committed'),
      completedMatches: counterValue(data, 'matches_completed'),
      movePaceMs: MOVE_PACE_MS,
      reconnectPlies: RECONNECT_PLIES,
      completedReconnects: counterValue(data, 'reconnects_completed'),
      aiVus: AI_VUS,
      aiTurnsCompleted: counterValue(data, 'ai_turns_completed'),
      stateHashConvergenceRate: rateValue(data, 'state_hash_ok'),
      errors: counterValue(data, 'load_errors'),
    },
    thresholds: FIXTURE.thresholds,
    metrics: {
      socketRtt: metricStats(data, 'socket_rtt_ms'),
      rttBaseline: metricStats(data, 'rtt_baseline_ms'),
      rttLoaded: metricStats(data, 'rtt_loaded_ms'),
      httpHealthRtt: metricStats(data, 'http_health_rtt_ms'),
      submitMoveAccepted: metricStats(data, 'submit_move_accepted_ms'),
      submitMoveAck: metricStats(data, 'submit_move_ack_ms'),
      moveOpponentDelivery: metricStats(data, 'move_opponent_delivery_ms'),
      reconnectTotal: metricStats(data, 'reconnect_ms'),
      reconnectJoinMatch: metricStats(data, 'reconnect_join_match_ms'),
      aiTurnOverall: metricStats(data, 'ai_turn_ms'),
      aiTurnEasy: metricStats(data, 'ai_turn_easy_ms'),
      aiTurnMedium: metricStats(data, 'ai_turn_medium_ms'),
      aiTurnHard: metricStats(data, 'ai_turn_hard_ms'),
    },
  };

  const lines = [
    '',
    '=== SCRUM-222 / US-47 Load Test Summary (k6 + Socket.IO) ===',
    `Target:  ${report.targetUrl}`,
    `Device:  ${report.environment11_3.device}`,
    `Client:  ${report.environment11_3.browserOrClient}`,
    `Load:    ${report.workload.completedMatches}/${MATCH_COUNT} matches (${MATCH_COUNT * 2} clients), ${report.workload.committedMoves}/${EXPECTED_TOTAL_MOVES} moves, ${report.workload.completedReconnects} reconnects, ${report.workload.aiTurnsCompleted} AI turns`,
    `NFR-06:  stateHash convergence = ${(report.workload.stateHashConvergenceRate * 100).toFixed(2)}% | errors = ${report.workload.errors}`,
    '',
    '| Metric                       |  Count |        p50 |        p95 |        max |     Target | Stat |',
    '| ---------------------------- | -----: | ---------: | ---------: | ---------: | ---------: | ---- |',
    formatRow('RTT (Socket Ping overall)', report.metrics.socketRtt, FIXTURE.thresholds.rttP95Ms),
    formatRow('RTT (Baseline)', report.metrics.rttBaseline, null),
    formatRow('RTT (Under load)', report.metrics.rttLoaded, null),
    formatRow(
      'SubmitMove -> Accepted',
      report.metrics.submitMoveAccepted,
      FIXTURE.thresholds.submitMoveAcceptedP95Ms,
    ),
    formatRow('SubmitMove -> Ack only', report.metrics.submitMoveAck, null),
    formatRow(
      'Reconnect (full WS+Join)',
      report.metrics.reconnectTotal,
      FIXTURE.thresholds.reconnectP95Ms,
    ),
    formatRow('Reconnect (JoinMatch Ack)', report.metrics.reconnectJoinMatch, null),
    formatRow('AI Turn (overall)', report.metrics.aiTurnOverall, FIXTURE.thresholds.aiTurnP95Ms),
    formatRow('AI Turn (EASY)', report.metrics.aiTurnEasy, null),
    formatRow('AI Turn (MEDIUM)', report.metrics.aiTurnMedium, null),
    formatRow('AI Turn (HARD)', report.metrics.aiTurnHard, null),
    '',
  ];

  const outputs = { stdout: `${lines.join('\n')}\n` };
  if (SUMMARY_JSON) {
    outputs[SUMMARY_JSON] = `${JSON.stringify(report, null, 2)}\n`;
  }
  return outputs;
}
