import { Controller, Get, Headers, Query } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { parseFen } from '@xiangqi/rules';
import {
  ErrorCode,
  HISTORY_MODE_FILTERS,
  HISTORY_OUTCOMES,
  HISTORY_PAGE_SIZE_MAX,
  HISTORY_RANGE_DAYS,
  matchCode,
  toIccsPgn,
  type HistorySummary,
  type Square,
  type HistoryPage,
  type TimeControl,
} from '@xiangqi/shared';
import { DomainException } from '../../common/domain.exception';
import { PrismaService } from '../../database/prisma.service';
import { GuestSessionService, readGuestSessionToken } from '../auth/guest-session.service';

const DAY_MS = 86_400_000;
const ORDER = [
  { endedAt: 'desc' },
  { matchId: 'desc' },
] satisfies Prisma.MatchOrderByWithRelationInput[];

function validate(field: string, allowed?: readonly (string | number)[]): never {
  throw new DomainException(ErrorCode.VALIDATION_FAILED, undefined, undefined, { field, allowed });
}

function integer(value: unknown, fallback: number, max: number, field: string): number {
  if (value === undefined) return fallback;
  const parsed = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : 0;
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) validate(field);
  return parsed;
}

function historyFilter(guestId: string, query: Record<string, unknown>): Prisma.MatchWhereInput {
  const mode = HISTORY_MODE_FILTERS.find((entry) => entry === (query.mode ?? 'ALL'));
  if (!mode) validate('mode', HISTORY_MODE_FILTERS);
  const outcomes = ['ALL', ...HISTORY_OUTCOMES] as const;
  const outcome = outcomes.find((entry) => entry === (query.outcome ?? 'ALL'));
  if (!outcome) validate('outcome', outcomes);
  const rangeDays = HISTORY_RANGE_DAYS.find((entry) => String(entry) === (query.rangeDays ?? '30'));
  if (!rangeDays) validate('rangeDays', HISTORY_RANGE_DAYS);
  if (query.q !== undefined && (typeof query.q !== 'string' || query.q.length > 128)) validate('q');
  const search = typeof query.q === 'string' ? query.q.trim() : '';
  const prefix = /^(?:M-)?([0-9a-f]{1,4})$/i.exec(search)?.[1].toLowerCase();
  const code = prefix
    ? {
        matchId: {
          gte: `${prefix.padEnd(8, '0')}-0000-0000-0000-000000000000`,
          lte: `${prefix.padEnd(8, 'f')}-ffff-ffff-ffff-ffffffffffff`,
        },
      }
    : null;
  const nickname = search.replace(/[\\%_]/g, (character) => '\\' + character);
  return {
    status: 'FINISHED',
    endedAt: { gte: new Date(Date.now() - rangeDays * DAY_MS) },
    endReason: { not: null },
    ...(mode === 'ALL' ? {} : { mode }),
    OR: (['RED', 'BLACK'] as const).map((side): Prisma.MatchWhereInput => {
      const opponent = side === 'RED' ? 'BLACK' : 'RED';
      const opponentName: Prisma.GuestSessionWhereInput = {
        nickname: { contains: nickname, mode: 'insensitive' },
      };
      const participant = side === 'RED' ? { redGuestId: guestId } : { blackGuestId: guestId };
      const namedOpponent =
        side === 'RED' ? { blackGuest: opponentName } : { redGuest: opponentName };
      return {
        ...participant,
        ...(outcome === 'ALL'
          ? {}
          : { winner: outcome === 'DRAW' ? null : outcome === 'WIN' ? side : opponent }),
        ...(search
          ? {
              OR: [
                namedOpponent,
                ...('ai master'.includes(search.toLowerCase()) ? [{ aiSide: opponent }] : []),
                ...(code ? [code] : []),
              ],
            }
          : {}),
      };
    }),
  };
}

@Controller('history')
export class HistoryController {
  constructor(
    private readonly db: PrismaService,
    private readonly sessions: GuestSessionService,
  ) {}

