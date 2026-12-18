import { Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma, type RankedQueueTicket } from '@prisma/client';
import { eloWindowAt, ErrorCode, MATCHMAKING_WINDOW, type RankedTicketView } from '@xiangqi/shared';
import { DomainException } from '../../common/domain.exception';
import { PrismaService } from '../../database/prisma.service';
import { AccountClock } from '../auth/account-tokens';

export const RANKED_MATCH_CONSUMER = Symbol('RANKED_MATCH_CONSUMER');
/** DB work only. No network, timers or publication inside this callback. */
export interface RankedMatchConsumer {
  afterCommit?(matchId: string): Promise<void>;
  createMatch(
    tx: Prisma.TransactionClient,
    pair: readonly [RankedQueueTicket, RankedQueueTicket],
  ): Promise<string>;
}

export function compatible(a: RankedQueueTicket, b: RankedQueueTicket, now: Date): boolean {
  const active = (t: RankedQueueTicket) =>
    t.status === 'ACTIVE' && (!t.expiresAt || t.expiresAt > now);
  const gap = Math.abs(a.elo - b.elo);
  return (
    a.accountId !== b.accountId &&
    active(a) &&
    active(b) &&
    gap <= eloWindowAt((now.getTime() - a.queuedAt.getTime()) / 1000) &&
    gap <= eloWindowAt((now.getTime() - b.queuedAt.getTime()) / 1000)
  );
}

@Injectable()
export class RankedService {
  // Cursor rotates bounded anchor batches so incompatible old tickets cannot block newer ones.
  private cursor?: { queuedAt: Date; ticketId: string };
  constructor(
    private readonly db: PrismaService,
    private readonly clock: AccountClock,
    @Optional() @Inject(RANKED_MATCH_CONSUMER) private readonly consumer?: RankedMatchConsumer,
  ) {}

  private view(t: RankedQueueTicket): RankedTicketView {
    return {
      ticketId: t.ticketId,
      accountId: t.accountId,
      elo: t.elo,
      status: t.status,
      queuedAt: t.queuedAt.toISOString(),
      windowRadius: eloWindowAt((this.clock.now().getTime() - t.queuedAt.getTime()) / 1000),
    };
  }

  async join(accountId: string): Promise<RankedTicketView> {
    try {
      const ticket = await this.db.$transaction(async (tx) => {
        const account = await tx.account.findUnique({
          where: { accountId },
          select: { elo: true },
        });
        if (!account) throw new DomainException(ErrorCode.ACCESS_DENIED, undefined, 401);
        const now = this.clock.now();
        await tx.rankedQueueTicket.updateMany({
          where: { accountId, status: 'ACTIVE', expiresAt: { lte: now } },
          data: { status: 'TIMED_OUT' },
        });
        // No queue timeout is specified in the available contract: keep expiresAt null.
        return tx.rankedQueueTicket.create({
          data: { accountId, elo: account.elo, queuedAt: now },
        });
      });
      return this.view(ticket);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new DomainException(ErrorCode.QUEUE_ALREADY_ACTIVE);
      throw error;
    }
  }

