import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import { dirname, resolve } from 'node:path';

function parseArgs(argv) {
  const args = {
    driver: 'auto',
    baseUrl: process.env.BASE_URL || 'http://127.0.0.1:3000',
    out: process.env.SUMMARY_JSON || '',
    matches: process.env.MATCH_COUNT,
    moves: process.env.MOVES_PER_MATCH,
    pace: process.env.MOVE_PACE_MS,
    reconnectPlies: process.env.RECONNECT_PLIES,
    aiVus: process.env.AI_VUS,
    aiTurns: process.env.AI_TURNS_PER_VU,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--driver') args.driver = next();
    else if (arg === '--base-url') args.baseUrl = next();
    else if (arg === '--out') args.out = next();
    else if (arg === '--matches') args.matches = next();
    else if (arg === '--moves') args.moves = next();
    else if (arg === '--pace') args.pace = next();
    else if (arg === '--reconnect-plies') args.reconnectPlies = next();
    else if (arg === '--ai-vus') args.aiVus = next();
    else if (arg === '--ai-turns') args.aiTurns = next();
    else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/load-test/run-load-test.mjs [options]',
          '',
          'Options:',
          '  --driver <auto|k6|socket>     Load driver (default: auto, prefers k6 if installed)',
          '  --base-url <url>              Target server URL (default: http://127.0.0.1:3000)',
          '  --out <file.json>             Optional JSON report output path',
          '  --matches <n>                 Concurrent PVP matches (default: 20 = 40 clients)',
          '  --moves <n>                   Moves per match (default: 50 -> 1000 moves)',
          '  --pace <ms>                   Delay between moves per match (default: 120)',
          '  --reconnect-plies <csv|none>  Plies triggering reconnect (default: 19,36)',
          '  --ai-vus <0..2>               Concurrent AI probe sessions (default: 1, max: 2)',
          '  --ai-turns <n>                AI turns per AI session (default: 18)',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return args;
}

function detectK6Version() {
  try {
    return execFileSync('k6', ['version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      .trim()
      .split(/\r?\n/)[0];
  } catch {
    return null;
  }
}

function detectDeviceInfo() {
  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model?.trim() || 'Unknown CPU';
  const ramGb = (os.totalmem() / 1024 ** 3).toFixed(1);
  return `${os.type()} ${os.release()} (${os.arch()}), ${cpuModel} (${cpus.length} logical cores), ${ramGb} GiB RAM`;
}

async function waitForReady(baseUrl) {
  const url = `${baseUrl.replace(/\/+$/, '')}/api/ready`;
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) {
    throw new Error(`Server readiness check failed: GET ${url} returned HTTP ${response.status}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const k6Version = detectK6Version();
  const driver = args.driver === 'auto' ? (k6Version ? 'k6' : 'socket') : args.driver;

  if (driver !== 'k6' && driver !== 'socket') {
    throw new Error(`Unsupported --driver "${driver}". Use auto, k6, or socket.`);
  }
  if (driver === 'k6' && !k6Version) {
    throw new Error('k6 is not installed or not on PATH. Install k6 or pass --driver socket.');
  }

  await waitForReady(args.baseUrl);

  const env = {
    ...process.env,
    BASE_URL: args.baseUrl.replace(/\/+$/, ''),
    DEVICE_INFO: process.env.DEVICE_INFO || detectDeviceInfo(),
    BROWSER_INFO:
      process.env.BROWSER_INFO ||
      (driver === 'k6'
        ? `${k6Version} (k6/websockets Engine.IO v4 / Socket.IO v4; headless API load client)`
        : `Node ${process.version} + socket.io-client 4.8.4 (headless API load client)`),
    SERVER_RUNTIME:
      process.env.SERVER_RUNTIME ||
      `Node ${process.version} + NestJS + Socket.IO 4.8.4 + PostgreSQL 16`,
  };

  if (args.out) {
    const absOut = resolve(args.out);
    mkdirSync(dirname(absOut), { recursive: true });
    env.SUMMARY_JSON = absOut;
  }
  if (args.matches !== undefined) env.MATCH_COUNT = String(args.matches);
  if (args.moves !== undefined) env.MOVES_PER_MATCH = String(args.moves);
  if (args.pace !== undefined) env.MOVE_PACE_MS = String(args.pace);
  if (args.reconnectPlies !== undefined) env.RECONNECT_PLIES = String(args.reconnectPlies);
  if (args.aiVus !== undefined) env.AI_VUS = String(args.aiVus);
  if (args.aiTurns !== undefined) env.AI_TURNS_PER_VU = String(args.aiTurns);

  console.log(`Driver: ${driver} | Target: ${env.BASE_URL}`);
  console.log(`Device (11.3): ${env.DEVICE_INFO}`);
  console.log(`Client (11.3): ${env.BROWSER_INFO}`);

  const result =
    driver === 'k6'
      ? spawnSync('k6', ['run', resolve(import.meta.dirname, 'k6/xiangqi-load.js')], {
          stdio: 'inherit',
          env,
        })
      : spawnSync(process.execPath, [resolve(import.meta.dirname, 'socket-load.mjs')], {
          stdio: 'inherit',
          env,
        });

  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

void main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
