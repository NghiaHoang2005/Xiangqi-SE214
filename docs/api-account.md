# API contract: register and login (US-38, US-39)

Covers US-38 (SCRUM-99, FE SCRUM-200, BE SCRUM-199) and US-39 (SCRUM-100, FE SCRUM-203,
BE SCRUM-201/202). The types live in `packages/shared/src/account.ts`. **If this page and the
types disagree, the types win.** Conventions (errors, `ApiError`) are the same as in
`api-contract.md`.

> Status: the server endpoints do not exist yet. The web app talks to a mock
> (`apps/web/src/services/mock/account.ts`, `VITE_USE_MOCK=true`) that follows this page.
> If the server ends up with a different shape, change the types first, then the web service.

The email is the only login name (SRS UC-15/16). The server normalises it with
`normalizeEmail` (trim + lower case) before any lookup. No new error codes: the ones below
already exist in `ErrorCode`.

## `POST /api/auth/register`

Body `RegisterRequest { email, password }`. Rules (FR-31): valid email (`isValidEmail`,
≤ 254 chars), unique; password `PASSWORD_MIN_LENGTH` (12) to `PASSWORD_MAX_LENGTH` (128)
characters. The server hashes with Argon2id and gives the account Elo `INITIAL_ELO` (1200).

| Status | Body / code                                                                 |
| ------ | --------------------------------------------------------------------------- |
| 201    | `AccountView { accountId, email, elo }` — not signed in; the UI opens login |
| 400    | `VALIDATION_FAILED`, `details.field` = `email` or `password`                |
| 409    | `VALIDATION_FAILED`, `details { field: 'email', reason: 'EMAIL_TAKEN' }`    |

## `POST /api/auth/login`

Body `LoginRequest { email, password, remember }`. On success the server sets the cookies
(US-39): access token 15 minutes, refresh token rotated on every use, 30 days when `remember`
is true, otherwise a browser-session cookie; all `Secure`, `HttpOnly`, `SameSite`. Tokens are
never in the body.

| Status | Body / code                                                                   |
| ------ | ----------------------------------------------------------------------------- |
| 200    | `AccountView`                                                                 |
| 400    | `VALIDATION_FAILED`, `details.field = 'email'` (not an email at all)          |
| 401    | `ACCESS_DENIED` — same body for an unknown email and a wrong password (US-39) |
| 429    | `RATE_LIMITED`, `details.retryAfterSeconds` — locked, see below               |

Lock (US-39, CFG-16/17): `LOGIN_MAX_FAILURES` (5) wrong logins for the same normalized email within
`LOGIN_LOCK_MINUTES` (15) minutes lock that account for 15 minutes. Failures from different accounts
are never combined by IP, since users may share a network. The 5th wrong try already answers `429`.
While locked even the right password gets `429`. A successful login clears the account counter.
Unknown emails are counted too, so the lock does not reveal whether an account exists.

The web app calls these without `withSession`: here `ACCESS_DENIED` means wrong credentials,
not an expired guest session.

## `GET /api/auth/me`

The account of the current cookies: `200 AccountView`, or `200 null` when nobody is signed in
or the login expired (not an error: a guest is normal). The web app calls it once when it
starts, so a remembered login survives a reload.

## `POST /api/auth/logout`

Revokes the refresh token and clears both cookies; `204`. Calling it signed out is harmless.

## `POST /api/auth/password-reset`

Body `PasswordResetRequest { email }`. Answers `202` (no body) whether or not the email has an
account, so it cannot be used to find accounts; `400 VALIDATION_FAILED` only for a malformed
email. Sending the email itself is the server's job (out of scope for these stories).

## `POST /api/auth/password-reset/confirm`

Covers US-40 (SCRUM-101, FE SCRUM-207, BE SCRUM-205): completes password reset from the one-time
email link.

Body `PasswordResetConfirmRequest { token, newPassword }`.

| Status | Body / code                                                                                                   |
| ------ | ------------------------------------------------------------------------------------------------------------- |
| 204    | Password updated (Argon2id), token marked used, and all existing refresh tokens revoked (AC-24)               |
| 400    | `VALIDATION_FAILED`, `details { field: 'newPassword' }` (violates 12–128 char policy)                         |
| 400    | `VALIDATION_FAILED`, `details { field: 'token', reason: 'TOKEN_INVALID' \| 'TOKEN_EXPIRED' \| 'TOKEN_USED' }` |

Reset tokens are single-use and expire after `PASSWORD_RESET_TOKEN_TTL_MINUTES` (30 minutes, FR-34).
