import type { Piece, Square } from './board';
import { ELO_K, type AiDifficulty, type GameMode, type Side, type TimeControl } from './constants';
import type { ActorType, EndReason, MatchStatus, SidePreference } from './domain';
import type { ApiError, ErrorCode } from './errors';
import type { RequestEnvelope } from './events';
import type { MatchPlayer } from './room';

export const CHECK_STATES = ['NONE', 'CHECK', 'CHECKMATE', 'STALEMATE'] as const;
export type CheckState = (typeof CHECK_STATES)[number];

export interface ClockState {
  redMs: number;
  blackMs: number;
}

export interface LastMove {
  from: Square;
  to: Square;
}

export interface JoinMatchRequest extends RequestEnvelope {
  matchId: string;
  /** Last committed move held locally; omitted by legacy clients (full history). */
  afterPly?: number;
}

/** Additive snapshot response: existing callers can keep reading snapshot fields. */
export interface JoinMatchResult extends MatchSnapshot {
  /** Ranked seat of the authenticated caller, returned only in the private Ack. */
  mySide?: Side;
  history: MoveAcceptedPayload[];
}

export interface CreateAIMatchRequest extends RequestEnvelope {
  timeControl: TimeControl;
  preferredSide: SidePreference;
  difficulty: AiDifficulty;
}

export type CreateAIMatchResult = MatchSnapshot;

export interface SubmitMoveRequest extends RequestEnvelope {
  matchId: string;
  moveId: string;
  version: number;
  from: Square;
  to: Square;
}

/** UC-09 (PVP only): open a draw offer. The Ack is the open offer. */
export interface DrawOfferRequest extends RequestEnvelope {
  matchId: string;
  version: number;
}

export const DRAW_ANSWERS = ['ACCEPT', 'DECLINE'] as const;
export type DrawAnswer = (typeof DRAW_ANSWERS)[number];

/** UC-09: the opponent answers an open offer. ACCEPT finishes the match as DRAW_AGREEMENT. */
export interface DrawResponseRequest extends RequestEnvelope {
  matchId: string;
  offerId: string;
  action: DrawAnswer;
}

/**
 * Sent to both seats as `DrawOffer` whenever an offer opens or closes, and returned as the Ack
 * of DrawOffer and DrawResponse. EXPIRED: a move was committed while it was open (FR-17, A2).
 */
export interface DrawOfferPayload {
  matchId: string;
  offerId: string;
  offeredBy: Side;
  status: 'OPEN' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED';
  version: number;
}

/**
 * UC-10: sent only after the player confirms the dialog. The Ack is the committed GameEnded;
 * a match that already ended answers GAME_FINISHED (E2), a repeated Resign the same result (E3).
 */
export interface ResignRequest extends RequestEnvelope {
  matchId: string;
  version: number;
}

// ---- Server → client --------------------------------------------------------------------

export interface MoveAcceptedPayload {
  matchId: string;
  moveId: string;
  /** 1 for the first move of the match. */
  ply: number;
  version: number;
  actorType: ActorType;
  side: Side;
  from: Square;
  to: Square;
  capture: Piece | null;
  turn: Side;
  checkState: CheckState;
  fen: string;
  stateHash: string;
  /** Both clocks at `committedAt`, the increment already added to the mover. */
  clocks: ClockState;
  committedAt: string;
}

export interface MatchSnapshot {
  matchId: string;
  mode: GameMode;
  version: number;
  status: MatchStatus;
  timeControl: TimeControl;
  players: Record<Side, MatchPlayer>;
  turn: Side;
  fen: string;
  stateHash: string;
  checkState: CheckState;
  lastMove: LastMove | null;
  /** Moves played so far, i.e. the `ply` of `lastMove`; 0 before the first move. */
  ply: number;
  /** Both clocks at `serverTime`: the side to move has already been charged for its thinking time. */
  clocks: ClockState;
  serverTime: string;
  /** Null while the match is in progress; winner is null on a draw. */
  result: MatchResult | null;
  /** The open draw offer, so a reload still shows it (UC-09). Absent or null when none. */
  drawOffer?: DrawOfferPayload | null;
  /** PVE only: the engine's seat. The AI is thinking whenever `turn === ai.side` in progress. */
  ai?: MatchAi | null;
  /** Ranked only: settled Elo changes for both sides (UC-19, FR-37). */
  ratingChanges?: Record<Side, PlayerRatingChange> | null;
}

