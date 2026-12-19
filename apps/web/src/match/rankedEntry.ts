import type { MatchFoundPayload, Side } from '@xiangqi/shared';

export interface RankedEntryState {
  matchFound: MatchFoundPayload;
}

export function rankedEntryState(matchFound: MatchFoundPayload): RankedEntryState {
  return { matchFound };
}

/** The MatchFound that led to `matchId`, if the lobby navigated here with one. */
export function rankedEntryOf(state: unknown, matchId: string): MatchFoundPayload | null {
  const found = (state as Partial<RankedEntryState> | null)?.matchFound;
  return found?.matchId === matchId ? found : null;
}

/**
 * Ranked seats carry an opaque `ranked:<matchId>:<side>` player key, so the guest ID never
 * matches; the seat comes from the JoinMatch Ack (or MatchFound before the first Ack).
 */
export interface SeatHint {
  matchId: string;
  side: Side | null;
}
