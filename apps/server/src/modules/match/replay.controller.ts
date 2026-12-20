import { Controller, Get, Headers, Param } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { getPiece, parseFen, setPiece, toFen, type Position } from '@xiangqi/rules';
import {
  DATA_RETENTION_DAYS,
  ErrorCode,
  matchCode,
  type ClockState,
  type Piece,
  type ReplayPlayer,
  type ReplayView,
  type Side,
  type Square,
  type TimeControl,
} from '@xiangqi/shared';
import { DomainException } from '../../common/domain.exception';
import { PrismaService } from '../../database/prisma.service';
import { AccountTokens } from '../auth/account-tokens';
import { matchViewer, playerNames, playerRating, viewerSide } from './match-viewer';
import { GuestSessionService } from '../auth/guest-session.service';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

@Controller('matches')
export class ReplayController {
  constructor(
    private readonly db: PrismaService,
    private readonly sessions: GuestSessionService,
    private readonly tokens: AccountTokens,
  ) {}

  @Get(':matchId/replay')
  async get(
    @Headers('cookie') cookies: string | undefined,
    @Param('matchId') matchId: string,
  ): Promise<ReplayView> {
    const viewer = await matchViewer(cookies, this.sessions, this.tokens);
    if (!UUID.test(matchId)) throw new DomainException(ErrorCode.NOT_FOUND);
    return this.db.$transaction(
      async (tx) => {
        const match = await tx.match.findUnique({
          where: { matchId },
          include: {
            ...playerNames,
            ratingSettlement: true,
          },
        });
        if (!match) throw new DomainException(ErrorCode.NOT_FOUND);
        const mySide = viewerSide(viewer, match);
        if (!mySide) throw new DomainException(ErrorCode.ACCESS_DENIED);
        const cutoff = Date.now() - DATA_RETENTION_DAYS * 86_400_000;
        if (
          match.status !== 'FINISHED' ||
          !match.endReason ||
          !match.endedAt ||
          match.endedAt.getTime() < cutoff
        ) {
          throw new DomainException(ErrorCode.NOT_FOUND);
        }
        const stored = await tx.move.findMany({ where: { matchId }, orderBy: { ply: 'asc' } });
        const moves = stored.map((move) => {
          const turn = parseFen(move.fen).turn;
          const { redMs, blackMs } = move.clockAfter as unknown as ClockState;
          return {
            ply: move.ply,
            side: (turn === 'RED' ? 'BLACK' : 'RED') as Side,
            from: move.fromSquare as unknown as Square,
            to: move.toSquare as unknown as Square,
            capture: move.capture as unknown as Piece | null,
            clocks: { redMs, blackMs },
            atMs: Math.max(0, move.createdAt.getTime() - match.createdAt.getTime()),
          };
        });
        let initial = match.snapshot as unknown as Position;
        if (moves.length > 0) {
          const { from, to, capture, side } = moves[0];
          const after = parseFen(stored[0].fen);
          const piece = getPiece(after.board, to);
          if (piece?.side !== side) throw new Error('Invalid first move in replay');
          initial = {
            board: setPiece(setPiece(after.board, to, capture), from, piece),
            turn: side,
          };
        }
        const player = (side: Side): ReplayPlayer => {
          const ai = side === match.aiSide;
          return {
            kind: ai ? 'AI' : 'HUMAN',
            name: ai
              ? 'AI Master'
              : ((side === 'RED'
                  ? (match.redAccount ?? match.redGuest)
                  : (match.blackAccount ?? match.blackGuest)
                )?.nickname ?? null),
            ...playerRating(match.ratingSettlement, side),
            aiDifficulty: ai ? match.aiDifficulty : null,
          };
        };
        return {
          matchId: match.matchId,
          code: matchCode(match.matchId),
          mode: match.mode,
          timeControl: match.timeControl as unknown as TimeControl,
          mySide,
          players: { RED: player('RED'), BLACK: player('BLACK') },
          result: { winner: match.winner, endReason: match.endReason },
          opening: null,
          initialFen: toFen(initial),
          moves,
          startedAt: match.createdAt.toISOString(),
          endedAt: match.endedAt.toISOString(),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}
