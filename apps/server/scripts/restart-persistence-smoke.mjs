import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ClientEvent } from '@xiangqi/shared';
import { io } from 'socket.io-client';

const project = process.argv[2];
if (!project || !/^[a-z0-9][a-z0-9_-]*$/.test(project)) {
  throw new Error('Pass the Compose project name of the test stack');
}
const compose = (...args) =>
  execFileSync('docker', ['compose', '--project-name', project, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
  });
const port = compose('port', 'server', '3000')
  .trim()
  .match(/:(\d+)$/)?.[1];
assert.ok(port, 'The test server must publish port 3000');
const url = `http://127.0.0.1:${port}`;
const sockets = [];

async function waitUntilReady() {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/api/ready`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch {
      // The HTTP listener may be unavailable until the restarted server is ready.
    }
    await delay(300);
  }
  throw new Error('Server did not become ready');
}

async function guest() {
  const response = await fetch(`${url}/api/guest-session`, { method: 'POST' });
  assert.equal(response.status, 201);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, 'Expected a guest session cookie');
  return cookie;
}

async function connect(cookie) {
  const socket = io(url, {
    transports: ['websocket'],
    reconnection: false,
    timeout: 5000,
    extraHeaders: { cookie },
  });
  sockets.push(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return socket;
}

async function request(socket, event, input) {
  const ack = await socket.timeout(5000).emitWithAck(event, input);
  assert.equal(ack.ok, true, `${event} failed: ${ack.error?.code ?? 'unknown'}`);
  return ack.data;
}

try {
  await waitUntilReady();
  const redCookie = await guest();
  const red = await connect(redCookie);
  const black = await connect(await guest());
  const room = await request(red, ClientEvent.CreateRoom, {
    preferredSide: 'RED',
    timeControl: { initialMinutes: 15, incrementSeconds: 0 },
  });
  const joined = await request(black, ClientEvent.JoinRoom, { roomId: room.roomId });
  const matchId = joined.matchId;
  assert.ok(matchId, 'Joining the second seat must start a match');
  await request(red, ClientEvent.JoinMatch, { matchId, afterPly: 0 });
  const move = {
    matchId,
    moveId: randomUUID(),
    version: 0,
    from: { file: 0, rank: 3 },
    to: { file: 0, rank: 4 },
  };
  const accepted = await request(red, ClientEvent.SubmitMove, move);
  assert.equal(accepted.ply, 1);
  compose('restart', 'server');
  await waitUntilReady();
  const resumed = await connect(redCookie);
  const snapshot = await request(resumed, ClientEvent.JoinMatch, { matchId, afterPly: 0 });
  assert.equal(snapshot.ply, 1);
  assert.equal(snapshot.version, accepted.version);
  assert.equal(snapshot.fen, accepted.fen);
  assert.equal(snapshot.stateHash, accepted.stateHash);
  assert.equal(snapshot.history.length, 1);
  assert.equal(snapshot.history[0].moveId, move.moveId);
  assert.deepEqual(await request(resumed, ClientEvent.SubmitMove, move), accepted);
  console.log(`ACKed move survived restart in match ${matchId}`);
} finally {
  for (const socket of sockets) socket.close();
}
