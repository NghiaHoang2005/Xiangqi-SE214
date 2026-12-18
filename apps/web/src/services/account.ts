import type {
  AccountView,
  LoginRequest,
  PasswordResetConfirmRequest,
  PasswordResetRequest,
  RegisterRequest,
} from '@xiangqi/shared';
import { apiFetch } from '../lib/api';
import { ApiRequestError } from '../lib/errors';
import { isMockEnabled } from './index';

/**
 * Register / login (US-38, US-39). Rejects with ApiRequestError like the other services.
 * Not wrapped in withSession: ACCESS_DENIED here means wrong credentials, not an expired guest.
 */
export interface AccountService {
  register(body: RegisterRequest): Promise<AccountView>;
  login(body: LoginRequest): Promise<AccountView>;
  /** Always resolves the same way whether the email exists or not. */
  requestPasswordReset(body: PasswordResetRequest): Promise<void>;
  /** Confirms a one-time reset token and sets a new password (US-40 / FR-34). */
  confirmPasswordReset?(body: PasswordResetConfirmRequest): Promise<void>;
  /** The account of the current cookies, or null (no login, or it expired). */
  me(): Promise<AccountView | null>;
  logout(): Promise<void>;
}

const post = <T>(path: string, body: unknown) =>
  apiFetch<T>(path, { method: 'POST', body: JSON.stringify(body) });

let recovery: Promise<AccountView | null> | null = null;
let pendingLogin: Promise<AccountView> | null = null;
let generation = 0;

function invalidateRecovery(): void {
  generation++;
  recovery = null;
}

const coordinationError = (message: string) =>
  new ApiRequestError({ code: 'INTERNAL_ERROR', message });

/** Hold exclusion until the response (including Set-Cookie and JSON) has been consumed. */
async function withCookieLock<T>(operation: () => Promise<T>, requireLock: boolean): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return await navigator.locks.request('xiangqi-account-refresh', operation);
  }
  if (requireLock) {
    return Promise.reject(coordinationError('Session recovery requires browser coordination'));
  }
  // Refresh is disabled without Web Locks; ordinary login remains available.
  return operation();
}

function login(body: LoginRequest): Promise<AccountView> {
  // One accepted login per tab prevents competing consumers from applying older login results.
  if (pendingLogin) {
    return Promise.reject(coordinationError('Another login is already in progress'));
  }
  invalidateRecovery();
  const operation = withCookieLock(() => post<AccountView>('/auth/login', body), false).finally(
    () => {
      invalidateRecovery();
      if (pendingLogin === operation) pendingLogin = null;
    },
  );
  pendingLogin = operation;
  return operation;
}

async function restoreAccount(): Promise<AccountView | null> {
  const account = await apiFetch<AccountView | null>('/auth/me');
  if (account) return account;
  // The callback does not acquire another lock: Web Locks are not reentrant.
  return withCookieLock(async () => {
    // Another tab may have refreshed while this tab waited for the origin-wide lock.
    const restored = await apiFetch<AccountView | null>('/auth/me');
    if (restored) return restored;
    try {
      return await post<AccountView>('/auth/refresh', {});
    } catch (error) {
      if (
        error instanceof ApiRequestError &&
        error.status === 401 &&
        error.error.code === 'ACCESS_DENIED'
      )
        return null;
      // Network/configuration failures are not evidence of logout. Do not retry.
      throw error;
    }
  }, true);
}

function me(): Promise<AccountView | null> {
  if (recovery) return recovery;
  const operation = (async () => {
    // A caller arriving during login must read the resulting session, even if login fails.
    if (pendingLogin) await pendingLogin.catch(() => {});
    const version = generation;
    const account = await restoreAccount();
    if (version !== generation) {
      throw coordinationError('Session restoration was superseded by login');
    }
    return account;
  })().finally(() => {
    // A stale completion must not clear a newer generation's single-flight promise.
    if (recovery === operation) recovery = null;
  });
  recovery = operation;
  return recovery;
}

const realAccount: AccountService = {
  register: (body) => post('/auth/register', body),
  login,
  requestPasswordReset: (body) => post('/auth/password-reset', body),
  confirmPasswordReset: (body) => post('/auth/password-reset/confirm', body),
  me,
  logout: () => post('/auth/logout', {}),
};

let current: Promise<AccountService> | null = null;

/** Real REST client, or the in-browser mock when VITE_USE_MOCK is on (loaded only then). */
export function loadAccountService(): Promise<AccountService> {
  current ??= isMockEnabled()
    ? import('./mock/account').then((m) => m.createMockAccountService())
    : Promise.resolve(realAccount);
  return current;
}

export async function confirmPasswordReset(body: PasswordResetConfirmRequest): Promise<void> {
  const svc = await loadAccountService();
  if (svc.confirmPasswordReset) return svc.confirmPasswordReset(body);
  return realAccount.confirmPasswordReset!(body);
}

/** Tests: install a fake; null forgets it. */
export function setAccountServiceForTests(service: AccountService | null): void {
  current = service ? Promise.resolve(service) : null;
}
