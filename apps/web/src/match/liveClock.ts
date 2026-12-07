import { useEffect, useState } from 'react';
import type { ClockState, Side } from '@xiangqi/shared';

/**
 * Time left on each clock `now` ms after the server values arrived at `receivedAt`: only the
 * running side loses time, and never below zero. The server alone decides a timeout (FR-13).
 */
export function liveClocks(
  clocks: ClockState,
  running: Side | null,
  receivedAt: number,
  now: number,
): ClockState {
  if (!running) return clocks;
  const elapsed = Math.max(0, now - receivedAt);
  return running === 'RED'
    ? { ...clocks, redMs: Math.max(0, clocks.redMs - elapsed) }
    : { ...clocks, blackMs: Math.max(0, clocks.blackMs - elapsed) };
}

/**
 * Counts the running clock down on screen between server updates (US-24).
 * shortcut: counts from when the client received the clocks, so network delay is not removed;
 * use `serverTime` with a measured clock offset if the display drifts noticeably.
 */
export function useLiveClocks(clocks: ClockState, running: Side | null): ClockState {
  // New clocks (snapshot, MoveAccepted, GameEnded) or another running side restart the count.
  // performance.now() so a change of the system clock does not jump the display.
  const [base, setBase] = useState({ clocks, running, at: performance.now() });
  const [now, setNow] = useState(() => performance.now());
  if (base.clocks !== clocks || base.running !== running) {
    setBase({ clocks, running, at: performance.now() });
  }

  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNow(performance.now()), 250);
    return () => clearInterval(id);
  }, [running]);

  return liveClocks(base.clocks, running, base.at, Math.max(now, base.at));
}