  @Get()
  async list(
    @Headers('cookie') cookies: string | undefined,
    @Query() query: Record<string, unknown>,
  ): Promise<HistoryPage> {
    const { guestId } = await this.sessions.require(readGuestSessionToken(cookies));
    const pageSize = integer(query.pageSize, 10, HISTORY_PAGE_SIZE_MAX, 'pageSize');
    const page = integer(query.page, 1, Math.floor(2_147_483_647 / pageSize), 'page');
    const where = historyFilter(guestId, query);
    const [total, matches] = await this.db.$transaction(
      [
        this.db.match.count({ where }),
        this.db.match.findMany({
          where,
          orderBy: ORDER,
          skip: (page - 1) * pageSize,
          take: pageSize,
          include: {
            redGuest: { select: { nickname: true } },
            blackGuest: { select: { nickname: true } },
            _count: { select: { moves: true } },
          },
        }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    return {
      page,
      pageSize,
      total,
      items: matches.map((match) => {
        const mySide = match.redGuestId === guestId ? 'RED' : 'BLACK';
        const ai = match.mode === 'PVE';
        const name = mySide === 'RED' ? match.blackGuest?.nickname : match.redGuest?.nickname;
        const endedAt = match.endedAt!;
        return {
          matchId: match.matchId,
          code: matchCode(match.matchId),
          mode: match.mode,
          timeControl: match.timeControl as unknown as TimeControl,
          mySide,
          opponent: {
            kind: ai ? 'AI' : 'HUMAN',
            name: ai ? 'AI Master' : (name ?? 'Khách'),
            rating: null,
            aiDifficulty: ai ? match.aiDifficulty : null,
            aiApproxRating: null,
          },
          outcome: match.winner === null ? 'DRAW' : match.winner === mySide ? 'WIN' : 'LOSS',
          endReason: match.endReason!,
          eloDelta: null,
          plies: match._count.moves,
          durationMs: Math.max(0, endedAt.getTime() - match.createdAt.getTime()),
          startedAt: match.createdAt.toISOString(),
          endedAt: endedAt.toISOString(),
        };
      }),
    };
  }

  @Get('summary')
  async summary(
    @Headers('cookie') cookies: string | undefined,
    @Query('rangeDays') input: unknown,
  ): Promise<HistorySummary> {
    const { guestId } = await this.sessions.require(readGuestSessionToken(cookies));
    const rangeDays = HISTORY_RANGE_DAYS.find((days) => String(days) === (input ?? '30'));
    if (!rangeDays) validate('rangeDays', HISTORY_RANGE_DAYS);
    const cutoff = Date.now() - rangeDays * DAY_MS;
    const matches = await this.db.match.findMany({
      where: historyFilter(guestId, { rangeDays: '30' }),
      orderBy: ORDER,
      select: { redGuestId: true, endedAt: true, winner: true },
    });
    const outcomes = (from: number, until: number) =>
      matches
        .filter(({ endedAt }) => endedAt!.getTime() >= from && endedAt!.getTime() < until)
        .map(({ winner, redGuestId }) =>
          winner === null
            ? ('DRAW' as const)
            : winner === (redGuestId === guestId ? 'RED' : 'BLACK')
              ? ('WIN' as const)
              : ('LOSS' as const),
        );
    const current = outcomes(cutoff, Infinity);
    const before = outcomes(cutoff - rangeDays * DAY_MS, cutoff);
    const wins = current.filter((entry) => entry === 'WIN').length;
    const draws = current.filter((entry) => entry === 'DRAW').length;
    const winRate = current.length ? wins / current.length : 0;
    return {
      rangeDays,
      total: current.length,
      wins,
      draws,
      losses: current.length - wins - draws,
      winRate,
      winRateDelta: before.length
        ? winRate - before.filter((entry) => entry === 'WIN').length / before.length
        : null,
      recentForm: current.slice(0, 5),
      rating: null,
      report: null,
    };
  }

  @Get('export')
  async exportPgn(
    @Headers('cookie') cookies: string | undefined,
    @Query() query: Record<string, unknown>,
  ): Promise<{ filename: string; pgn: string }> {
    const { guestId } = await this.sessions.require(readGuestSessionToken(cookies));
    const matches = await this.db.match.findMany({
      where: historyFilter(guestId, query),
      orderBy: ORDER,
      include: {
        redGuest: { select: { nickname: true } },
        blackGuest: { select: { nickname: true } },
        moves: { orderBy: { ply: 'asc' }, select: { fromSquare: true, toSquare: true, fen: true } },
      },
    });
    return {
      filename: `co-tuong-lich-su-${new Date().toISOString().slice(0, 10)}.pgn`,
      pgn: toIccsPgn(
        matches.map((match) => ({
          event: matchCode(match.matchId),
          date: match.createdAt.toISOString(),
          red: match.aiSide === 'RED' ? 'AI Master' : (match.redGuest?.nickname ?? 'Khách'),
          black: match.aiSide === 'BLACK' ? 'AI Master' : (match.blackGuest?.nickname ?? 'Khách'),
          result: match.winner === 'RED' ? '1-0' : match.winner === 'BLACK' ? '0-1' : '1/2-1/2',
          moves: match.moves.map((move) => ({
            from: move.fromSquare as unknown as Square,
            to: move.toSquare as unknown as Square,
            side: parseFen(move.fen).turn === 'RED' ? 'BLACK' : 'RED',
          })),
        })),
      ),
    };
  }
}
