import { Injectable } from '@nestjs/common';
import type { Match, Prisma } from '@prisma/client';
import {
  evaluateGameEnd,
  generateLegalMoves,
  getPiece,
  isInCheck,
  parseFen,
  setPiece,
  stateHash,
  toFen,
  type Position,
} from '@xiangqi/rules';
import {
  ErrorCode,
  isOnBoard,
  type ClockState,
  type GameEndedPayload,
  type MoveAcceptedPayload,
  type MatchSnapshot,
  type TimeControl,
  type Piece,
  type Square,
  type SubmitMoveRequest,
} from '@xiangqi/shared';
import { DomainException } from '../../common/domain.exception';
import { MatchRepository, type MoveDecision } from './match.repository';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function invalid(field: string): never {
  throw new DomainException(ErrorCode.VALIDATION_FAILED, `Invalid ${field}`, undefined, { field });
}

function square(value: unknown, field: string): Square {
  if (typeof value !== 'object' || value === null || !isOnBoard(value as Square)) invalid(field);
  const { file, rank } = value as Square;
  return { file, rank };
}

@Injectable()
export class MatchService {
  constructor(private readonly repository: MatchRepository) {}

  async getSnapshot(guestId: string, matchId: unknown): Promise<MatchSnapshot> {
    if (!guestId) throw new DomainException(ErrorCode.ACCESS_DENIED);
    if (typeof matchId !== 'string' || !UUID.test(matchId)) {
      throw new DomainException(ErrorCode.NOT_FOUND);
    }
    return this.repository.withLockedMatch(matchId, async (tx, match) => {
      if (match.redGuestId !== guestId && match.blackGuestId !== guestId) {
        throw new DomainException(ErrorCode.ACCESS_DENIED);
      }
      return this.buildSnapshot(tx, match);
    });
  }

  private async buildSnapshot(tx: Prisma.TransactionClient, match: Match): Promise<MatchSnapshot> {
    const players = await tx.guestSession.findMany({
      where: {
        guestId: {
          in: [match.redGuestId, match.blackGuestId].filter((id): id is string => id !== null),
        },
      },
      select: { guestId: true, nickname: true },
    });
    const player = (id: string | null) => {
      const found = players.find((entry) => entry.guestId === id);
      if (!found) throw new Error('Match is missing a player');
      return found;
    };
    const last = await tx.move.findFirst({
      where: { matchId: match.matchId },
      orderBy: { ply: 'desc' },
    });
    const position = match.snapshot as unknown as Position;
    const clocks = match.clocks as unknown as ClockState;
    return {
      matchId: match.matchId,
      mode: match.mode,
      version: match.version,
      status: match.status,
      timeControl: match.timeControl as unknown as TimeControl,
      players: { RED: player(match.redGuestId), BLACK: player(match.blackGuestId) },
      turn: match.turn,
      fen: toFen(position),
      stateHash: stateHash(position),
      checkState: last?.checkState ?? (isInCheck(position.board, position.turn) ? 'CHECK' : 'NONE'),
      lastMove: last
        ? { from: last.fromSquare as unknown as Square, to: last.toSquare as unknown as Square }
        : null,
      ply: last?.ply ?? 0,
      clocks: { redMs: clocks.redMs, blackMs: clocks.blackMs },
      // Clock charging and increment are owned by SCRUM-167.
      serverTime: new Date().toISOString(),
      result:
        match.status === 'FINISHED' && match.endReason
          ? { winner: match.winner, endReason: match.endReason }
          : null,
    };
  }

