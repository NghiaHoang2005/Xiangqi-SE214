import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { Agent } from 'node:http';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { ClientEvent, type Ack, type RoomView } from '@xiangqi/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { GameGateway } from './game.gateway';
import { GuestSessionService } from '../modules/auth/guest-session.service';
import { RoomService } from '../modules/room/room.service';
import { MatchService } from '../modules/match/match.service';
import { ClockScheduler } from '../modules/clock/clock.scheduler';

// Load the actual web app's Vite and proxy configuration; no database or socket mocks.
const webRequire = createRequire(resolve(__dirname, '../../../web/package.json'));
const { createServer } = webRequire('vite');
const sockets: Socket[] = [];
const agents: Agent[] = [];
let app: INestApplication | undefined;
let proxy: { close(): Promise<void> } | undefined;

afterEach(async () => {
  sockets.forEach((socket) => socket.close());
  sockets.length = 0;
  await app?.close();
  agents.forEach((agent) => agent.destroy());
  agents.length = 0;
  await proxy?.close();
  proxy = undefined;
  app = undefined;
  vi.unstubAllEnvs();
});

async function start(trusted = '127.0.0.1/32,::1/128') {
  vi.stubEnv('TRUSTED_PROXY_CIDRS', trusted);
  const join = vi.fn().mockResolvedValue({ room: { roomId: 'room' }, changed: false });
  const session = (token: string | undefined) => Promise.resolve({ guestId: token ?? 'guest' });
  const module = await Test.createTestingModule({
    providers: [
      GameGateway,
      {
        provide: GuestSessionService,
        useValue: {
          authenticate: vi.fn(session),
          require: vi.fn(session),
        },
      },
      {
        provide: RoomService,
        useValue: {
          join,
          expireWaitingRooms: vi.fn().mockResolvedValue([]),
          disconnect: vi.fn().mockResolvedValue(null),
          matchIdForRoom: vi.fn().mockResolvedValue(null),
        },
      },
      {
        provide: MatchService,
        useValue: { endEvents: new EventEmitter(), onModuleDestroy: vi.fn() },
      },
      { provide: ClockScheduler, useValue: { start: vi.fn(), onModuleDestroy: vi.fn() } },
    ],
  }).compile();
  app = module.createNestApplication();
  app.useLogger(false);
  await app.listen(0, '127.0.0.1');
  const backend = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  const vite = await createServer({
    configFile: resolve(__dirname, '../../../web/vite.config.ts'),
    root: resolve(__dirname, '../../../web'),
    logLevel: 'silent',
    server: {
      host: '127.0.0.1',
      port: 0,
      open: false,
      proxy: { '/socket.io': { target: backend } },
    },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  proxy = vite;
  await vite.listen();
  const url = `http://127.0.0.1:${(vite.httpServer.address() as AddressInfo).port}`;
  return { url, backend, join };
}

async function connect(url: string, sourceIp: string, spoof: string, transport = 'websocket') {
  const agent = new Agent({ localAddress: sourceIp });
  agents.push(agent);
  const socket = io(url, {
    transports: [transport],
    upgrade: false,
    reconnection: false,
    forceNew: true,
    localAddress: sourceIp,
    agent,
    extraHeaders: {
      'x-forwarded-for': spoof,
      cookie: 'xq_rt=' + String(sockets.length + 1).padStart(43, 'a'),
    },
  });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return socket;
}

function attempt(socket: Socket): Promise<Ack<RoomView>> {
  return socket
    .timeout(3000)
    .emitWithAck(ClientEvent.JoinRoom, { joinCode: 'ABCDEFGH', ip: '203.0.113.99' });
}

it.each(['websocket', 'polling'])(
  'isolates client quotas through real Vite %s and overwrites spoofed forwarding headers',
  async (transport) => {
    const { url, join } = await start();
    const first = await connect(url, '127.0.0.2', '198.51.100.1', transport);
    const sameClient = await connect(url, '127.0.0.2', '198.51.100.2', transport);
    const otherClient = await connect(url, '127.0.0.3', '198.51.100.1', transport);
    for (let i = 0; i < 10; i++)
      expect(await attempt(i % 2 ? sameClient : first)).toMatchObject({ ok: true });
    expect(await attempt(sameClient)).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
    expect(await attempt(otherClient)).toMatchObject({ ok: true });
    expect(join).toHaveBeenCalledTimes(11);
  },
  20_000,
);

it('ignores forged forwarding headers on real direct sockets from untrusted peers', async () => {
  const { backend, join } = await start('');
  const first = await connect(backend, '127.0.0.2', '198.51.100.1');
  const second = await connect(backend, '127.0.0.2', '198.51.100.2');
  for (let i = 0; i < 10; i++) expect(await attempt(first)).toMatchObject({ ok: true });
  expect(await attempt(second)).toMatchObject({ error: { code: 'RATE_LIMITED' } });
  expect(join).toHaveBeenCalledTimes(10);
}, 20_000);

it('stops at the untrusted client behind multiple allowed hops on real Socket.IO connections', async () => {
  const { backend, join } = await start('127.0.0.1/32,10.1.0.0/24');
  // The loopback sender represents a trusted proxy; client-controlled prefixes must not select keys.
  const first = await connect(backend, '127.0.0.1', '198.51.100.1, ::ffff:192.0.2.1, 10.1.0.5');
  const sameClient = await connect(backend, '127.0.0.1', '198.51.100.2, 192.0.2.1, 10.1.0.6');
  const otherClient = await connect(backend, '127.0.0.1', '192.0.2.2, 10.1.0.5');
  for (let i = 0; i < 10; i++) expect(await attempt(first)).toMatchObject({ ok: true });
  expect(await attempt(sameClient)).toMatchObject({ error: { code: 'RATE_LIMITED' } });
  expect(await attempt(otherClient)).toMatchObject({ ok: true });
  expect(join).toHaveBeenCalledTimes(11);
}, 20_000);
