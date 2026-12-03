import { Injectable } from '@nestjs/common';
import type { Match } from '@prisma/client';
import type { ClockState, TimeControl } from '@xiangqi/shared';

export interface StoredClocks extends ClockState {
  turnStartedAt: string;
}

export type ClockedMatch = Pick<Match, 'status' | 'turn' | 'clocks'>;

/** All clock decisions use one server instant, supplied explicitly under the match lock. */
@Injectable()
export class ClockService {
  now(): Date {
    return new Date();
  }

  remaining(match: ClockedMatch, now: Date): ClockState {
    const stored = match.clocks as unknown as StoredClocks;
    const clocks = { redMs: stored.redMs, blackMs: stored.blackMs };
    if (match.status !== 'IN_PROGRESS') return clocks;
    const reference = Date.parse(stored.turnStartedAt);
    if (!Number.isFinite(reference)) throw new Error('Running match has no clock reference');
    const key = match.turn === 'RED' ? 'redMs' : 'blackMs';
    clocks[key] = Math.max(0, clocks[key] - Math.max(0, now.getTime() - reference));
    return clocks;
  }

  expired(match: ClockedMatch, now: Date): boolean {
    const clocks = this.remaining(match, now);
    return (
      match.status === 'IN_PROGRESS' && clocks[match.turn === 'RED' ? 'redMs' : 'blackMs'] === 0
    );
  }

  afterMove(match: ClockedMatch & Pick<Match, 'timeControl'>, now: Date): StoredClocks {
    const clocks = this.remaining(match, now);
    const control = match.timeControl as unknown as TimeControl;
    clocks[match.turn === 'RED' ? 'redMs' : 'blackMs'] += control.incrementSeconds * 1000;
    return { ...clocks, turnStartedAt: now.toISOString() };
  }
}
