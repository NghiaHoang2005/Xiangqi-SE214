import type {
  AccountView,
  LoginRequest,
  PasswordResetConfirmRequest,
  PasswordResetRequest,
  RegisterRequest,
} from '@xiangqi/shared';
import { apiFetch } from '../lib/api';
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

const realAccount: AccountService = {
  register: (body) => post('/auth/register', body),
  login: (body) => post('/auth/login', body),
  requestPasswordReset: (body) => post('/auth/password-reset', body),
  confirmPasswordReset: (body) => post('/auth/password-reset/confirm', body),
  me: () => apiFetch<AccountView | null>('/auth/me'),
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
