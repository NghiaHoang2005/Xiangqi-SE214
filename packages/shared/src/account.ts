/**
 * Accounts — US-38 register (SCRUM-99, UC-15, FR-31) and US-39 login (SCRUM-100, UC-16, FR-32).
 * REST under `/api/auth`, see docs/api-account.md. Email is the only login name (SRS).
 */

/** FR-31: a password has at least 12 characters. */
export const PASSWORD_MIN_LENGTH = 12;
/** Upper bound so a huge body cannot make the password hash expensive. */
export const PASSWORD_MAX_LENGTH = 128;
/** RFC 5321 limit of an address. */
export const EMAIL_MAX_LENGTH = 254;
/** US-39: this many wrong logins in the window lock the account... */
export const LOGIN_MAX_FAILURES = 5;
/** ...for this many minutes; the window is as long as the lock. */
export const LOGIN_LOCK_MINUTES = 15;
/** Elo of a new account (US-38). */
export const INITIAL_ELO = 1200;
/** FR-34 / AC-24: password-reset links expire after 30 minutes. */
export const PASSWORD_RESET_TOKEN_TTL_MINUTES = 30;
/** Account access lifetime (FR-32). */
export const ACCOUNT_ACCESS_TTL_SECONDS = 15 * 60;
/** Absolute refresh family lifetime, never extended by rotation. */
export const ACCOUNT_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface RegisterRequest {
  email: string;
  password: string;
}

export interface LoginRequest {
  email: string;
  password: string;
  /** Keep the refresh cookie for 30 days; otherwise it ends with the browser session. */
  remember: boolean;
}

export interface PasswordResetRequest {
  email: string;
}

export interface PasswordResetConfirmRequest {
  token: string;
  newPassword: string;
}

/** The signed-in account. Tokens travel only in HttpOnly cookies, never in this body. */
export interface AccountView {
  accountId: string;
  email: string;
  elo: number;
}

/** Trims and lower-cases, so "A@B.com " and "a@b.com" are the same account. */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** A practical check (one @, a dot in the domain, no spaces); the server is the judge. */
export function isValidEmail(email: string): boolean {
  return email.length <= EMAIL_MAX_LENGTH && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function isValidPassword(password: string): boolean {
  return password.length >= PASSWORD_MIN_LENGTH && password.length <= PASSWORD_MAX_LENGTH;
}
