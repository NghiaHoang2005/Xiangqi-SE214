import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientEvent, ErrorCode, type Ack } from '@xiangqi/shared';
import { GameGateway } from './game.gateway';
import { GuestSessionService } from '../modules/auth/guest-session.service';
import { RoomService } from '../modules/room/room.service';
import { MatchService } from '../modules/match/match.service';
import { ClockScheduler } from '../modules/clock/clock.scheduler';
import { DomainException } from '../common/domain.exception';
import { logOutput } from '../common/structured-logger';

const MARKER = 'SCRUM124_SOCKET_SECRET_MARKER';

describe('production gateway structured logging over Socket.IO', () => {
  let app: INestApplication;
  let socket: Socket;
  let base: string;
  let lines: string[];
  const authenticate = vi.fn();

  beforeEach(async () => {
    lines = [];
    vi.spyOn(logOutput, 'write').mockImplementation((line) => {
      lines.push(line);
    });
    authenticate.mockResolvedValue(undefined);
    const module = await Test.createTestingModule({
      providers: [
        GameGateway,
        {
          provide: GuestSessionService,
          useValue: {
            authenticate,
            require: async () => {
              throw new DomainException(ErrorCode.ACCESS_DENIED, MARKER);
            },
          },
        },
        { provide: RoomService, useValue: {} },
        {
          provide: MatchService,
          useValue: { endEvents: new EventEmitter(), onModuleDestroy: vi.fn() },
        },
        { provide: ClockScheduler, useValue: { start() {}, async onModuleDestroy() {} } },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    socket?.disconnect();
    await app?.close();
    vi.restoreAllMocks();
  });

  async function connect() {
    socket = io(base, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { cookie: `guest=${MARKER}`, 'x-request-id': 'handshake_123456' },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    lines = [];
  }

  it.each([{}, { requestId: 'socket_request123' }, { requestId: `bad\n${MARKER}` }])(
    'logs one failure with the exact Ack request ID: %j',
    async (payload) => {
      await connect();
      const ack = (await socket.timeout(2000).emitWithAck(ClientEvent.CreateRoom, {
        ...payload,
        matchId: MARKER,
        password: MARKER,
        nested: [{ token: MARKER }],
      })) as Ack<unknown>;
      expect(ack.ok).toBe(false);
      if (!ack.ok)
        expect(ack.error).toEqual({
          code: 'ACCESS_DENIED',
          message: MARKER,
          requestId: ack.requestId,
        });
      if (payload.requestId === 'socket_request123') expect(ack.requestId).toBe(payload.requestId);
      expect(ack.requestId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toMatchObject({
        context: 'Socket',
        requestId: ack.requestId,
        reasonCode: 'ACCESS_DENIED',
      });
      expect(JSON.parse(lines[0])).not.toHaveProperty('matchId');
      expect(lines.join('')).not.toContain(MARKER);
    },
  );

  it('preserves the Ack when the output sink fails', async () => {
    await connect();
    vi.mocked(logOutput.write).mockImplementation(() => {
      throw new Error(MARKER);
    });
    const ack = await socket
      .timeout(2000)
      .emitWithAck(ClientEvent.CreateRoom, { requestId: 'socket_request123' });
    expect(ack).toEqual({
      ok: false,
      requestId: 'socket_request123',
      error: { code: 'ACCESS_DENIED', message: MARKER, requestId: 'socket_request123' },
    });
  });

  it('logs handshake infrastructure failures with the resolved handshake ID', async () => {
    authenticate.mockRejectedValue(new Error(`postgresql://user:${MARKER}@host/db`));
    socket = io(base, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { 'x-request-id': 'handshake_123456' },
    });
    const error = await new Promise<Error>((resolve) => {
      socket.once('connect_error', resolve);
    });
    expect(error.message).toBe('Guest session lookup failed');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      requestId: 'handshake_123456',
      reasonCode: 'SESSION_LOOKUP_FAILED',
      diagnostic: 'internal',
    });
    expect(lines.join('')).not.toContain(MARKER);
  });
});
