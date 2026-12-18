import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from '../../bootstrap';
import { AccountLoginController } from './account-login.controller';
import { AccountLoginService } from './account-login.service';
import { AccountClock } from './account-tokens';
import { LoginRateLimiter } from './login-rate-limiter';

describe('SCRUM-202 HTTP retry deadline', () => {
  let app: INestApplication;
  let base: string;
  let now: number;
  let limiter: LoginRateLimiter;
  const email = 'player@example.test';
  const accountKey = `account:${email}`;
  const ipKey = 'ip:127.0.0.1';
  const login = vi.fn();

  beforeEach(async () => {
    vi.stubEnv('ACCOUNT_ORIGIN', 'https://example.test');
    vi.stubEnv('ACCOUNT_COOKIE_INSECURE_LOCAL', 'false');
    vi.stubEnv('TRUSTED_PROXY_CIDRS', '');
    now = 0;
    login.mockReset().mockImplementation(async () => ({
      account: { accountId: 'id', email, elo: 1200 },
      access: 'access',
      refresh: 'refresh',
      expiresAt: new Date(now + 900000),
      remember: false,
    }));
    const module = await Test.createTestingModule({
      controllers: [AccountLoginController],
      providers: [
        LoginRateLimiter,
        { provide: AccountClock, useValue: { now: () => new Date(now) } },
        { provide: AccountLoginService, useValue: { login } },
      ],
    }).compile();
    limiter = module.get(LoginRateLimiter);
    app = configureApp(module.createNestApplication());
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/auth/login`;
  });
  afterEach(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  function lock(key: string, at: number) {
    now = at;
    for (let i = 0; i < 4; i++) limiter.failure([key]);
    expect(() => limiter.failure([key])).toThrow('RATE_LIMITED');
  }
  const request = (
    body: unknown = { email: ` ${email.toUpperCase()} `, password: 'pw', remember: false },
  ) =>
    fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://example.test' },
      body: JSON.stringify(body),
    });

  it.each([
    [ipKey, accountKey, 900],
    [accountKey, ipKey, 900],
    [accountKey, null, 800],
    [ipKey, null, 800],
  ])('uses the latest active deadline (%s then %s)', async (first, second, seconds) => {
    lock(first as string, 0);
    if (second) lock(second as string, 100000);
    now = 100000;
    const failure = vi.spyOn(limiter, 'failure');
    for (const elapsed of [0, 1000]) {
      now = 100000 + elapsed;
      const response = await request();
      expect(response.status).toBe(429);
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(await response.json()).toEqual({
        code: 'RATE_LIMITED',
        message: 'RATE_LIMITED',
        requestId: expect.any(String),
        details: { retryAfterSeconds: Number(seconds) - elapsed / 1000 },
      });
    }
    expect(login).not.toHaveBeenCalled(); // The service owns DB lookup, Argon2 and token creation.
    expect(failure).not.toHaveBeenCalled();
    now = second ? 1000000 : 900000;
    expect((await request()).status).toBe(200);
    expect(login).toHaveBeenCalledWith(email, 'pw', false, '127.0.0.1');
  });

  it('uses only IP for invalid emails, preserving validation after exact expiry', async () => {
    lock(ipKey, 0);
    lock(accountKey, 100000);
    const check = vi.spyOn(limiter, 'check');
    const failure = vi.spyOn(limiter, 'failure');
    const body = { email: 'invalid', password: 'pw', remember: false };
    const response = await request(body);
    expect(response.status).toBe(429);
    expect((await response.json()).details.retryAfterSeconds).toBe(800);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(check).toHaveBeenCalledWith([ipKey]);
    expect(check.mock.calls.every(([keys]) => keys.every((key) => key.startsWith('ip:')))).toBe(
      true,
    );
    expect(failure).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();
    now = 900000;
    const invalid = await request(body);
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).details).toEqual({ field: 'email' });
    expect(failure).toHaveBeenCalledWith([ipKey]);
    now = 1000000;
    expect((await request()).status).toBe(200);
  });
});
