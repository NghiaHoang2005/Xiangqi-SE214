import { resolveRequestId, REQUEST_ID_HEADER } from '../common/request-id';
import { errorDiagnostic, logContext, StructuredLogger } from '../common/structured-logger';
import { Optional, type OnModuleDestroy } from '@nestjs/common';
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
  ServerEvent,
  SystemEvent,
  type Ack,
  type CloseRoomRequest,
  type ConnectionStatePayload,
  type CreateRoomRequest,
  type CreateAIMatchRequest,
  type CreateAIMatchResult,
  type GuestSessionView,
  type JoinRoomRequest,
  type JoinMatchRequest,
  type JoinMatchResult,
  type MatchStartedPayload,
  type PingResult,
  type RequestEnvelope,
  type RoomView,
  type ResignRequest,
  type DrawOfferPayload,
  type DrawOfferRequest,
  type DrawResponseRequest,
  type SubmitMoveRequest,
  type MoveAcceptedPayload,
  type GameEndedPayload,
} from '@xiangqi/shared';
import type { Server, Socket } from 'socket.io';
import { AccountTokens } from '../modules/auth/account-tokens';
import { GuestSessionService, readGuestSessionToken } from '../modules/auth/guest-session.service';
import { RoomService } from '../modules/room/room.service';
import type { MatchEnd } from '../modules/match/match.repository';
import { MatchService, type MatchEndPublication } from '../modules/match/match.service';
import { runHandler } from './run-handler';
import { ClockScheduler } from '../modules/clock/clock.scheduler';
import { RoomCodeRateLimiter } from './room-code-rate-limiter';
import { ClientIpResolver } from './client-ip';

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
  private readonly logger = new StructuredLogger(GameGateway.name);
  private expiryTimer?: NodeJS.Timeout;
  private expiryRun?: Promise<void>;
  private readonly roomCodeRateLimiter = new RoomCodeRateLimiter();
  private readonly clientIp = new ClientIpResolver(process.env.TRUSTED_PROXY_CIDRS);
  private readonly presenceOperations = new Map<string, Promise<unknown>>();
  private readonly guestSockets = new Map<string, Set<Socket>>();
  private readonly matchOperations = new Map<string, Promise<unknown>>();
  private aiClosed = false;
  private readonly aiStarts = new Set<NodeJS.Immediate>();
  private readonly publishEnded = ({ ratingUpdate, ...payload }: MatchEndPublication): void => {
    try {
      this.server.to(`match:${payload.matchId}`).emit(ServerEvent.GameEnded, payload);
    } catch {
      this.logger.warn('DELIVERY_FAILED', {
        matchId: payload.matchId,
        reasonCode: 'DELIVERY_FAILED',
      });
    }
    if (ratingUpdate) {
      try {
        this.server.to(`match:${payload.matchId}`).emit(ServerEvent.RatingUpdated, ratingUpdate);
      } catch {
        this.logger.warn('DELIVERY_FAILED', {
          matchId: payload.matchId,
          reasonCode: 'DELIVERY_FAILED',
        });
      }
    }
  };

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly guestSessions: GuestSessionService,
    private readonly rooms: RoomService,
    private readonly matches: MatchService,
    private readonly clockScheduler: ClockScheduler,
    @Optional() private readonly tokens?: AccountTokens,
  ) {}

  afterInit(server: Server): void {
    this.matches.endEvents.on('ended', this.publishEnded);
    this.clockScheduler.start(async () => {
      const expired = await this.matches.expiredMatchIds();
      const results = await Promise.allSettled(
        expired.map((matchId) =>
          this.inMatchOrder(matchId, () => this.matches.checkTimeout(matchId)),
        ),
      );
      results.forEach((result, i) => {
        if (result.status === 'rejected') {
          this.logger.warn('CLOCK_CHECK_FAILED', {
            matchId: expired[i],
            reasonCode: 'CLOCK_CHECK_FAILED',
          });
        }
      });
      const disconnected = await this.matches.expiredDisconnectMatchIds();
      const forfeits = await Promise.allSettled(
        disconnected.map((matchId) =>
          this.inMatchOrder(matchId, () => this.matches.checkDisconnectForfeit(matchId)),
        ),
      );
      forfeits.forEach((result, i) => {
        if (result.status === 'rejected') {
          this.logger.warn('DISCONNECT_CHECK_FAILED', {
            matchId: disconnected[i],
            reasonCode: 'DISCONNECT_CHECK_FAILED',
          });
        }
      });
    });
    server.use((client, next) => {
      const token = readGuestSessionToken(client.handshake.headers.cookie);
      const requestId = resolveRequestId(client.handshake.headers[REQUEST_ID_HEADER]);
      logContext.run({ requestId }, () => {
        void this.guestSessions.authenticate(token).then(
          (session) => {
            if (session) client.data.guestId = session.guestId;
            next();
          },
          (error: unknown) => {
            this.logger.error('SESSION_LOOKUP_FAILED', {
              reasonCode: 'SESSION_LOOKUP_FAILED',
              diagnostic: errorDiagnostic(error),
            });
            next(new Error('Guest session lookup failed'));
          },
        );
      });
    });
    this.expiryTimer = setInterval(() => {
      this.roomCodeRateLimiter.cleanup();
      if (this.expiryRun) return;
      this.expiryRun = this.expireRooms().finally(() => {
        this.expiryRun = undefined;
      });
    }, ROOM_EXPIRY_CHECK_MS).unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.aiClosed = true;
    for (const handle of this.aiStarts) clearImmediate(handle);
    this.aiStarts.clear();
    await this.matches.onModuleDestroy();
    await this.clockScheduler.onModuleDestroy();
    await Promise.allSettled(this.presenceOperations.values());
    await Promise.allSettled(this.matchOperations.values());
    this.matches.endEvents.off('ended', this.publishEnded);
    clearInterval(this.expiryTimer);
    await this.expiryRun;
  }

  handleConnection(client: Socket): void {
    this.logger.log('SOCKET_CONNECTED');
    const guestId = client.data.guestId as string | undefined;
    if (guestId) {
      this.addGuestSocket(guestId, client);
      client.on('disconnecting', () => {
        this.removeGuestSocket(guestId, client);
        const names = new Set(client.rooms);
        setImmediate(() => {
          void this.inPresenceOrder(guestId, async () => {
            for (const roomId of client.data.presenceRooms ?? []) names.add(socketRoomName(roomId));
            for (const name of names) {
              if (!name.startsWith('room:')) continue;
              const roomId = name.slice('room:'.length);
              const matchId = await this.rooms.matchIdForRoom(roomId);
              const update = () => this.markSeatDisconnected(roomId, guestId);
              // Waiting rooms have no match, so they skip the per-match queue entirely.
              await (matchId ? this.inMatchOrder(matchId, update) : update());
            }
          }).catch(() =>
            this.logger.warn('ROOM_DISCONNECT_FAILED', { reasonCode: 'ROOM_DISCONNECT_FAILED' }),
          );
        });
      });
    }
  }

  private async markSeatDisconnected(roomId: string, guestId: string): Promise<void> {
    const room = await this.rooms.disconnect(roomId, guestId, () =>
      this.hasRoomSocket(roomId, guestId),
    );
    if (!room) return;
    const { connectionChange, ...view } = room;
    this.queueRoomEvents(view);
    if (!connectionChange) return;
    const seated = view.seats.map((seat) => seat.guestId);
    this.notifyOpponents(roomId, guestId, seated, connectionChange);
  }

  private notifyOpponents(
    roomId: string,
    guestId: string,
    seatedGuestIds: Array<string | null>,
    payload: ConnectionStatePayload,
  ): void {
    const roomName = socketRoomName(roomId);
    const matchRoom = `match:${payload.matchId}`;
    for (const opponent of seatedGuestIds) {
      if (!opponent || opponent === guestId) continue;
      for (const socket of this.connectedSockets(opponent)) {
        if (socket.rooms.has(roomName) || socket.rooms.has(matchRoom)) {
          socket.emit(ServerEvent.ConnectionState, payload);
        }
      }
    }
  }

  handleDisconnect(): void {
    this.logger.log('SOCKET_DISCONNECTED');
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
        // Count malformed code attempts too. Only an explicit roomId-only request is exempt.
        if (payload?.roomId === undefined || payload?.joinCode !== undefined) {
          this.roomCodeRateLimiter.consume(
            this.clientIp.resolve(
              client.conn.remoteAddress,
              client.handshake.headers['x-forwarded-for'],
            ),
          );
        }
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
        const actor = await this.matchActor(client);
        return this.inMatchOrder(payload?.matchId, async () => {
          const { snapshot, roomId, connectionChange, opponentConnection } =
            await this.matches.resumeMatch(actor, payload);
          await client.join(`match:${snapshot.matchId}`);
          if (roomId) {
            this.trackRoom(client, roomId);
            await client.join(socketRoomName(roomId));
          }
          if (connectionChange && roomId) {
            const players = Object.values(snapshot.players).map((player) => player.guestId);
            this.notifyOpponents(
              roomId,
              typeof actor === 'string' ? actor : actor.guestId!,
              players,
              connectionChange,
            );
          }
          // Live ConnectionState events missed while offline are not replayed, so the
          // rejoining socket gets the opponent's current state; it arrives before the Ack.
          if (opponentConnection) client.emit(ServerEvent.ConnectionState, opponentConnection);
          if (
            snapshot.status === 'IN_PROGRESS' &&
            snapshot.ai &&
            snapshot.turn === snapshot.ai.side &&
            !snapshot.ai.stopped
          )
            this.queueAITurn(snapshot.matchId, snapshot.version);
          return snapshot;
        });
      });
    });
  }

  @SubscribeMessage(ClientEvent.CreateAIMatch)
  createAIMatch(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CreateAIMatchRequest | undefined,
  ): Promise<Ack<CreateAIMatchResult>> {
    return runHandler(payload, async () => {
      const guest = await this.authenticateGuest(client);
      return this.matches.createAIMatch(guest.guestId, payload);
    });
  }

  @SubscribeMessage(ClientEvent.SubmitMove)
  submitMove(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: SubmitMoveRequest | undefined,
  ): Promise<Ack<MoveAcceptedPayload>> {
    return runHandler(payload, async () => {
      const actor = await this.matchActor(client);
      return this.inMatchOrder(payload?.matchId, async () => {
        const result = await this.matches.submitMove(actor, payload);
        if (!result.replayed) {
          try {
            this.server
              .to(`match:${result.payload.matchId}`)
              .emit(ServerEvent.MoveAccepted, result.payload);
          } catch {
            // Persistence succeeded; a delivery failure must not turn the Ack into a rejection.
            this.logger.warn('DELIVERY_FAILED', {
              matchId: result.payload.matchId,
              reasonCode: 'DELIVERY_FAILED',
            });
          }
        }
        if (result.expiredOffer) this.publishDrawOffer(result.expiredOffer);
        if (result.ended) this.publishEnded(result.ended);
        if (result.aiTurn) this.queueAITurn(result.aiTurn.matchId, result.aiTurn.version);
        return result.payload;
      });
    });
  }

  @SubscribeMessage(ClientEvent.Resign)
  resign(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: ResignRequest | undefined,
  ): Promise<Ack<GameEndedPayload>> {
    return runHandler(payload, async () => {
      const actor = await this.matchActor(client);
      return this.inMatchOrder(payload?.matchId, () => this.matches.resign(actor, payload));
    });
  }

  @SubscribeMessage(ClientEvent.DrawOffer)
  offerDraw(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: DrawOfferRequest | undefined,
  ): Promise<Ack<DrawOfferPayload>> {
    return runHandler(payload, async () => {
      const actor = await this.matchActor(client);
      return this.inMatchOrder(payload?.matchId, async () => {
        const offer = await this.matches.offerDraw(actor, payload);
        this.publishDrawOffer(offer);
        return offer;
      });
    });
  }

  @SubscribeMessage(ClientEvent.DrawResponse)
  answerDraw(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: DrawResponseRequest | undefined,
  ): Promise<Ack<DrawOfferPayload>> {
    return runHandler(payload, async () => {
      const actor = await this.matchActor(client);
      return this.inMatchOrder(payload?.matchId, async () => {
        const { offer, ended } = await this.matches.answerDraw(actor, payload);
        this.publishDrawOffer(offer);
        if (ended) this.publishEnded(ended);
        return offer;
      });
    });
  }

  private publishDrawOffer(offer: DrawOfferPayload): void {
    try {
      this.server.to(`match:${offer.matchId}`).emit(ServerEvent.DrawOffer, offer);
    } catch {
      this.logger.warn('DELIVERY_FAILED', {
        matchId: offer.matchId,
        reasonCode: 'DELIVERY_FAILED',
      });
    }
  }

  private queueAITurn(matchId: string, version: number): void {
    if (this.aiClosed) return;
    // Nest sends the human/join Ack before this callback. Never await a recursive queue entry.
    const handle = setImmediate(() => {
      this.aiStarts.delete(handle);
      if (this.aiClosed) return;
      void this.matches.startAITurn(
        matchId,
        version,
        (work) => this.inMatchOrder(matchId, work),
        (event, payload) => {
          this.server.to(`match:${matchId}`).emit(event, payload);
        },
      );
    });
    this.aiStarts.add(handle);
  }

  /** Trusted backend entry point for end triggers. */
  finalizeMatch(matchId: string, end: MatchEnd) {
    return this.inMatchOrder(matchId, () => this.matches.finalizeMatch(matchId, end));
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

  private async matchActor(client: Socket) {
    const accountId = this.tokens?.socketAccount(client.handshake.headers);
    if (!accountId) return (await this.authenticateGuest(client)).guestId;
    const guest = client.data.guestId
      ? await this.guestSessions.authenticate(
          readGuestSessionToken(client.handshake.headers.cookie),
        )
      : null;
    return { accountId, guestId: guest?.guestId ?? null };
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
        .catch(() => this.logger.warn('DELIVERY_FAILED', { reasonCode: 'DELIVERY_FAILED' }));
    });
  }

  private addGuestSocket(guestId: string, socket: Socket): void {
    const sockets = this.guestSockets.get(guestId) ?? new Set<Socket>();
    sockets.add(socket);
    this.guestSockets.set(guestId, sockets);
  }

  private removeGuestSocket(guestId: string, socket: Socket): void {
    const sockets = this.guestSockets.get(guestId);
    sockets?.delete(socket);
    if (sockets?.size === 0) this.guestSockets.delete(guestId);
  }

  private connectedSockets(guestId: string): Socket[] {
    return [...(this.guestSockets.get(guestId) ?? [])].filter((socket) => socket.connected);
  }

  private hasRoomSocket(roomId: string, guestId: string): boolean {
    const name = socketRoomName(roomId);
    return this.connectedSockets(guestId).some(
      (socket) => socket.rooms.has(name) || socket.data.presenceRooms?.has(roomId),
    );
  }

  private async expireRooms(): Promise<void> {
    try {
      const expired = await this.rooms.expireWaitingRooms();
      await Promise.all(expired.map((room) => this.publishRoomUpdate(room)));
    } catch {
      this.logger.warn('ROOM_EXPIRY_FAILED', { reasonCode: 'ROOM_EXPIRY_FAILED' });
    }
  }
}
