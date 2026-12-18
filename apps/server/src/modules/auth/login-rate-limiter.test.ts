import { describe, it, expect } from 'vitest';
import { LoginRateLimiter } from './login-rate-limiter';

describe('login quotas', () => {
  it('combines independent keys, preserves deadline and expires exactly', () => {
    let now = 0;
    const limiter = new LoginRateLimiter({ now: () => new Date(now) });
    for (let i = 0; i < 4; i++) limiter.failure([`account:${i}`, 'ip:a']);
    expect(() => limiter.failure(['account:other', 'ip:a'])).toThrow('RATE_LIMITED');
    now = 899999;
    expect(() => limiter.check(['ip:a'])).toThrow('RATE_LIMITED');
    now = 900000;
    expect(() => limiter.check(['ip:a'])).not.toThrow();
  });
  it('success clears only account history and excludes the exact rolling boundary', () => {
    let now = 0;
    const limiter = new LoginRateLimiter({ now: () => new Date(now) });
    limiter.failure(['account:a', 'ip:a']);
    limiter.success('account:a');
    for (let i = 0; i < 3; i++) limiter.failure(['ip:a']);
    expect(() => limiter.failure(['ip:a'])).toThrow();
    now = 900000;
    for (let i = 0; i < 4; i++) limiter.failure(['account:a']);
    now += 900000;
    expect(() => limiter.failure(['account:a'])).not.toThrow();
  });
});

it('shares account across IPs and retains IP history across successful accounts', () => {
  const limiter = new LoginRateLimiter({ now: () => new Date(0) });
  for (let i = 0; i < 4; i++) limiter.failure(['account:a', `ip:${i}`]);
  expect(() => limiter.failure(['account:a', 'ip:last'])).toThrow();
  expect(() => limiter.check(['account:b', 'ip:other'])).not.toThrow();
  expect(() => limiter.check(['account:a', 'ip:other'])).toThrow();
  for (let i = 0; i < 4; i++) {
    limiter.failure([`account:b${i}`, 'ip:shared']);
    limiter.success(`account:b${i}`);
  }
  expect(() => limiter.failure(['account:fresh', 'ip:shared'])).toThrow();
});

it('cleans expired entries and uses the later of two active deadlines', () => {
  let now = 0;
  const limiter = new LoginRateLimiter({ now: () => new Date(now) });
  for (let i = 0; i < 4; i++) limiter.failure(['account:a']);
  expect(() => limiter.failure(['account:a'])).toThrow();
  now = 10000;
  for (let i = 0; i < 4; i++) limiter.failure(['ip:a']);
  expect(() => limiter.failure(['ip:a'])).toThrow();
  try {
    limiter.check(['account:a', 'ip:a']);
  } catch (error) {
    expect(error).toMatchObject({ details: { retryAfterSeconds: 900 } });
  }
  now = 910000;
  limiter.check([]);
  expect((limiter as unknown as { entries: Map<string, unknown> }).entries.size).toBe(0);
});

it('does not clear a lock activated while a successful token write was pending', () => {
  const limiter = new LoginRateLimiter({ now: () => new Date(0) });
  for (let i = 0; i < 4; i++) limiter.failure(['account:a']);
  expect(() => limiter.failure(['account:a'])).toThrow();
  limiter.success('account:a');
  expect(() => limiter.check(['account:a'])).toThrow();
});

it('preserves failures arriving after the successful verification decision', () => {
  const limiter = new LoginRateLimiter({ now: () => new Date(0) });
  limiter.failure(['account:a']);
  const commit = limiter.accepted('account:a');
  limiter.failure(['account:a']);
  commit();
  limiter.failure(['account:a']);
  limiter.failure(['account:a']);
  expect(() => limiter.failure(['account:a'])).toThrow();
});
