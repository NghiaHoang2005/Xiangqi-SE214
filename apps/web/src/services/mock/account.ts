import {
  ErrorCode,
  INITIAL_ELO,
  isValidEmail,
  isValidPassword,
  LOGIN_LOCK_MINUTES,
  LOGIN_MAX_FAILURES,
  normalizeEmail,
  PASSWORD_RESET_TOKEN_TTL_MINUTES,
  type AccountView,
} from '@xiangqi/shared';
import type { AccountService } from '../account';
import { delay, fail, randomBase64Url, readJson, writeJson, type KeyValueStorage } from './util';

/** Accounts of the in-browser mock, shared by every tab like a real server. */
export const MOCK_ACCOUNTS_KEY = 'xq.mock.accounts';
/** The signed-in account: localStorage with "remember" (30 days), else sessionStorage. */
export const MOCK_AUTH_KEY = 'xq.mock.auth';
/** Wrong-login counters per account; failures are not aggregated by IP. */
export const MOCK_LOGIN_GUARD_KEY = 'xq.mock.loginGuard';
/** One-time password-reset tokens (stored as SHA-256 hashes, 30-minute TTL). */
export const MOCK_RESET_TOKENS_KEY = 'xq.mock.resetTokens';

const LOCK_MS = LOGIN_LOCK_MINUTES * 60_000;
const REMEMBER_MS = 30 * 24 * 60 * 60_000;
const RESET_TTL_MS = PASSWORD_RESET_TOKEN_TTL_MINUTES * 60_000;

interface StoredAccount {
  accountId: string;
  email: string;
  elo: number;
  salt: string;
  /** SHA-256 of salt + password: the mock never keeps a password (the server uses Argon2id). */
  hash: string;
  /** Incremented on password reset so existing refresh cookies become invalid (AC-24). */
  sessionVersion?: number;
}

interface AuthCookie {
  email: string;
  expiresAt: number | null;
  sessionVersion?: number;
}

interface ResetTokenRecord {
  email: string;
  expiresAt: number;
  usedAt: number | null;
}

