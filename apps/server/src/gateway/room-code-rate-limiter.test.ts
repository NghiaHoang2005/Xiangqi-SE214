import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RoomCodeRateLimiter } from './room-code-rate-limiter';
import { normalizePeerIp } from './client-ip';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => vi.useRealTimers());

it('uses a rolling window with an exact 60-second boundary', () => {
  const limiter = new RoomCodeRateLimiter();
  limiter.consume('192.0.2.1');
  vi.setSystemTime(59_999);
  for (let i = 0; i < 9; i++) limiter.consume('192.0.2.1');
  vi.setSystemTime(60_000);
  expect(() => limiter.consume('192.0.2.1')).not.toThrow();
  expect(() => limiter.consume('192.0.2.1')).toThrow(
    expect.objectContaining({ code: 'RATE_LIMITED' }),
  );
});

it('does not permit a burst across adjacent minute buckets', () => {
  const limiter = new RoomCodeRateLimiter();
  vi.setSystemTime(59_999);
  for (let i = 0; i < 10; i++) limiter.consume('192.0.2.1');
  vi.setSystemTime(60_000);
  expect(() => limiter.consume('192.0.2.1')).toThrow();
});

it('blocks for exactly 15 minutes without extension and resets quota on expiry', () => {
  const limiter = new RoomCodeRateLimiter();
  for (let i = 0; i < 10; i++) limiter.consume('192.0.2.1');
  expect(() => limiter.consume('192.0.2.1')).toThrow(
    expect.objectContaining({ details: { retryAfterMs: 900_000 } }),
  );
  vi.setSystemTime(899_999);
  expect(() => limiter.consume('192.0.2.1')).toThrow(
    expect.objectContaining({ details: { retryAfterMs: 1 } }),
  );
  vi.setSystemTime(900_000);
  for (let i = 0; i < 10; i++) expect(() => limiter.consume('192.0.2.1')).not.toThrow();
  expect(() => limiter.consume('192.0.2.1')).toThrow();
});

it('cleans idle and expired blocked entries without deleting active blocks', () => {
  const limiter = new RoomCodeRateLimiter();
  limiter.consume('192.0.2.2');
  for (let i = 0; i < 10; i++) limiter.consume('192.0.2.1');
  expect(() => limiter.consume('192.0.2.1')).toThrow();
  vi.setSystemTime(60_000);
  limiter.cleanup();
  expect(limiter['entries'].size).toBe(1);
  expect(() => limiter.consume('192.0.2.1')).toThrow();
  vi.setSystemTime(900_000);
  limiter.cleanup();
  expect(limiter['entries'].size).toBe(0);
});

it('canonicalizes IPv4-mapped and equivalent IPv6 addresses', () => {
  expect(normalizePeerIp('::ffff:192.0.2.1')).toBe('192.0.2.1');
  expect(normalizePeerIp('0:0:0:0:0:ffff:c000:201')).toBe('192.0.2.1');
  expect(normalizePeerIp('2001:0db8:0:0:0:0:0:1')).toBe(normalizePeerIp('2001:db8::1'));
  expect(normalizePeerIp(undefined)).toBe('unknown-peer');
  expect(normalizePeerIp('fe80::1%eth0')).toBe('fe80::1');
});
