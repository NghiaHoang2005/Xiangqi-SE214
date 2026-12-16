import { MATCHMAKING_WINDOW, type Side, type TimeControl } from './constants';
import type { RequestEnvelope } from './events';

export type RankedTicketStatus = 'ACTIVE' | 'MATCHED' | 'CANCELLED' | 'TIMED_OUT';

export type JoinRankedQueueRequest = RequestEnvelope;

export interface RankedTicketView {
  ticketId: string;
  accountId: string;
  elo: number;
  status: RankedTicketStatus;
  queuedAt: string;
  windowRadius: number;
}

export interface CancelRankedQueueRequest extends RequestEnvelope {
  ticketId?: string;
}

export interface CancelRankedQueueResult {
  ticketId: string;
  status: 'CANCELLED';
}

export interface MatchFoundPayload {
  matchId: string;
  ticketId?: string;
  timeControl?: TimeControl;
  mySide?: Side;
  opponent?: {
    nickname: string | null;
    elo: number;
  };
}

/**
 * Computes the Elo matchmaking radius after `elapsedSeconds` in queue (BR-30, CFG-19/20):
 * starts at ±200, widens by +50 every 10s, capped at ±400.
 */
export function eloWindowAt(elapsedSeconds: number): number {
  const steps = Math.max(0, Math.floor(elapsedSeconds / 10));
  return Math.min(
    MATCHMAKING_WINDOW.max,
    MATCHMAKING_WINDOW.initial + steps * MATCHMAKING_WINDOW.stepEvery10s,
  );
}