interface Guard {
  /** Times of wrong logins inside the window. */
  fails: number[];
  lockedUntil: number;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hashPassword(salt: string, password: string): Promise<string> {
  return sha256Hex(salt + password);
}

const view = ({ accountId, email, elo }: StoredAccount): AccountView => ({ accountId, email, elo });

export function createMockAccountService(
  opts: {
    storage?: KeyValueStorage;
    sessionStorage?: KeyValueStorage;
    latencyMs?: number;
    now?: () => number;
    onResetToken?: (email: string, token: string) => void;
  } = {},
): AccountService {
  const storage = opts.storage ?? window.localStorage;
  const session = opts.sessionStorage ?? window.sessionStorage;
  const latencyMs = opts.latencyMs ?? Number(import.meta.env.VITE_MOCK_LATENCY_MS ?? 300);
  const now = opts.now ?? Date.now;

  const accounts = () => readJson<Record<string, StoredAccount>>(storage, MOCK_ACCOUNTS_KEY) ?? {};
  const guards = () => readJson<Record<string, Guard>>(storage, MOCK_LOGIN_GUARD_KEY) ?? {};
  const resetTokens = () =>
    readJson<Record<string, ResetTokenRecord>>(storage, MOCK_RESET_TOKENS_KEY) ?? {};

  function checkEmail(raw: unknown): string {
    const email = typeof raw === 'string' ? normalizeEmail(raw) : '';
    if (!isValidEmail(email))
      fail(ErrorCode.VALIDATION_FAILED, 'Invalid email', { field: 'email' });
    return email;
  }

  function locked(key: string): never | void {
    const t = now();
    const until = guards()[key]?.lockedUntil ?? 0;
    if (until > t) {
      fail(ErrorCode.RATE_LIMITED, 'Too many failed logins', {
        retryAfterSeconds: Math.ceil((until - t) / 1000),
      });
    }
  }

  /** Counts wrong logins; the 5th for one account inside the window locks that account. */
  function recordFailure(key: string): void {
    const t = now();
    const all = guards();
    const g = all[key] ?? { fails: [], lockedUntil: 0 };
    g.fails = [...g.fails.filter((at) => at > t - LOCK_MS), t];
    if (g.fails.length >= LOGIN_MAX_FAILURES) {
      g.lockedUntil = t + LOCK_MS;
      g.fails = [];
    }
    all[key] = g;
    writeJson(storage, MOCK_LOGIN_GUARD_KEY, all);
  }

  return {
    async register(body) {
      await delay(latencyMs);
      const email = checkEmail(body.email);
      if (typeof body.password !== 'string' || !isValidPassword(body.password)) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid password', { field: 'password' });
      }
      const all = accounts();
      if (all[email]) {
        fail(ErrorCode.VALIDATION_FAILED, 'Email already registered', {
          field: 'email',
          reason: 'EMAIL_TAKEN',
        });
      }
      const salt = randomBase64Url(16);
      const account: StoredAccount = {
        accountId: crypto.randomUUID(),
        email,
        elo: INITIAL_ELO,
        salt,
        hash: await hashPassword(salt, body.password),
      };
      writeJson(storage, MOCK_ACCOUNTS_KEY, { ...all, [email]: account });
      return view(account);
    },

    async login(body) {
      await delay(latencyMs);
      const email = checkEmail(body.email);
      const key = `account:${email}`;
      locked(key);
      const account = accounts()[email];
      // Hash even for an unknown email, so both answers take the same time.
      const hash = await hashPassword(account?.salt ?? 'none', String(body.password ?? ''));
      if (!account || hash !== account.hash) {
        recordFailure(key);
        locked(key); // the 5th wrong try answers "locked" straight away
        // Same answer for an unknown email and a wrong password (US-39).
        fail(ErrorCode.ACCESS_DENIED, 'Wrong email or password');
      }
      const all = guards();
      delete all[key];
      writeJson(storage, MOCK_LOGIN_GUARD_KEY, all);
      // Like the refresh cookie: kept 30 days with "remember", else until the browser closes.
      session.removeItem(MOCK_AUTH_KEY);
      storage.removeItem(MOCK_AUTH_KEY);
      writeJson(body.remember ? storage : session, MOCK_AUTH_KEY, {
        email,
        expiresAt: body.remember ? now() + REMEMBER_MS : null,
        sessionVersion: account.sessionVersion ?? 0,
      } satisfies AuthCookie);
      return view(account);
    },

    async requestPasswordReset(body) {
      await delay(latencyMs);
      const email = checkEmail(body.email);
      const account = accounts()[email];
      if (!account) return;
      const rawToken = randomBase64Url(24);
      const tokenHash = await sha256Hex(rawToken);
      const tokens = resetTokens();
      tokens[tokenHash] = {
        email,
        expiresAt: now() + RESET_TTL_MS,
        usedAt: null,
      };
      writeJson(storage, MOCK_RESET_TOKENS_KEY, tokens);
      opts.onResetToken?.(email, rawToken);
    },

    async confirmPasswordReset(body) {
      await delay(latencyMs);
      const token = typeof body.token === 'string' ? body.token.trim() : '';
      if (!token) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid reset token', {
          field: 'token',
          reason: 'TOKEN_INVALID',
        });
      }
      if (typeof body.newPassword !== 'string' || !isValidPassword(body.newPassword)) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid password', { field: 'newPassword' });
      }
      const tokenHash = await sha256Hex(token);
      const tokens = resetTokens();
      const record = tokens[tokenHash];
      if (!record) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid reset token', {
          field: 'token',
          reason: 'TOKEN_INVALID',
        });
      }
      if (record.usedAt !== null) {
        fail(ErrorCode.VALIDATION_FAILED, 'Reset token already used', {
          field: 'token',
          reason: 'TOKEN_USED',
        });
      }
      const t = now();
      if (record.expiresAt <= t) {
        fail(ErrorCode.VALIDATION_FAILED, 'Reset token expired', {
          field: 'token',
          reason: 'TOKEN_EXPIRED',
        });
      }
      const allAccounts = accounts();
      const account = allAccounts[record.email];
      if (!account) {
        fail(ErrorCode.VALIDATION_FAILED, 'Invalid reset token', {
          field: 'token',
          reason: 'TOKEN_INVALID',
        });
      }
      const newSalt = randomBase64Url(16);
      allAccounts[record.email] = {
        ...account,
        salt: newSalt,
        hash: await hashPassword(newSalt, body.newPassword),
        sessionVersion: (account.sessionVersion ?? 0) + 1,
      };
      writeJson(storage, MOCK_ACCOUNTS_KEY, allAccounts);
      tokens[tokenHash] = { ...record, usedAt: t };
      writeJson(storage, MOCK_RESET_TOKENS_KEY, tokens);
      session.removeItem(MOCK_AUTH_KEY);
      storage.removeItem(MOCK_AUTH_KEY);
    },

    async me() {
      await delay(latencyMs);
      const cookie =
        readJson<AuthCookie>(session, MOCK_AUTH_KEY) ??
        readJson<AuthCookie>(storage, MOCK_AUTH_KEY);
      if (!cookie || (cookie.expiresAt !== null && cookie.expiresAt <= now())) return null;
      const account = accounts()[cookie.email];
      if (!account) return null;
      if ((cookie.sessionVersion ?? 0) !== (account.sessionVersion ?? 0)) return null;
      return view(account);
    },

    async logout() {
      await delay(latencyMs);
      session.removeItem(MOCK_AUTH_KEY);
      storage.removeItem(MOCK_AUTH_KEY);
    },
  };
}
