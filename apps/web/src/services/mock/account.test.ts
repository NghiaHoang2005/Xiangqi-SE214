import {
  INITIAL_ELO,
  LOGIN_LOCK_MINUTES,
  LOGIN_MAX_FAILURES,
  PASSWORD_RESET_TOKEN_TTL_MINUTES,
} from '@xiangqi/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { createMockAccountService, MOCK_ACCOUNTS_KEY } from './account';
import { createMemoryStorage } from './util';

let storage = createMemoryStorage();
let session = createMemoryStorage();
let t = Date.parse('2026-12-09T12:00:00Z');
const service = () =>
  createMockAccountService({ storage, sessionStorage: session, latencyMs: 0, now: () => t });
const PASSWORD = 'a'.repeat(15);

beforeEach(() => {
  storage = createMemoryStorage();
  session = createMemoryStorage();
  t = Date.parse('2026-12-09T12:00:00Z');
});

describe('mock accounts (US-38, US-39)', () => {
  it('registers with email + password, starts at Elo 1200 and never stores the password', async () => {
    const account = await service().register({ email: ' Ky.Thu@Gmail.com ', password: PASSWORD });
    expect(account).toMatchObject({ email: 'ky.thu@gmail.com', elo: INITIAL_ELO });
    expect(storage.getItem(MOCK_ACCOUNTS_KEY)).not.toContain(PASSWORD);
  });

  it('rejects a taken email, a bad email and a short password', async () => {
    const s = service();
    await s.register({ email: 'a@b.vn', password: PASSWORD });
    await expect(s.register({ email: 'A@B.vn', password: PASSWORD })).rejects.toMatchObject({
      error: { code: 'VALIDATION_FAILED', details: { field: 'email', reason: 'EMAIL_TAKEN' } },
    });
    await expect(s.register({ email: 'not-an-email', password: PASSWORD })).rejects.toMatchObject({
      error: { details: { field: 'email' } },
    });
    await expect(s.register({ email: 'c@d.vn', password: '1'.repeat(11) })).rejects.toMatchObject({
      error: { details: { field: 'password' } },
    });
  });

  it('logs in, and answers the same for an unknown email and a wrong password', async () => {
    const s = service();
    await s.register({ email: 'a@b.vn', password: PASSWORD });
    expect((await s.login({ email: 'A@b.vn', password: PASSWORD, remember: true })).email).toBe(
      'a@b.vn',
    );
    const wrong = await s
      .login({ email: 'a@b.vn', password: 'b'.repeat(16), remember: false })
      .then(
        () => null,
        (e: { error: { code: string; message: string } }) => e.error,
      );
    const unknown = await s
      .login({ email: 'nobody@b.vn', password: 'b'.repeat(16), remember: false })
      .then(
        () => null,
        (e: { error: { code: string; message: string } }) => e.error,
      );
    expect(wrong).toMatchObject({ code: 'ACCESS_DENIED' });
    expect({ code: unknown?.code, message: unknown?.message }).toEqual({
      code: wrong?.code,
      message: wrong?.message,
    });
  });

  it('locks for 15 minutes after 5 wrong logins, even with the right password', async () => {
    const s = service();
    await s.register({ email: 'a@b.vn', password: PASSWORD });
    const tryWrong = () => s.login({ email: 'a@b.vn', password: 'x'.repeat(12), remember: false });
    for (let i = 1; i < LOGIN_MAX_FAILURES; i++) {
      await expect(tryWrong()).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    }
    await expect(tryWrong()).rejects.toMatchObject({
      error: { code: 'RATE_LIMITED', details: { retryAfterSeconds: LOGIN_LOCK_MINUTES * 60 } },
    });
    t += 60_000;
    await expect(
      s.login({ email: 'a@b.vn', password: PASSWORD, remember: false }),
    ).rejects.toMatchObject({
      error: {
        code: 'RATE_LIMITED',
        details: { retryAfterSeconds: (LOGIN_LOCK_MINUTES - 1) * 60 },
      },
    });
    t += LOGIN_LOCK_MINUTES * 60_000;
    expect((await s.login({ email: 'a@b.vn', password: PASSWORD, remember: false })).email).toBe(
      'a@b.vn',
    );
  });

  it('does not lock unrelated accounts after failures from a shared IP', async () => {
    const s = service();
    await s.register({ email: 'first@b.vn', password: PASSWORD });
    await s.register({ email: 'second@b.vn', password: PASSWORD });

    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) {
      await expect(
        s.login({ email: 'first@b.vn', password: 'x'.repeat(12), remember: false }),
      ).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
      await expect(
        s.login({ email: 'second@b.vn', password: 'x'.repeat(12), remember: false }),
      ).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    }

    await expect(
      s.login({ email: 'first@b.vn', password: PASSWORD, remember: false }),
    ).resolves.toMatchObject({ email: 'first@b.vn' });
    await expect(
      s.login({ email: 'second@b.vn', password: PASSWORD, remember: false }),
    ).resolves.toMatchObject({ email: 'second@b.vn' });
  });

  it('forgets old failures outside the 15-minute window', async () => {
    const s = service();
    await s.register({ email: 'a@b.vn', password: PASSWORD });
    for (let i = 1; i < LOGIN_MAX_FAILURES; i++) {
      await s.login({ email: 'a@b.vn', password: 'x'.repeat(12), remember: false }).catch(() => {});
    }
    t += LOGIN_LOCK_MINUTES * 60_000 + 1;
    await expect(
      s.login({ email: 'a@b.vn', password: 'x'.repeat(12), remember: false }),
    ).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  });

  it('accepts a password reset request without saying whether the email exists', async () => {
    await expect(service().requestPasswordReset({ email: 'nobody@b.vn' })).resolves.toBeUndefined();
    await expect(service().requestPasswordReset({ email: 'bad' })).rejects.toMatchObject({
      error: { code: 'VALIDATION_FAILED' },
    });
  });

  it('keeps the login 30 days with remember, only for the browser session without', async () => {
    const s = service();
    await s.register({ email: 'a@b.vn', password: PASSWORD });
    expect(await s.me()).toBeNull();

    await s.login({ email: 'a@b.vn', password: PASSWORD, remember: false });
    expect((await s.me())?.email).toBe('a@b.vn');
    session = createMemoryStorage(); // browser closed
    expect(await service().me()).toBeNull();

    await service().login({ email: 'a@b.vn', password: PASSWORD, remember: true });
    session = createMemoryStorage();
    expect((await service().me())?.email).toBe('a@b.vn');
    t += 30 * 24 * 60 * 60_000;
    expect(await service().me()).toBeNull();
  });

  it('logs out', async () => {
    const s = service();
    await s.register({ email: 'a@b.vn', password: PASSWORD });
    await s.login({ email: 'a@b.vn', password: PASSWORD, remember: true });
    await s.logout();
    expect(await s.me()).toBeNull();
  });

  it('resets password with a single-use 30-minute token and revokes active sessions (AC-24)', async () => {
    let issued = '';
    const s = createMockAccountService({
      storage,
      sessionStorage: session,
      latencyMs: 0,
      now: () => t,
      onResetToken: (_email, token) => {
        issued = token;
      },
    });
    await s.register({ email: 'a@b.vn', password: PASSWORD });
    await s.login({ email: 'a@b.vn', password: PASSWORD, remember: true });
    expect((await s.me())?.email).toBe('a@b.vn');

    await s.requestPasswordReset({ email: 'a@b.vn' });
    expect(issued.length).toBeGreaterThan(10);

    const newPassword = 'b'.repeat(15);
    await s.confirmPasswordReset!({ token: issued, newPassword });

    // Existing session is revoked after password reset (AC-24).
    expect(await s.me()).toBeNull();
    // Old password no longer works; new password does.
    await expect(
      s.login({ email: 'a@b.vn', password: PASSWORD, remember: false }),
    ).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect((await s.login({ email: 'a@b.vn', password: newPassword, remember: false })).email).toBe(
      'a@b.vn',
    );

    // Reusing the same token is rejected (single-use).
    await expect(
      s.confirmPasswordReset!({ token: issued, newPassword: 'c'.repeat(15) }),
    ).rejects.toMatchObject({
      error: { code: 'VALIDATION_FAILED', details: { field: 'token', reason: 'TOKEN_USED' } },
    });
  });

  it('rejects expired and invalid reset tokens (UC-17 A2, E1)', async () => {
    let issued = '';
    const s = createMockAccountService({
      storage,
      sessionStorage: session,
      latencyMs: 0,
      now: () => t,
      onResetToken: (_email, token) => {
        issued = token;
      },
    });
    await s.register({ email: 'a@b.vn', password: PASSWORD });
    await s.requestPasswordReset({ email: 'a@b.vn' });

    t += PASSWORD_RESET_TOKEN_TTL_MINUTES * 60_000 + 1;
    await expect(
      s.confirmPasswordReset!({ token: issued, newPassword: 'b'.repeat(15) }),
    ).rejects.toMatchObject({
      error: { code: 'VALIDATION_FAILED', details: { field: 'token', reason: 'TOKEN_EXPIRED' } },
    });

    await expect(
      s.confirmPasswordReset!({ token: 'bogus-token', newPassword: 'b'.repeat(15) }),
    ).rejects.toMatchObject({
      error: { code: 'VALIDATION_FAILED', details: { field: 'token', reason: 'TOKEN_INVALID' } },
    });
  });
});
