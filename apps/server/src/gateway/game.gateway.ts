import { Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import {
  ClientEvent,
  ErrorCode,
  ServerEvent,
  SystemEvent,
  type Ack,
  type CloseRoomRequest,
  type CreateRoomRequest,
  type GuestSessionView,
  type JoinRoomRequest,
  type JoinMatchRequest,
  type JoinMatchResult,
  type MatchStartedPayload,
  type PingResult,
  type RequestEnvelope,
  type RoomView,
  type SubmitMoveRequest,
  type MoveAcceptedPayload,
  type GameEndedPayload,
} from '@xiangqi/shared';
import type { Server, Socket } from 'socket.io';
import { GuestSessionService, readGuestSessionToken } from '../modules/auth/guest-session.service';
import { RoomService } from '../modules/room/room.service';
import { MatchService } from '../modules/match/match.service';
import { runHandler } from './run-handler';
import { ClockScheduler } from '../modules/clock/clock.scheduler';
import { DomainException } from '../common/domain.exception';

function socketRoomName(roomId: string): string {
  return `room:${roomId}`;
}

const ROOM_EXPIRY_CHECK_MS = 30_000;

/**
 * Single Socket.IO entry point (SRS 9.3). Feature modules add their events here
 * (CreateRoom, SubmitMove, ...) and delegate to their services.
 * In dev the web app reaches it through the Vite proxy, in Docker through nginx,
 * so it is same-origin and CORS stays closed unless WEB_ORIGIN is set.
 */
@WebSocketGateway({
  cors: process.env.WEB_ORIGIN
    ? { origin: process.env.WEB_ORIGIN.split(','), credentials: true }
    : false,
})
export class GameGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy
{
  private readonly logger = new Logger(GameGateway.name);
  private expiryTimer?: NodeJS.Timeout;
  private expiryRun?: Promise<void>;
  private readonly presenceOperations = new Map<string, Promise<unknown>>();
  private readonly matchOperations = new Map<string, Promise<unknown>>();
  private readonly publishTimeout = (payload: GameEndedPayload): void => {
    try {
      this.server.to(`match:${payload.matchId}`).emit(ServerEvent.GameEnded, payload);
    } catch {
      this.logger.warn(
        `GameEnded delivery failed matchId=${payload.matchId} version=${payload.version}`,
      );
    }
  };

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly guestSessions: GuestSessionService,
    private readonly rooms: RoomService,
    private readonly matches: MatchService,
    private readonly clockScheduler: ClockScheduler,
  ) {}

  afterInit(server: Server): void {
    this.matches.timeoutEvents.on('timeout', this.publishTimeout);
    this.clockScheduler.start(async () => {
      const expired = await this.matches.expiredMatchIds();
      const results = await Promise.allSettled(
        expired.map((matchId) =>
          this.inMatchOrder(matchId, () => this.matches.checkTimeout(matchId)),
        ),
      );
      results.forEach((result, i) => {
        if (result.status === 'rejected') {
          this.logger.warn(`Clock timeout check failed matchId=${expired[i]}`);
        }
      });
    });
    server.use((client, next) => {
      const token = readGuestSessionToken(client.handshake.headers.cookie);
      void this.guestSessions.authenticate(token).then(
        (session) => {
          if (session) client.data.guestId = session.guestId;
          next();
        },
        () => next(new Error('Guest session lookup failed')),
      );
    });
    this.expiryTimer = setInterval(() => {
      if (this.expiryRun) return;
      this.expiryRun = this.expireRooms().finally(() => {
        this.expiryRun = undefined;
      });
    }, ROOM_EXPIRY_CHECK_MS).unref();
  }

  async onModuleDestroy(): Promise<void> {
    await this.clockScheduler.onModuleDestroy();
    await Promise.allSettled(this.presenceOperations.values());
    await Promise.allSettled(this.matchOperations.values());
    this.matches.timeoutEvents.off('timeout', this.publishTimeout);
    clearInterval(this.expiryTimer);
    await this.expiryRun;
  }

  handleConnection(client: Socket): void {
    this.logger.log(`socket connected id=${client.id}`);
    const guestId = client.data.guestId as string | undefined;
    if (guestId) {
      client.on('disconnecting', () => {
        const names = new Set(client.rooms);
        setImmediate(() => {
          void this.inPresenceOrder(guestId, async () => {
            for (const roomId of client.data.presenceRooms ?? []) names.add(socketRoomName(roomId));
            for (const name of names) {
              if (!name.startsWith('room:')) continue;
              const roomId = name.slice('room:'.length);
              const matchId = await this.rooms.matchIdForRoom(roomId);
              await this.inMatchOrder(matchId, async () => {
                const room = await this.rooms.disconnect(roomId, guestId, () =>
                  this.hasRoomSocket(name, guestId),
                );
                if (!room) return;
                const { connectionChange, ...view } = room;
                this.queueRoomEvents(view);
                if (connectionChange) {
                  for (const socket of this.server.sockets.sockets.values()) {
                    if (
                      socket.connected &&
                      socket.data.guestId !== guestId &&
                      view.seats.some((seat) => seat.guestId === socket.data.guestId) &&
                      (socket.rooms.has(name) ||
                        socket.rooms.has(`match:${connectionChange.matchId}`))
                    ) {
                      socket.emit(ServerEvent.ConnectionState, connectionChange);
                    }
                  }
                }
              });
            }
          }).catch(() => this.logger.warn('Seat disconnect update failed'));
        });
      });
    }
  }

  handleDisconnect(client: Socket): void {
    this.logger.log(`socket disconnected id=${client.id}`);
  }

  @SubscribeMessage(SystemEvent.Ping)
  ping(@MessageBody() payload: RequestEnvelope | undefined): Promise<Ack<PingResult>> {
    return runHandler(payload, () => ({ serverTime: Date.now() }));
  }

  @SubscribeMessage(ClientEvent.CreateRoom)
  createRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CreateRoomRequest | undefined,
  ): Promise<Ack<RoomView>> {
    return runHandler(payload, async () => {
      return this.inPresenceOrder(client.data.guestId ?? client.id, async () => {
        const guest = await this.authenticateGuest(client);
        const room = await this.rooms.create(guest.guestId, payload);
        await client.join(socketRoomName(room.roomId));
        this.trackRoom(client, room.roomId);
        return room;
      });
    });
  }

  @SubscribeMessage(ClientEvent.CloseRoom)
  closeRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CloseRoomRequest | undefined,
  ): Promise<Ack<RoomView>> {
    return runHandler(payload, async () => {
      const guest = await this.authenticateGuest(client);
      const room = await this.rooms.close(guest.guestId, payload?.roomId);
      this.queueRoomEvents(room);
      return room;
    });
  }

  @SubscribeMessage(ClientEvent.JoinRoom)
  joinRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: JoinRoomRequest | undefined,
  ): Promise<Ack<RoomView>> {
    return runHandler(payload, async () => {
      return this.inPresenceOrder(client.data.guestId ?? client.id, async () => {
        const guest = await this.authenticateGuest(client);
        const { room, changed, started } = await this.rooms.join(guest.guestId, payload);
        await client.join(socketRoomName(room.roomId));
        this.trackRoom(client, room.roomId);
        if (changed) this.queueRoomEvents(room, started);
        return room;
      });
    });
  }

  @SubscribeMessage(ClientEvent.JoinMatch)
  joinMatch(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: JoinMatchRequest | undefined,
  ): Promise<Ack<JoinMatchResult>> {
    return runHandler(payload, async () => {
      return this.inPresenceOrder(client.data.guestId ?? client.id, async () => {
        let guest: GuestSessionView;
        try {
          guest = await this.authenticateGuest(client);
        } catch (error) {
          if (error instanceof DomainException && error.code === ErrorCode.ACCESS_DENIED)
            throw new DomainException(ErrorCode.RECONNECT_DENIED);
          throw error;
        }
        return this.inMatchOrder(payload?.matchId, async () => {
          const { snapshot, roomId, connectionChange } = await this.matches.resumeMatch(
            guest.guestId,
            payload,
          );
          await client.join(`match:${snapshot.matchId}`);
          if (roomId) {
            this.trackRoom(client, roomId);
            await client.join(socketRoomName(roomId));
          }
          if (connectionChange) {
            try {
              this.server
                .to([`match:${snapshot.matchId}`, socketRoomName(roomId!)])
                .emit(ServerEvent.ConnectionState, connectionChange);
            } catch {
              this.logger.warn(`ConnectionState delivery failed matchId=${snapshot.matchId}`);
            }
          }
          return snapshot;
        });
      });
    });
  }

  @SubscribeMessage(ClientEvent.SubmitMove)
  submitMove(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: SubmitMoveRequest | undefined,
  ): Promise<Ack<MoveAcceptedPayload>> {
    return runHandler(payload, async () => {
      const guest = await this.authenticateGuest(client);
      return this.inMatchOrder(payload?.matchId, async () => {
        const result = await this.matches.submitMove(guest.guestId, payload);
        if (!result.replayed) {
          try {
            this.server
              .to(`match:${result.payload.matchId}`)
              .emit(ServerEvent.MoveAccepted, result.payload);
          } catch {
            // Persistence succeeded; a delivery failure must not turn the Ack into a rejection.
            this.logger.warn(
              `MoveAccepted delivery failed matchId=${result.payload.matchId} version=${result.payload.version}`,
            );
          }
        }
        if (result.ended) {
          // A game-ending move is followed by GameEnded, exactly once per match (UC-13).
          try {
            this.server
              .to(`match:${result.ended.matchId}`)
              .emit(ServerEvent.GameEnded, result.ended);
          } catch {
            this.logger.warn(
              `GameEnded delivery failed matchId=${result.ended.matchId} version=${result.ended.version}`,
            );
          }
        }
        return result.payload;
      });
    });
  }

  private trackRoom(client: Socket, roomId: string): void {
    const rooms: Set<string> = (client.data.presenceRooms ??= new Set<string>());
    rooms.add(roomId);
  }

  private async inPresenceOrder<T>(guestId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.presenceOperations.get(guestId) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(work);
    this.presenceOperations.set(guestId, operation);
    try {
      return await operation;
    } finally {
      if (this.presenceOperations.get(guestId) === operation)
        this.presenceOperations.delete(guestId);
    }
  }

  private async inMatchOrder<T>(matchId: unknown, work: () => Promise<T>): Promise<T> {
    // Keep commit and publication together; row locks alone do not order post-commit emits.
    // The application runs one gateway process. Multiple replicas need a shared publisher.
    const key = typeof matchId === 'string' ? matchId.toLowerCase() : '';
    const previous = this.matchOperations.get(key) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(work);
    this.matchOperations.set(key, operation);
    try {
      return await operation;
    } finally {
      if (this.matchOperations.get(key) === operation) this.matchOperations.delete(key);
    }
  }

  private authenticateGuest(client: Socket): Promise<GuestSessionView> {
    const token = client.data.guestId
      ? readGuestSessionToken(client.handshake.headers.cookie)
      : undefined;
    return this.guestSessions.require(token);
  }

  private async publishRoomUpdate(room: RoomView): Promise<void> {
    const sockets = await this.server.in(socketRoomName(room.roomId)).fetchSockets();
    for (const socket of sockets) {
      const yourSide =
        room.seats.find((seat) => seat.guestId === socket.data.guestId)?.side ?? null;
      socket.emit(ServerEvent.RoomUpdated, { ...room, yourSide });
    }
  }

  private queueRoomEvents(room: RoomView, started?: MatchStartedPayload): void {
    // Nest sends the returned acknowledgement before the next turn of the event loop.
    setImmediate(() => {
      void this.publishRoomUpdate(room)
        .then(() => {
          if (started)
            this.server.to(socketRoomName(room.roomId)).emit(ServerEvent.MatchStarted, started);
        })
        .catch(() => this.logger.warn(`Room event delivery failed roomId=${room.roomId}`));
    });
  }

  private hasRoomSocket(name: string, guestId: string): boolean {
    const namespace = this.server.sockets;
    for (const socketId of namespace.adapter.rooms.get(name) ?? []) {
      const socket = namespace.sockets.get(socketId);
      if (socket?.connected && socket.data.guestId === guestId) return true;
    }
    for (const socket of namespace.sockets.values()) {
      if (
        socket.connected &&
        socket.data.guestId === guestId &&
        socket.data.presenceRooms?.has(name.slice('room:'.length))
      )
        return true;
    }
    return false;
  }

  private async expireRooms(): Promise<void> {
    try {
      const expired = await this.rooms.expireWaitingRooms();
      await Promise.all(expired.map((room) => this.publishRoomUpdate(room)));
    } catch {
      this.logger.warn('Waiting room expiry check failed');
    }
  }
}
