import { Injectable } from '@nestjs/common';
import { ErrorCode, LOGIN_MAX_FAILURES, LOGIN_LOCK_MINUTES } from '@xiangqi/shared';
import { DomainException } from '../../common/domain.exception';
import { AccountClock } from './account-tokens';

const WINDOW = LOGIN_LOCK_MINUTES * 60_000;
type Entry = { failures: number[]; until: number };

@Injectable()
export class LoginRateLimiter {
  private readonly entries = new Map<string, Entry>();
  private active = 0;

  enter(keys: string[]): () => void {
    this.check(keys);
    if (this.active >= 64) this.reject(1);
    this.active++;
    return () => {
      this.active--;
    };
  }

  constructor(private readonly clock: AccountClock) {}

  check(keys: string[]): void {
    const now = this.clock.now().getTime();
    let until = 0;
    for (const [key, entry] of this.entries) {
      if (entry.until && entry.until <= now) this.entries.delete(key);
      else {
        entry.failures = entry.failures.filter((at) => at > now - WINDOW);
        if (!entry.until && !entry.failures.length) this.entries.delete(key);
      }
    }
    for (const key of keys) until = Math.max(until, this.entries.get(key)?.until ?? 0);
    if (until > now) this.reject(Math.ceil((until - now) / 1000));
  }

  failure(keys: string[]): void {
    this.check(keys);
    const now = this.clock.now().getTime();
    // Reject capacity pressure without evicting active attack history.
    if (this.entries.size + keys.filter((key) => !this.entries.has(key)).length > 20_000)
      this.reject(LOGIN_LOCK_MINUTES * 60);
    for (const key of keys) {
      const entry = this.entries.get(key) ?? { failures: [], until: 0 };
      entry.failures.push(now);
      if (entry.failures.length >= LOGIN_MAX_FAILURES) entry.until = now + WINDOW;
      this.entries.set(key, entry);
    }
    this.check(keys);
  }

  accepted(accountKey: string): () => void {
    const entry = this.entries.get(accountKey);
    const count = entry?.failures.length;
    // Clear only history observed at the success decision, preserving later failures.
    return () => {
      if (this.entries.get(accountKey) === entry && entry?.failures.length === count)
        this.success(accountKey);
    };
  }

  success(accountKey: string): void {
    // A token write may overlap later failures; never erase a newly activated lock.
    if (!this.entries.get(accountKey)?.until) this.entries.delete(accountKey);
  }

  private reject(retryAfterSeconds: number): never {
    throw new DomainException(ErrorCode.RATE_LIMITED, undefined, 429, { retryAfterSeconds });
  }
}
