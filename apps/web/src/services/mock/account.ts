import {
  ErrorCode,
  INITIAL_ELO,
  isValidEmail,
  isValidPassword,
  LOGIN_LOCK_MINUTES,
  LOGIN_MAX_FAILURES,
  normalizeEmail,
  type AccountView,
} from '@xiangqi/shared';
import type { AccountService } from '../account';
import { delay, fail, randomBase64Url, readJson, writeJson, type KeyValueStorage } from './util';

/** Accounts of the in-browser mock, shared by every tab like a real server. */
export const MOCK_ACCOUNTS_KEY = 'xq.mock.accounts';
/** The signed-in account: localStorage with "remember" (30 days), else sessionStorage. */
export const MOCK_AUTH_KEY = 'xq.mock.auth';
/** Wrong-login counters per account and per "IP" (one browser = one IP here). */
export const MOCK_LOGIN_GUARD_KEY = 'xq.mock.loginGuard';

const LOCK_MS = LOGIN_LOCK_MINUTES * 60_000;
const IP_KEY = 'ip:local';
const REMEMBER_MS = 30 * 24 * 60 * 60_000;

interface StoredAccount {
  accountId: string;
  email: string;
  elo: number;
  salt: string;
  /** SHA-256 of salt + password: the mock never keeps a password (the server uses Argon2id). */
  hash: string;
}

interface AuthCookie {
  email: string;
  expiresAt: number | null;
}

interface Guard {
  /** Times of wrong logins inside the window. */
  fails: number[];
  lockedUntil: number;
}

async function hashPassword(salt: string, password: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + password));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

const view = ({ accountId, email, elo }: StoredAccount): AccountView => ({ accountId, email, elo });

export function createMockAccountService(
  opts: {
    storage?: KeyValueStorage;
    sessionStorage?: KeyValueStorage;
    latencyMs?: number;
    now?: () => number;
  } = {},
): AccountService {
  const storage = opts.storage ?? window.localStorage;
  const session = opts.sessionStorage ?? window.sessionStorage;
  const latencyMs = opts.latencyMs ?? Number(import.meta.env.VITE_MOCK_LATENCY_MS ?? 300);
  const now = opts.now ?? Date.now;

  const accounts = () => readJson<Record<string, StoredAccount>>(storage, MOCK_ACCOUNTS_KEY) ?? {};
  const guards = () => readJson<Record<string, Guard>>(storage, MOCK_LOGIN_GUARD_KEY) ?? {};

  function checkEmail(raw: unknown): string {
    const email = typeof raw === 'string' ? normalizeEmail(raw) : '';
    if (!isValidEmail(email))
      fail(ErrorCode.VALIDATION_FAILED, 'Invalid email', { field: 'email' });
    return email;
  }

  function locked(keys: string[]): never | void {
    const t = now();
    const until = Math.max(0, ...keys.map((k) => guards()[k]?.lockedUntil ?? 0));
    if (until > t) {
      fail(ErrorCode.RATE_LIMITED, 'Too many failed logins', {
        retryAfterSeconds: Math.ceil((until - t) / 1000),
      });
    }
  }

  /** Counts a wrong login on every key; the 5th inside the window locks that key. */
  function recordFailure(keys: string[]): void {
    const t = now();
    const all = guards();
    for (const key of keys) {
      const g = all[key] ?? { fails: [], lockedUntil: 0 };
      g.fails = [...g.fails.filter((at) => at > t - LOCK_MS), t];
      if (g.fails.length >= LOGIN_MAX_FAILURES) {
        g.lockedUntil = t + LOCK_MS;
        g.fails = [];
      }
      all[key] = g;
    }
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
      const keys = [`account:${email}`, IP_KEY];
      locked(keys);
      const account = accounts()[email];
      // Hash even for an unknown email, so both answers take the same time.
      const hash = await hashPassword(account?.salt ?? 'none', String(body.password ?? ''));
      if (!account || hash !== account.hash) {
        recordFailure(keys);
        locked(keys); // the 5th wrong try answers "locked" straight away
        // Same answer for an unknown email and a wrong password (US-39).
        fail(ErrorCode.ACCESS_DENIED, 'Wrong email or password');
      }
      const all = guards();
      delete all[`account:${email}`];
      writeJson(storage, MOCK_LOGIN_GUARD_KEY, all);
      // Like the refresh cookie: kept 30 days with "remember", else until the browser closes.
      session.removeItem(MOCK_AUTH_KEY);
      storage.removeItem(MOCK_AUTH_KEY);
      writeJson(body.remember ? storage : session, MOCK_AUTH_KEY, {
        email,
        expiresAt: body.remember ? now() + REMEMBER_MS : null,
      } satisfies AuthCookie);
      return view(account);
    },

    async requestPasswordReset(body) {
      await delay(latencyMs);
      checkEmail(body.email);
      // Nothing to send in the mock; the answer never says whether the email exists.
    },

    async me() {
      await delay(latencyMs);
      const cookie =
        readJson<AuthCookie>(session, MOCK_AUTH_KEY) ??
        readJson<AuthCookie>(storage, MOCK_AUTH_KEY);
      if (!cookie || (cookie.expiresAt !== null && cookie.expiresAt <= now())) return null;
      const account = accounts()[cookie.email];
      return account ? view(account) : null;
    },

    async logout() {
      await delay(latencyMs);
      session.removeItem(MOCK_AUTH_KEY);
      storage.removeItem(MOCK_AUTH_KEY);
    },
  };
}