  /** The gateway supplies the authenticated guest, never an identity from the request body. */
  async submitMove(guestId: string, request: SubmitMoveRequest | undefined) {
    if (!guestId) throw new DomainException(ErrorCode.ACCESS_DENIED);
    if (typeof request?.matchId !== 'string' || !UUID.test(request.matchId)) {
      throw new DomainException(ErrorCode.NOT_FOUND);
    }
    if (typeof request.moveId !== 'string' || !UUID_V4.test(request.moveId)) invalid('moveId');
    if (!Number.isSafeInteger(request.version) || request.version < 0) invalid('version');
    const from = square(request.from, 'from');
    const to = square(request.to, 'to');
    let snapshot: MatchSnapshot | undefined;
    const result = await this.repository.commitMove(
      request.matchId,
      request.version,
      { moveId: request.moveId, guestId, actorType: 'HUMAN', from, to },
      (match) => this.decide(match, guestId, from, to),
      (match) => {
        if (match.redGuestId !== guestId && match.blackGuestId !== guestId) {
          throw new DomainException(ErrorCode.ACCESS_DENIED);
        }
      },
      async (tx, match) => {
        snapshot = await this.buildSnapshot(tx, match);
      },
    );
    if (result.status === 'rejected') {
      throw new DomainException(result.code, undefined, undefined, {
        moveId: request.moveId,
        snapshot: snapshot!,
      });
    }

    // Rebuild retries entirely from the persisted move, even if the match has advanced.
    const { move } = result;
    const turn = parseFen(move.fen).turn;
    const clocks = move.clockAfter as unknown as ClockState;
    const payload: MoveAcceptedPayload = {
      matchId: move.matchId,
      moveId: move.moveId,
      ply: move.ply,
      version: move.version,
      actorType: move.actorType,
      side: turn === 'RED' ? 'BLACK' : 'RED',
      from: move.fromSquare as unknown as Square,
      to: move.toSquare as unknown as Square,
      capture: move.capture as unknown as Piece | null,
      turn,
      checkState: move.checkState,
      fen: move.fen,
      stateHash: move.stateHash,
      clocks: { redMs: clocks.redMs, blackMs: clocks.blackMs },
      committedAt: move.createdAt.toISOString(),
    };
    // A retry never ends the match again: GameEnded is sent once, with the first commit.
    const ended = result.replayed ? null : this.gameEnded(result.match);
    return { payload, replayed: result.replayed, ended };
  }

  /** The GameEnded payload when `match` is finished, built from the committed row. */
  private gameEnded(match: Match): GameEndedPayload | null {
    if (match.status !== 'FINISHED' || !match.endReason || !match.endedAt) return null;
    const clocks = match.clocks as unknown as ClockState;
    return {
      matchId: match.matchId,
      version: match.version,
      winner: match.winner,
      endReason: match.endReason,
      clocks: { redMs: clocks.redMs, blackMs: clocks.blackMs },
      endedAt: match.endedAt.toISOString(),
    };
  }

  private decide(match: Match, guestId: string, from: Square, to: Square): MoveDecision {
    const side = match.redGuestId === guestId ? 'RED' : 'BLACK';
    if (match.turn !== side) return { kind: 'reject', code: ErrorCode.NOT_YOUR_TURN };
    const position = match.snapshot as unknown as Position;
    if (position.turn !== match.turn) throw new Error('Stored position turn does not match match');
    const piece = getPiece(position.board, from);
    if (
      piece?.side !== side ||
      !generateLegalMoves(position.board, from).some(
        (target) => target.file === to.file && target.rank === to.rank,
      )
    ) {
      return { kind: 'reject', code: ErrorCode.MOVE_ILLEGAL };
    }
    const next: Position = {
      board: setPiece(setPiece(position.board, from, null), to, piece),
      turn: side === 'RED' ? 'BLACK' : 'RED',
    };
    // Checkmate and stalemate both lose for the side that cannot move (BR-12, BR-13).
    const { checkState, end } = evaluateGameEnd(next);
    return {
      kind: 'accept',
      capture: getPiece(position.board, to),
      snapshot: {
        board: next.board.map((cell) => (cell ? { ...cell } : null)),
        turn: next.turn,
      },
      fen: toFen(next),
      stateHash: stateHash(next),
      checkState,
      turn: next.turn,
      // SCRUM-167 owns elapsed time, increment and the next clock reference instant.
      clocks: match.clocks!,
      ...(end ? { end } : {}),
    };
  }
}
