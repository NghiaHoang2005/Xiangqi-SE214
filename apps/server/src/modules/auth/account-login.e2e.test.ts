import { LoginRateLimiter } from './login-rate-limiter';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../app.module';
import { configureApp } from '../../bootstrap';
import { logOutput } from '../../common/structured-logger';
import { PrismaService } from '../../database/prisma.service';
import { hasTestDb, resetTestDatabase, TEST_DATABASE_URL } from '../../test/test-db';
import { AccountLoginService, refreshHash } from './account-login.service';
import { ACCESS_COOKIE, REFRESH_COOKIE, AccountClock } from './account-tokens';

describe.skipIf(!hasTestDb)('SCRUM-201 account HTTP and PostgreSQL rotation', () => {
  let app: INestApplication;
  let db: PrismaService;
  let service: AccountLoginService;
  let base: string;
  let time = new Date('2026-12-17T00:00:00Z');
  const original = { ...process.env };
  const origin = 'https://xiangqi.example.test';
  const password = 'Correct-password-123';
  let email: string;

  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.ACCOUNT_TOKEN_SECRET = 'test-only-secret-with-at-least-32-bytes';
    process.env.ACCOUNT_ORIGIN = origin;
    process.env.ACCOUNT_COOKIE_INSECURE_LOCAL = 'false';
    // The loopback test ingress represents the trusted proxy for the fixed client fixtures.
    process.env.TRUSTED_PROXY_CIDRS = '127.0.0.1/32';
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AccountClock)
      .useValue({ now: () => new Date(time) })
      .compile();
    app = configureApp(module.createNestApplication());
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api`;
    db = app.get(PrismaService);
    service = app.get(AccountLoginService);
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    for (const name of [
      'DATABASE_URL',
      'ACCOUNT_TOKEN_SECRET',
      'ACCOUNT_ORIGIN',
      'ACCOUNT_COOKIE_INSECURE_LOCAL',
      'TRUSTED_PROXY_CIDRS',
      'NODE_ENV',
    ]) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  });

  function request(path: string, body?: unknown, cookie = '', extra: Record<string, string> = {}) {
    return fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        cookie,
        'x-request-id': 'scrum201_test',
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  const cookies = (r: Response) =>
    r.headers
      .getSetCookie()
      .filter((c) => !c.includes('Expires=Thu, 01 Jan 1970'))
      .map((c) => c.split(';')[0])
      .join('; ');
  const refresh = (r: Response) =>
    cookies(r)
      .split('; ')
      .find((c) => c.startsWith(`${REFRESH_COOKIE}=`))!
      .slice(REFRESH_COOKIE.length + 1);
  const login = (remember = true) => request('/auth/login', { email, password, remember });
  const rotate = (raw: string) => request('/auth/refresh', {}, `${REFRESH_COOKIE}=${raw}`);

  beforeEach(async () => {
    time = new Date(time.getTime() + 1800000);
    app.get(LoginRateLimiter).check([]);
    email = `${randomUUID()}@example.test`;
    const r = await request('/auth/register', { email: ` ${email.toUpperCase()} `, password });
    expect(r.status).toBe(201);
  });

  describe('SCRUM-204 login quotas over HTTP', () => {
    const firstClient = '198.51.100.10';
    const secondClient = '203.0.113.10';
    const windowMs = 15 * 60 * 1000;

    function advanceClock(elapsedMs: number) {
      time = new Date(time.getTime() + elapsedMs);
    }

    function loginFrom(clientIp: string, targetEmail: string, inputPassword = 'wrong-password') {
      return request(
        '/auth/login',
        { email: targetEmail, password: inputPassword, remember: false },
        '',
        { 'x-forwarded-for': clientIp },
      );
    }

    async function expectDenied(response: Response) {
      expect(response.status).toBe(401);
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(await response.json()).toEqual({
        code: 'ACCESS_DENIED',
        message: 'ACCESS_DENIED',
        requestId: 'scrum201_test',
      });
    }

    async function expectLocked(response: Response, retryAfterSeconds = 900) {
      expect(response.status).toBe(429);
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(await response.json()).toEqual({
        code: 'RATE_LIMITED',
        message: 'RATE_LIMITED',
        requestId: 'scrum201_test',
        details: { retryAfterSeconds },
      });
    }

    it('locks a normalized account across client IPs until the fixed deadline', async () => {
      const before = await db.authToken.count();
      const variant = ` ${email.toUpperCase()} `;
      for (const clientIp of [firstClient, secondClient]) {
        await expectDenied(await loginFrom(clientIp, email));
        await expectDenied(await loginFrom(clientIp, variant));
      }
      await expectLocked(await loginFrom(firstClient, variant));

      advanceClock(windowMs - 1);
      await expectLocked(await login(), 1);
      expect(await db.authToken.count()).toBe(before);

      advanceClock(1);
      expect((await login()).status).toBe(200);
    });

    it('locks a shared client IP at five failures across different accounts', async () => {
      const otherEmail = `${randomUUID()}@example.test`;
      expect((await request('/auth/register', { email: otherEmail, password })).status).toBe(201);
      for (const targetEmail of [email, otherEmail, email, otherEmail]) {
        await expectDenied(await loginFrom(firstClient, targetEmail));
      }
      await expectLocked(await loginFrom(firstClient, otherEmail));
      await expectLocked(await loginFrom(firstClient, email, password));
      expect((await loginFrom(secondClient, email, password)).status).toBe(200);

      advanceClock(windowMs);
      expect((await loginFrom(firstClient, email, password)).status).toBe(200);
    });

    it('drops failures at the rolling window boundary and retains newer failures', async () => {
      await expectDenied(await loginFrom(firstClient, email));
      advanceClock(1_000);
      for (let attempt = 0; attempt < 3; attempt++) {
        await expectDenied(await loginFrom(firstClient, email));
      }

      advanceClock(windowMs - 1_000);
      await expectDenied(await loginFrom(firstClient, email));
      await expectLocked(await loginFrom(firstClient, email));
    });

    it('clears the account counter after success and retains the shared IP counter', async () => {
      for (let attempt = 0; attempt < 4; attempt++) {
        await expectDenied(await loginFrom(firstClient, email));
      }
      expect((await loginFrom(firstClient, email, password)).status).toBe(200);

      await expectDenied(await loginFrom(secondClient, email));
      await expectLocked(await loginFrom(firstClient, 'unregistered@example.test'));
    });

    it('returns the same credential and lock errors for known and unknown emails', async () => {
      const unknownEmail = 'unregistered@example.test';
      for (let attempt = 0; attempt < 4; attempt++) {
        await expectDenied(await loginFrom(firstClient, email));
        await expectDenied(await loginFrom(secondClient, unknownEmail));
      }
      await expectLocked(await loginFrom(firstClient, email));
      await expectLocked(await loginFrom(secondClient, unknownEmail));
    });
  });

  it('logs in a real registered account, normalizes email and exposes only AccountView', async () => {
    const r = await request('/auth/login', {
      email: ` ${email.toUpperCase()} `,
      password,
      remember: true,
    });
    expect(r.status).toBe(200);
    const account = await r.json();
    expect(account).toEqual({ accountId: expect.any(String), email, elo: 1200 });
    expect(r.headers.get('cache-control')).toBe('no-store');
    const headers = r.headers.getSetCookie();
    expect(headers).toHaveLength(3);
    for (const header of headers) {
      expect(header).toContain('; Secure');
      expect(header).toContain('; HttpOnly');
      expect(header).toContain('; SameSite=Strict');
    }
    expect(headers.find((c) => c.startsWith(ACCESS_COOKIE) && c.includes('Max-Age=900'))).toContain(
      '; Path=/;',
    );
    expect(headers.find((c) => c.startsWith(REFRESH_COOKIE))).toContain('; Path=/api/auth');
    expect(headers.find((c) => c.startsWith(REFRESH_COOKIE))).toContain('Max-Age=2592000');
    const row = await db.authToken.findUniqueOrThrow({
      where: { tokenHash: refreshHash(refresh(r)) },
    });
    expect(row.expiresAt.getTime() - time.getTime()).toBe(30 * 86400000);
    expect(JSON.stringify(row)).not.toContain(refresh(r));
    const me = await request('/auth/me', undefined, cookies(r));
    expect(await me.json()).toEqual(account);
    time = new Date(time.getTime() + 900000);
    expect(await (await request('/auth/me', undefined, cookies(r))).json()).toBeNull();
  });

  it('restores expired access through Refresh and verifies the replacement cookie through Me', async () => {
    const signedIn = await login();
    const account = await signedIn.json();
    const old = refresh(signedIn);
    time = new Date(time.getTime() + 900000);
    const expired = await request('/auth/me', undefined, cookies(signedIn));
    expect(await expired.json()).toBeNull();
    const before = await db.authToken.findUniqueOrThrow({ where: { tokenHash: refreshHash(old) } });
    const renewed = await rotate(old);
    expect(renewed.status).toBe(200);
    expect(await renewed.json()).toEqual(account);
    expect(refresh(renewed)).not.toBe(old);
    expect(renewed.headers.getSetCookie()).toHaveLength(3);
    expect(await (await request('/auth/me', undefined, cookies(renewed))).json()).toEqual(account);
    expect(
      (await db.authToken.findUniqueOrThrow({ where: { tokenId: before.tokenId } })).revokedAt,
    ).not.toBeNull();
    expect(
      await db.authToken.count({ where: { familyId: before.familyId, revokedAt: null } }),
    ).toBe(1);
  });

  it('uses an identical error contract for wrong password and unknown email', async () => {
    const a = await request('/auth/login', { email, password: 'wrong-password', remember: false });
    const b = await request('/auth/login', {
      email: 'unknown@example.test',
      password: 'wrong-password',
      remember: false,
    });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(await a.json()).toEqual(await b.json());
    expect(a.headers.get('set-cookie')).toBeNull();
    for (const target of [email, 'unknown@example.test']) {
      const empty = await request('/auth/login', { email: target, password: '', remember: false });
      expect(empty.status).toBe(401);
      expect(await empty.json()).toEqual({
        code: 'ACCESS_DENIED',
        message: 'ACCESS_DENIED',
        requestId: 'scrum201_test',
      });
    }
  });

  it('preserves register validation and duplicate detection', async () => {
    expect((await request('/auth/register', { email: email.toUpperCase(), password })).status).toBe(
      409,
    );
    expect((await request('/auth/register', { email: 'bad', password })).status).toBe(400);
    expect(
      (await request('/auth/register', { email: 'valid@example.test', password: 'short' })).status,
    ).toBe(400);
    expect((await request('/auth/login', { email: 'bad', password, remember: false })).status).toBe(
      400,
    );
    expect((await request('/auth/login', { email, password, remember: 'yes' })).status).toBe(400);
  });

  it('keeps session cookies across rotation and caps remembered expiry at the original family deadline', async () => {
    const session = await login(false);
    expect(session.headers.getSetCookie().find((c) => c.startsWith(REFRESH_COOKIE))).not.toMatch(
      /Max-Age|Expires/,
    );
    const s = await rotate(refresh(session));
    expect(s.status).toBe(200);
    expect(s.headers.getSetCookie().find((c) => c.startsWith(REFRESH_COOKIE))).not.toMatch(
      /Max-Age|Expires/,
    );
    const r = await login();
    const first = await db.authToken.findUniqueOrThrow({
      where: { tokenHash: refreshHash(refresh(r)) },
    });
    time = new Date(time.getTime() + 86400000);
    const next = await rotate(refresh(r));
    expect(next.status).toBe(200);
    expect(next.headers.getSetCookie().find((c) => c.startsWith(REFRESH_COOKIE))).toContain(
      'Max-Age=2505600',
    );
    const row = await db.authToken.findUniqueOrThrow({
      where: { tokenHash: refreshHash(refresh(next)) },
    });
    expect(row.expiresAt).toEqual(first.expiresAt);
    expect((await rotate(refresh(next))).status).toBe(200);
  });

  it('commits whole-family revocation on reuse, including a lost-response retry', async () => {
    const r = await login();
    const raw = refresh(r);
    const next = await rotate(raw); // Treat this committed response as lost by the client.
    expect(next.status).toBe(200);
    const replay = await rotate(raw);
    expect(replay.status).toBe(401);
    expect(replay.headers.getSetCookie()).toHaveLength(3);
    expect(replay.headers.getSetCookie().every((c) => c.includes('Expires=Thu, 01 Jan 1970'))).toBe(
      true,
    );
    expect((await rotate(refresh(next))).status).toBe(401);
    const row = await db.authToken.findUniqueOrThrow({ where: { tokenHash: refreshHash(raw) } });
    expect(await db.authToken.count({ where: { familyId: row.familyId, revokedAt: null } })).toBe(
      0,
    );
    expect(await db.authToken.count({ where: { familyId: row.familyId } })).toBe(2);
    const separate = await login();
    expect((await rotate(refresh(separate))).status).toBe(200);
  });

  it('serializes simultaneous refresh and leaves no usable branch after reuse', async () => {
    const r = await login();
    const raw = refresh(r);
    const results = await Promise.all([rotate(raw), rotate(raw), rotate(raw)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401, 401]);
    const success = results.find((r) => r.status === 200)!;
    expect((await rotate(refresh(success))).status).toBe(401);
    const row = await db.authToken.findUniqueOrThrow({ where: { tokenHash: refreshHash(raw) } });
    expect(await db.authToken.count({ where: { familyId: row.familyId } })).toBe(2);
    expect(await db.authToken.count({ where: { familyId: row.familyId, revokedAt: null } })).toBe(
      0,
    );
  });

  it('serializes reuse against rotation of a different member of the same family', async () => {
    const first = await login();
    const old = refresh(first);
    const current = await rotate(old);
    await Promise.all([rotate(old), rotate(refresh(current))]);
    const row = await db.authToken.findUniqueOrThrow({ where: { tokenHash: refreshHash(old) } });
    expect(await db.authToken.count({ where: { familyId: row.familyId, revokedAt: null } })).toBe(
      0,
    );
  });

  it('supports explicit local cookies and rejects insecure production configuration', async () => {
    const previousOrigin = process.env.ACCOUNT_ORIGIN;
    const previousMode = process.env.NODE_ENV;
    process.env.ACCOUNT_COOKIE_INSECURE_LOCAL = 'true';
    process.env.ACCOUNT_ORIGIN = 'http://localhost:5173';
    process.env.NODE_ENV = 'development';
    try {
      const local = () =>
        request('/auth/login', { email, password, remember: true }, '', {
          origin: 'http://localhost:5173',
        });
      const result = await local();
      expect(result.status).toBe(200);
      expect(
        result.headers
          .getSetCookie()
          .every((c) => c.includes('HttpOnly') && !c.includes('; Secure')),
      ).toBe(true);
      process.env.NODE_ENV = 'production';
      expect((await local()).status).toBe(500);
      process.env.NODE_ENV = 'development';
      process.env.ACCOUNT_ORIGIN = 'http://external.example';
      expect((await local()).status).toBe(500);
    } finally {
      process.env.ACCOUNT_ORIGIN = previousOrigin;
      process.env.ACCOUNT_COOKIE_INSECURE_LOCAL = 'false';
      if (previousMode === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousMode;
    }
  });

  it('keeps credentials and token material out of HTTP error logs', async () => {
    const r = await login();
    const raw = refresh(r);
    const output = vi.spyOn(logOutput, 'write').mockImplementation(() => {});
    try {
      await request('/auth/login', { email, password: 'sensitive-wrong-password', remember: true });
      await rotate(raw);
      await rotate(raw);
      const logs = output.mock.calls.map(([line]) => line).join('');
      expect(logs).toContain('scrum201_test');
      for (const sensitive of [
        email,
        password,
        'sensitive-wrong-password',
        raw,
        refreshHash(raw),
        cookies(r),
        process.env.ACCOUNT_TOKEN_SECRET!,
      ]) {
        expect(logs).not.toContain(sensitive);
      }
    } finally {
      output.mockRestore();
    }
  });

  it('rejects expired, malformed, unknown and revoked tokens without issuing new ones', async () => {
    const r = await login();
    const raw = refresh(r);
    time = new Date(time.getTime() + 30 * 86400000);
    const count = await db.authToken.count();
    for (const token of [raw, 'bad', '', `p.${'a'.repeat(43)}`, raw.replace('p.', 's.')]) {
      expect((await rotate(token)).status).toBe(401);
    }
    expect(await db.authToken.count()).toBe(count);
    time = new Date('2026-12-17T00:00:00Z');
    await db.authToken.update({
      where: { tokenHash: refreshHash(raw) },
      data: { revokedAt: time },
    });
    expect((await rotate(raw)).status).toBe(401);
    expect(await db.authToken.count()).toBe(count);
  });

  it('rolls back consumption when successor insertion fails, without retrying', async () => {
    const r = await login();
    const raw = refresh(r);
    const row = await db.authToken.findUniqueOrThrow({ where: { tokenHash: refreshHash(raw) } });
    // A real PostgreSQL trigger fails only the successor insert in this family.
    await db.$executeRawUnsafe(
      `CREATE FUNCTION scrum201_fail_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.family_id = '${row.familyId}'::uuid THEN RAISE EXCEPTION 'test insertion failure'; END IF; RETURN NEW; END $$`,
    );
    await db.$executeRawUnsafe(
      'CREATE TRIGGER scrum201_fail BEFORE INSERT ON auth_token FOR EACH ROW EXECUTE FUNCTION scrum201_fail_insert()',
    );
    try {
      const r = await rotate(raw);
      expect(r.status).toBe(500);
      expect(r.headers.get('set-cookie')).toBeNull();
      expect(await r.json()).toEqual({
        code: 'INTERNAL_ERROR',
        message: 'Internal error',
        requestId: 'scrum201_test',
      });
      expect(
        (await db.authToken.findUniqueOrThrow({ where: { tokenId: row.tokenId } })).revokedAt,
      ).toBeNull();
      expect(await db.authToken.count({ where: { familyId: row.familyId } })).toBe(1);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER scrum201_fail ON auth_token');
      await db.$executeRawUnsafe('DROP FUNCTION scrum201_fail_insert()');
    }
    expect((await rotate(raw)).status).toBe(200);
  });

  it('does not blindly retry when the transaction commits but its result is lost', async () => {
    const r = await login();
    const raw = refresh(r);
    const transaction = db.$transaction.bind(db);
    const spy = vi.spyOn(db, '$transaction').mockImplementationOnce(async (callback: unknown) => {
      await transaction(callback as Parameters<typeof transaction>[0]);
      throw new Error('simulated connection loss after commit');
    });
    try {
      await expect(service.refresh(raw)).rejects.toThrow('simulated connection loss');
    } finally {
      spy.mockRestore();
    }
    const row = await db.authToken.findUniqueOrThrow({ where: { tokenHash: refreshHash(raw) } });
    expect(await db.authToken.count({ where: { familyId: row.familyId } })).toBe(2);
    expect((await rotate(raw)).status).toBe(401);
    expect(await db.authToken.count({ where: { familyId: row.familyId, revokedAt: null } })).toBe(
      0,
    );
  });

  it('rejects cross-origin and missing-origin requests before touching tokens', async () => {
    const r = await login();
    const raw = refresh(r);
    const row = await db.authToken.findUniqueOrThrow({ where: { tokenHash: refreshHash(raw) } });
    const rejectedHeaders: Record<string, string>[] = [
      { origin: 'https://evil.test' },
      { origin: '' },
      { 'sec-fetch-site': 'cross-site' },
      { 'content-type': 'text/plain' },
    ];
    for (const extra of rejectedHeaders) {
      const rejected = await request('/auth/refresh', {}, `${REFRESH_COOKIE}=${raw}`, extra);
      expect(rejected.status).toBe(403);
      expect(rejected.headers.get('set-cookie')).toBeNull();
    }
    expect(
      (await db.authToken.findUniqueOrThrow({ where: { tokenId: row.tokenId } })).revokedAt,
    ).toBeNull();
    expect(
      (
        await request('/auth/login', { email, password, remember: true }, '', {
          origin: 'https://evil.test',
        })
      ).status,
    ).toBe(403);
  });

  it('fails safely for missing secrets before consuming refresh tokens', async () => {
    const r = await login();
    const raw = refresh(r);
    const secret = process.env.ACCOUNT_TOKEN_SECRET;
    delete process.env.ACCOUNT_TOKEN_SECRET;
    try {
      const failed = await rotate(raw);
      expect(failed.status).toBe(500);
      expect(failed.headers.get('set-cookie')).toBeNull();
      expect(JSON.stringify(await failed.json())).not.toContain(secret);
      expect((await login()).status).toBe(500);
    } finally {
      process.env.ACCOUNT_TOKEN_SECRET = secret;
    }
    expect((await rotate(raw)).status).toBe(200);
  });

  it('keeps guest cookies separate on login and invalid refresh', async () => {
    const guest = await request('/guest-session', { nickname: 'Guest' });
    expect(guest.status).toBe(201);
    const guestCookie = cookies(guest);
    const r = await request('/auth/login', { email, password, remember: true }, guestCookie);
    expect(r.headers.getSetCookie().every((c) => c.startsWith('xq_account_'))).toBe(true);
    const failed = await request('/auth/refresh', {}, guestCookie);
    expect(failed.status).toBe(401);
    expect(failed.headers.getSetCookie().every((c) => c.startsWith('xq_account_'))).toBe(true);
    expect((await request('/guest-session/me', undefined, guestCookie)).status).toBe(200);
  });
});