  async cancel(
    accountId: string,
    ticketId?: string,
  ): Promise<{ ticketId: string; status: 'CANCELLED' }> {
    if (ticketId !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ticketId))
      throw new DomainException(ErrorCode.VALIDATION_FAILED);
    const result = await this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ ticketId: string; expiresAt: Date | null }>>`
        SELECT ticket_id AS "ticketId", expires_at AS "expiresAt" FROM ranked_queue_ticket
        WHERE account_id = ${accountId}::uuid AND status = 'ACTIVE'
          AND (${ticketId ?? null}::uuid IS NULL OR ticket_id = ${ticketId ?? null}::uuid)
        FOR UPDATE`;
      const ticket = rows[0];
      if (!ticket) return null;
      const expired = ticket.expiresAt !== null && ticket.expiresAt <= this.clock.now();
      await tx.rankedQueueTicket.update({
        where: { ticketId: ticket.ticketId },
        data: { status: expired ? 'TIMED_OUT' : 'CANCELLED' },
      });
      return expired ? null : { ticketId: ticket.ticketId, status: 'CANCELLED' as const };
    });
    // Same response for missing, foreign, matched, cancelled and expired tickets.
    if (!result) throw new DomainException(ErrorCode.NOT_FOUND, 'No active ranked queue ticket');
    return result;
  }

  async expire(): Promise<void> {
    const now = this.clock.now();
    await this.db.$executeRaw`
      UPDATE ranked_queue_ticket SET status = 'TIMED_OUT' WHERE ticket_id IN (
        SELECT ticket_id FROM ranked_queue_ticket WHERE status = 'ACTIVE' AND expires_at <= ${now}
        ORDER BY expires_at, ticket_id LIMIT 128 FOR UPDATE SKIP LOCKED
      )`;
  }

  async sweep(): Promise<void> {
    await this.expire();
    if (!this.consumer) return;
    const cursor = this.cursor;
    const anchors = await this.db.rankedQueueTicket.findMany({
      where: {
        status: 'ACTIVE',
        ...(cursor
          ? {
              OR: [
                { queuedAt: { gt: cursor.queuedAt } },
                { queuedAt: cursor.queuedAt, ticketId: { gt: cursor.ticketId } },
              ],
            }
          : {}),
      },
      orderBy: [{ queuedAt: 'asc' }, { ticketId: 'asc' }],
      take: 32,
    });
    this.cursor = anchors.length === 32 ? anchors[anchors.length - 1] : undefined;
    for (const anchor of anchors) {
      const id = await this.matchAnchor(anchor.ticketId);
      if (id) await this.consumer.afterCommit?.(id);
    }
  }

  /** Public to allow controlled transaction/concurrency tests and future worker invocation. */
  async matchAnchor(ticketId: string): Promise<string | null> {
    const consumer = this.consumer;
    if (!consumer) return null;
    return this.db.$transaction(async (tx) => {
      // Cross-process exclusion for selectors only; cancel/expiry synchronize via row locks.
      const [lock] = await tx.$queryRaw<
        Array<{ acquired: boolean }>
      >`SELECT pg_try_advisory_xact_lock(208, 1) AS acquired`;
      if (!lock.acquired) return null;
      const a = await tx.rankedQueueTicket.findUnique({ where: { ticketId } });
      const now = this.clock.now();
      if (!a || a.status !== 'ACTIVE' || (a.expiresAt && a.expiresAt <= now)) return null;
      const radius = eloWindowAt((now.getTime() - a.queuedAt.getTime()) / 1000);
      const [candidate] = await tx.$queryRaw<Array<{ ticketId: string }>>`
        SELECT ticket_id AS "ticketId" FROM ranked_queue_ticket
        WHERE status = 'ACTIVE' AND account_id <> ${a.accountId}::uuid
          AND (expires_at IS NULL OR expires_at > ${now})
          AND elo BETWEEN ${a.elo - radius} AND ${a.elo + radius}
          AND abs(elo - ${a.elo}) <= LEAST(${MATCHMAKING_WINDOW.max}, ${MATCHMAKING_WINDOW.initial} + ${MATCHMAKING_WINDOW.stepEvery10s} * GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (${now}::timestamptz - queued_at)) / 10)))
        ORDER BY queued_at, ticket_id LIMIT 1`;
      if (!candidate) return null;
      const ids = [ticketId, candidate.ticketId].sort();
      await tx.$queryRaw`SELECT ticket_id FROM ranked_queue_ticket WHERE ticket_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))}) ORDER BY ticket_id FOR UPDATE`;
      const tickets = await tx.rankedQueueTicket.findMany({ where: { ticketId: { in: ids } } });
      const first = tickets.find((t) => t.ticketId === ticketId);
      const second = tickets.find((t) => t.ticketId === candidate.ticketId);
      if (!first || !second || !compatible(first, second, this.clock.now())) return null;
      const matchId = await consumer.createMatch(tx, [first, second]);
      const match = await tx.match.findUnique({ where: { matchId } });
      if (
        !match ||
        match.mode !== 'PVP_RANKED' ||
        match.status !== 'IN_PROGRESS' ||
        ![first.accountId, second.accountId].includes(match.redAccountId ?? '') ||
        ![first.accountId, second.accountId].includes(match.blackAccountId ?? '') ||
        match.redAccountId === match.blackAccountId
      )
        throw new Error('Ranked consumer must persist a match for both accounts');
      // Catch a deadline crossed during the DB callback, rolling back the created match too.
      if (!compatible(first, second, this.clock.now()))
        throw new Error('Ranked tickets expired during handoff');
      const consumed = await tx.rankedQueueTicket.updateMany({
        where: { ticketId: { in: ids }, status: 'ACTIVE', matchId: null },
        data: { status: 'MATCHED', matchId },
      });
      if (consumed.count !== 2) throw new Error('Ranked handoff did not consume two tickets');
      return matchId;
    });
  }
}
