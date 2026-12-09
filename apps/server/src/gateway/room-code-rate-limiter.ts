import { normalizePeerIp } from './client-ip';
import { ErrorCode } from '@xiangqi/shared';
import { DomainException } from '../common/domain.exception';

const WINDOW_MS = 60_000;
const BLOCK_MS = 15 * 60_000;
const MAX_ATTEMPTS = 10;

interface Entry {
  attempts: number[];
  blockedUntil: number;
}

/** Process-local rolling window. All mutations are synchronous, before any room lookup. */
export class RoomCodeRateLimiter {
  private readonly entries = new Map<string, Entry>();

  consume(address: string | undefined): void {
    const now = Date.now();
    const key = normalizePeerIp(address);
    let entry = this.entries.get(key);
    if (entry?.blockedUntil && entry.blockedUntil <= now) {
      this.entries.delete(key);
      entry = undefined;
    }
    entry ??= { attempts: [], blockedUntil: 0 };
    if (!entry.blockedUntil) {
      entry.attempts = entry.attempts.filter((time) => time > now - WINDOW_MS);
      if (entry.attempts.length < MAX_ATTEMPTS) {
        entry.attempts.push(now);
        this.entries.set(key, entry);
        return;
      }
      entry.blockedUntil = now + BLOCK_MS;
      entry.attempts = [];
    }
    throw new DomainException(
      ErrorCode.RATE_LIMITED,
      'Room code attempts temporarily blocked',
      undefined,
      {
        retryAfterMs: entry.blockedUntil - now,
      },
    );
  }

  /** Called by the gateway's single existing maintenance timer, including during idle periods. */
  cleanup(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      const expiresAt = entry.blockedUntil || entry.attempts[entry.attempts.length - 1] + WINDOW_MS;
      if (expiresAt <= now) this.entries.delete(key);
    }
  }
}
