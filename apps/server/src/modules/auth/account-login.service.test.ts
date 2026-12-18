import { describe, it, expect, vi } from 'vitest';
import { AccountLoginService } from './account-login.service';
import { LoginRateLimiter } from './login-rate-limiter';
import type { PrismaService } from '../../database/prisma.service';
import type { AccountTokens } from './account-tokens';
const verify = vi.hoisted(() => vi.fn());
vi.mock('hash-wasm', () => ({ argon2Verify: verify }));

function fixture() {
  const clock = { now: () => new Date(0) };
  const limiter = new LoginRateLimiter(clock);
  const db = {
    account: {
      findUnique: vi.fn().mockResolvedValue({
        accountId: 'a',
        emailNormalized: 'a@b.test',
        elo: 1200,
        passwordHash: 'hash',
      }),
    },
    authToken: { create: vi.fn().mockResolvedValue({}) },
  };
  const tokens = { sign: vi.fn().mockReturnValue('access') };
  return {
    limiter,
    db,
    tokens,
    service: new AccountLoginService(
      db as unknown as PrismaService,
      tokens as unknown as AccountTokens,
      clock,
      limiter,
    ),
  };
}

describe('login concurrency', () => {
  it('rejects an already verifying correct password when failures lock its account', async () => {
    const f = fixture();
    let finish!: (v: boolean) => void;
    verify.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const correct = f.service.login('a@b.test', 'correct', false, 'one');
    await vi.waitFor(() => expect(finish).toBeDefined());
    verify.mockResolvedValue(false);
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => f.service.login('a@b.test', 'bad', false, String(i))),
    );
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    finish(true);
    await expect(correct).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(f.db.authToken.create).not.toHaveBeenCalled();
    expect(f.tokens.sign).not.toHaveBeenCalled();
  });

  it('does not count infrastructure failures and releases admission slots', async () => {
    const f = fixture();
    f.db.account.findUnique.mockRejectedValue(new Error('database unavailable'));
    for (let i = 0; i < 70; i++)
      await expect(f.service.login('a@b.test', 'pw', false, 'one')).rejects.toThrow(
        'database unavailable',
      );
    expect(() => f.limiter.check(['account:a@b.test', 'ip:one'])).not.toThrow();
  });

  it('bounds in-flight work without a queue', () => {
    const f = fixture();
    const releases = Array.from({ length: 64 }, () => f.limiter.enter([]));
    expect(() => f.limiter.enter([])).toThrow('RATE_LIMITED');
    releases.forEach((release) => release());
    expect(() => f.limiter.enter([])()).not.toThrow();
  });
});

it('counts unknown emails exactly like wrong passwords and blocks before lookup', async () => {
  const f = fixture();
  f.db.account.findUnique.mockResolvedValue(null);
  verify.mockResolvedValue(false);
  for (let i = 0; i < 4; i++)
    await expect(f.service.login('missing@b.test', 'pw', false, 'one')).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
  await expect(f.service.login('missing@b.test', 'pw', false, 'one')).rejects.toMatchObject({
    code: 'RATE_LIMITED',
  });
  const calls = f.db.account.findUnique.mock.calls.length;
  await expect(f.service.login('other@b.test', 'correct', false, 'one')).rejects.toMatchObject({
    code: 'RATE_LIMITED',
  });
  expect(f.db.account.findUnique).toHaveBeenCalledTimes(calls);
});

it('preserves counters when signing or token persistence fails', async () => {
  const f = fixture();
  for (let i = 0; i < 4; i++) f.limiter.failure(['account:a@b.test', 'ip:one']);
  verify.mockResolvedValue(true);
  f.tokens.sign.mockImplementationOnce(() => {
    throw new Error('signing');
  });
  await expect(f.service.login('a@b.test', 'pw', false, 'one')).rejects.toThrow('signing');
  f.db.authToken.create.mockRejectedValueOnce(new Error('database'));
  await expect(f.service.login('a@b.test', 'pw', false, 'one')).rejects.toThrow('database');
  expect(() => f.limiter.check(['account:a@b.test', 'ip:one'])).not.toThrow();
  expect(() => f.limiter.failure(['account:a@b.test', 'ip:one'])).toThrow('RATE_LIMITED');
});
