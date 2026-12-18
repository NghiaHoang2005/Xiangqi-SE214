import { createInitialPosition } from '@xiangqi/rules';
import type { TimeControl } from '@xiangqi/shared';

export function initialPvp(timeControl: TimeControl, now: Date) {
  const position = createInitialPosition();
  const startMs = timeControl.initialMinutes * 60_000;
  const clocks = { redMs: startMs, blackMs: startMs };
  return {
    position,
    clocks,
    data: {
      timeControl: { ...timeControl },
      turn: position.turn,
      snapshot: {
        board: position.board.map((piece) => (piece ? { ...piece } : null)),
        turn: position.turn,
      },
      clocks: { ...clocks, turnStartedAt: now.toISOString() },
    },
  };
}
