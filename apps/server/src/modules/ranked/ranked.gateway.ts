import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import {
  ClientEvent,
  ErrorCode,
  type CancelRankedQueueRequest,
  type JoinRankedQueueRequest,
} from '@xiangqi/shared';
import type { Socket } from 'socket.io';
import { DomainException } from '../../common/domain.exception';
import { runHandler } from '../../gateway/run-handler';
import { ACCESS_COOKIE, AccountTokens, accountCookie } from '../auth/account-tokens';
import { RankedService } from './ranked.service';

@WebSocketGateway({
  cors: process.env.WEB_ORIGIN
    ? { origin: process.env.WEB_ORIGIN.split(','), credentials: true }
    : false,
})
export class RankedGateway {
  constructor(
    private readonly ranked: RankedService,
    private readonly tokens: AccountTokens,
  ) {}

  private account(client: Socket): string {
    // Cookie identity is never taken from handshake.auth or event payloads.
    const origin = process.env.ACCOUNT_ORIGIN;
    if (!origin || client.handshake.headers.origin !== origin)
      throw new DomainException(ErrorCode.ACCESS_DENIED, undefined, 401);
    const id = this.tokens.verify(accountCookie(client.handshake.headers.cookie, ACCESS_COOKIE));
    if (!id) throw new DomainException(ErrorCode.ACCESS_DENIED, undefined, 401);
    return id;
  }

  @SubscribeMessage(ClientEvent.JoinRankedQueue)
  join(@ConnectedSocket() client: Socket, @MessageBody() payload: JoinRankedQueueRequest) {
    return runHandler(payload, () => this.ranked.join(this.account(client)));
  }

  @SubscribeMessage(ClientEvent.CancelRankedQueue)
  cancel(@ConnectedSocket() client: Socket, @MessageBody() payload: CancelRankedQueueRequest) {
    return runHandler(payload, () => {
      const id = this.account(client);
      if (payload?.ticketId !== undefined && typeof payload.ticketId !== 'string')
        throw new DomainException(ErrorCode.VALIDATION_FAILED);
      return this.ranked.cancel(id, payload?.ticketId);
    });
  }
}