export interface PlayerRatingChange {
  accountId?: string;
  ratingBefore: number;
  ratingAfter: number;
  delta: number;
}

/** Emitted once after a PVP_RANKED match is settled (UC-19, FR-37, BR-26..29). */
export interface RatingUpdatedPayload {
  matchId: string;
  players: Record<Side, PlayerRatingChange>;
  settledAt: string;
}

/**
 * Standard Elo settlement (US-43, BR-26..29):
 * E = 1 / (1 + 10^((Rb - Ra) / 400)), R' = round(R + K*(S - E)), K = 32.
 */
export function calculateEloSettlement(
  redRating: number,
  blackRating: number,
  winner: Side | null,
): Record<Side, PlayerRatingChange> {
  const expectedRed = 1 / (1 + 10 ** ((blackRating - redRating) / 400));
  const scoreRed = winner === 'RED' ? 1 : winner === null ? 0.5 : 0;
  const redAfter = Math.round(redRating + ELO_K * (scoreRed - expectedRed));

  const expectedBlack = 1 - expectedRed;
  const scoreBlack = 1 - scoreRed;
  const blackAfter = Math.round(blackRating + ELO_K * (scoreBlack - expectedBlack));

  return {
    RED: { ratingBefore: redRating, ratingAfter: redAfter, delta: redAfter - redRating },
    BLACK: { ratingBefore: blackRating, ratingAfter: blackAfter, delta: blackAfter - blackRating },
  };
}

export interface MatchAi {
  side: Side;
  difficulty: AiDifficulty;
  /**
   * True once an AIError with `retryable: false` was sent: the engine gives up on this match and
   * no JoinMatch starts a new search, so a reload still shows the error. Absent means false.
   */
  stopped?: boolean;
}

export interface MatchResult {
  winner: Side | null;
  endReason: EndReason;
}

/** Sent to both seats once the result is committed (UC-13), exactly once per match. */
export interface GameEndedPayload extends MatchResult {
  matchId: string;
  version: number;
  clocks: ClockState;
  endedAt: string;
}

/**
 * UC-07: the engine started searching from `version` (SRS 9.3 `stateVersion`). Sent to the match
 * room before every attempt; the move arrives as MoveAccepted with `actorType: 'AI'`.
 */
export interface AIThinkingPayload {
  matchId: string;
  version: number;
  side: Side;
  /** 1, then 2 for the single retry (UC-07 E2). */
  attempt: 1 | 2;
  startedAt: string;
}

/**
 * UC-07: both attempts failed; nothing was committed and the AI clock keeps running (BR-24).
 * `retryable`: a JoinMatch from the human seat starts a new search. False: `MatchAi.stopped` is set
 * and nothing restarts the engine for this match, not even the JoinMatch of a reconnect.
 */
export interface AIErrorPayload {
  matchId: string;
  version: number;
  side: Side;
  retryable: boolean;
  reasonCode: Extract<ErrorCode, 'AI_UNAVAILABLE'>;
}

// ---- Rejection --------------------------------------------------------------------------

export const MOVE_REJECTION_CODES = [
  'MOVE_ILLEGAL',
  'NOT_YOUR_TURN',
  'STALE_STATE',
  'GAME_FINISHED',
] as const satisfies readonly ErrorCode[];
export type MoveRejectionCode = (typeof MOVE_REJECTION_CODES)[number];

export interface MoveRejectedDetails {
  [key: string]: unknown;
  moveId: string;
  snapshot: MatchSnapshot;
}

export interface MoveRejectedError extends ApiError {
  code: MoveRejectionCode;
  details: MoveRejectedDetails;
}

/** Takes any `{ code, details }` so client-side errors (TIMEOUT, NETWORK_ERROR) can be checked too. */
export function isMoveRejection(
  error: Pick<ApiError, 'message' | 'details'> & { code: string },
): error is MoveRejectedError {
  return (
    (MOVE_REJECTION_CODES as readonly string[]).includes(error.code) &&
    typeof error.details?.snapshot === 'object' &&
    error.details.snapshot !== null
  );
}

/** Last-socket loss or successful resume; the deadline does not itself finalize a match. */
export type ConnectionStatePayload =
  | {
      matchId: string;
      side: Side;
      connectionState: 'RECONNECTING';
      disconnectedAt: string;
      policyDeadline: string;
    }
  | {
      matchId: string;
      side: Side;
      connectionState: 'CONNECTED';
      disconnectedAt: null;
      policyDeadline: null;
    };
