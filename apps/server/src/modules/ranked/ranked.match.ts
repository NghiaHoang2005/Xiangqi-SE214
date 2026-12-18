import { Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import type { Prisma, RankedQueueTicket } from '@prisma/client';
import { RANKED_TIME_CONTROL, ServerEvent, type MatchFoundPayload } from '@xiangqi/shared';
import type { Socket } from 'socket.io';
import { PrismaService } from '../../database/prisma.service';
import { AccountTokens } from '../auth/account-tokens';
import { ClockService } from '../clock/clock.service';
import { initialPvp } from '../match/initial-pvp';
import type { RankedMatchConsumer } from './ranked.service';

@Injectable()
export class RankedMatch implements RankedMatchConsumer {
  private readonly sockets = new Map<string, Set<Socket>>();
  constructor(
    private readonly clock: ClockService,
    private readonly db: PrismaService,
    private readonly tokens: AccountTokens,
  ) {}

  track(socket: Socket) {
    const id = this.tokens.socketAccount(socket.handshake.headers);
    if (!id) return;
    const tabs = this.sockets.get(id) ?? new Set<Socket>();
    this.sockets.set(id, tabs);
    tabs.add(socket);
    socket.once('disconnect', () => {
      tabs.delete(socket);
      if (!tabs.size) this.sockets.delete(id);
    });
  }

  firstIsRed() {
    return randomInt(2) === 0;
  }

  async createMatch(
    tx: Prisma.TransactionClient,
    [a, b]: readonly [RankedQueueTicket, RankedQueueTicket],
  ) {
    if (a.accountId === b.accountId) throw new Error('Ranked players must differ');
    const [red, black] = this.firstIsRed() ? [a, b] : [b, a];
    const now = this.clock.now();
    const { matchId } = await tx.match.create({
      data: {
        mode: 'PVP_RANKED',
        status: 'IN_PROGRESS',
        createdAt: now,
        redAccountId: red.accountId,
        blackAccountId: black.accountId,
        ...initialPvp(RANKED_TIME_CONTROL, now).data,
      },
      select: { matchId: true },
    });
    return matchId;
  }

  async afterCommit(matchId: string) {
    const tickets = await this.db.rankedQueueTicket.findMany({
      where: { matchId, status: 'MATCHED' },
      select: {
        ticketId: true,
        accountId: true,
        elo: true,
        account: { select: { nickname: true } },
        match: { select: { redAccountId: true } },
      },
    });
    if (tickets.length !== 2) throw new Error('Missing ranked tickets');
    for (const [index, own] of tickets.entries()) {
      const other = tickets[1 - index];
      const payload: MatchFoundPayload = {
        matchId,
        ticketId: own.ticketId,
        timeControl: RANKED_TIME_CONTROL,
        mySide: own.match?.redAccountId === own.accountId ? 'RED' : 'BLACK',
        opponent: { nickname: other.account.nickname, elo: other.elo },
      };
      for (const socket of this.sockets.get(own.accountId) ?? []) {
        if (
          socket.connected &&
          this.tokens.socketAccount(socket.handshake.headers) === own.accountId
        )
          socket.emit(ServerEvent.MatchFound, payload);
      }
    }
  }
}
