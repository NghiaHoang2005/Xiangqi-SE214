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
import { RankedMatch } from './ranked.match';
import { AccountTokens } from '../auth/account-tokens';
import { RankedService } from './ranked.service';

@WebSocketGateway({
  cors: process.env.WEB_ORIGIN
    ? { origin: process.env.WEB_ORIGIN.split(','), credentials: true }
    : false,
})
export class RankedGateway {
  constructor(
    private readonly ranked: RankedService,
    private readonly matches: RankedMatch,
    private readonly tokens: AccountTokens,
  ) {}

  handleConnection(client: Socket) {
    this.matches.track(client);
  }

  private account(client: Socket): string {
    const id = this.tokens.socketAccount(client.handshake.headers);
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
