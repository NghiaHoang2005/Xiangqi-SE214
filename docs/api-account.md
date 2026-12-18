# API contract: register and login (US-38, US-39)

Covers US-38 (SCRUM-99, FE SCRUM-200, BE SCRUM-199) and US-39 (SCRUM-100, FE SCRUM-203,
BE SCRUM-201/202). The types live in `packages/shared/src/account.ts`. **If this page and the
types disagree, the types win.** Conventions (errors, `ApiError`) are the same as in
`api-contract.md`.

> Server status: Register, Login, Refresh, Me and login rate limiting are implemented.
> Logout and password reset remain separate tasks. The browser mock remains available
> with `VITE_USE_MOCK=true`.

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

Lock: independent normalized-email and server-resolved IP quotas enforce 5 failures in a rolling 15-minute window; the fifth failure returns 429 and locks for 15 minutes. This supersedes the old account-only description, following the parent Jira acceptance criteria. Shared networks share the IP quota.
While locked even the right password gets `429`. A successful login clears the account counter.
Unknown emails are counted too, so the lock does not reveal whether an account exists.

The web app calls these without `withSession`: here `ACCESS_DENIED` means wrong credentials,
not an expired guest session.

### Account configuration and cookies

Set `ACCOUNT_TOKEN_SECRET` to a cryptographically random secret of at least 32 bytes
(for example, generate 32 random bytes and encode as base64). There is no fallback.
Missing/short secrets fail account token operations with a safe `500 INTERNAL_ERROR`;
guest/game startup remains available. Set `ACCOUNT_ORIGIN` to the exact public browser
origin (scheme, host and port, no trailing slash). Docker Compose forwards both settings.
Login and Refresh require this exact `Origin`, JSON content type, and, when present,
`Sec-Fetch-Site: same-origin`. Missing Origin is rejected too; API clients must send it.
No credentialed cross-origin CORS is enabled. The origin is configured independently
of Host/forwarded headers, so Vite/nginx ingress cannot bypass the check by spoofing Host.

Cookies are `xq_account_access` and `xq_account_refresh`, both host-only,
`Secure; HttpOnly; SameSite=Strict`. Access has `Path=/; Max-Age=900` so ranked
Socket.IO commands can authenticate; refresh keeps `Path=/api/auth`. Login/Refresh
also delete the legacy access cookie at `/api/auth`, so existing sessions need one
Login or Refresh to migrate. See [ranked transport and auth](api-ranked.md).
Remembered refresh has Max-Age equal to the remaining family lifetime; otherwise
refresh has neither Max-Age nor Expires (browser session). Persistence mode is encoded
in the opaque refresh token's hashed `p.`/`s.` prefix; altering it invalidates the token.
Neither cookie overlaps or clears the guest-session cookie. Auth responses use
`Cache-Control: no-store`. No tokens appear in JSON, URLs or application logging.

For local HTTP through Vite only, set `ACCOUNT_ORIGIN=http://localhost:5173` and
`ACCOUNT_COOKIE_INSECURE_LOCAL=true`. This allows an HTTP loopback origin and removes
Secure on account cookies only; it is rejected with `NODE_ENV=production`.
Keep the default false in production and serve the public origin over HTTPS.
The shipped HTTP nginx demo needs an HTTPS ingress for production account cookies.
The existing FE wrapper continues to send same-origin cookies without changes.

### `POST /api/auth/refresh`

Send JSON `{}` and the refresh cookie. Success is `200 AccountView` and replaces both
account cookies. Invalid, missing, duplicate, malformed, expired or revoked refresh
tokens return `401 ACCESS_DENIED` and clear access at both paths and the refresh cookie.
CSRF failures return 403 without clearing cookies; infrastructure/configuration errors
return 500 without clearing them. The response error mapper preserves requestId.

Refresh tokens contain 256 random bits; only SHA-256 hashes are stored. Every login
creates a new family with an **absolute 30-day deadline**, including session-cookie
logins. Every successor inherits that deadline, so rotation cannot extend a family.
The available Jira story, shared contract and schema do not specify sliding versus absolute expiry;
this bounded policy is the minimal choice using existing `expiresAt`/`familyId` columns.
There is no account enabled/disabled status in the current schema.

Rotation locks the account row in a PostgreSQL transaction, rereads the token, marks
it revoked and inserts one successor atomically. `revokedAt` represents consumption
as well as revocation. Reuse of any revoked family member revokes all active members
and **commits before** returning 401. No grace period is granted: simultaneous uses
produce at most one successful rotation; the losing request revokes the successor.
The account service serializes refresh calls across tabs (see session restoration below). Revoked token rows must be retained
until the family deadline for reuse detection; retention cleanup is outside this task.

A lost response after commit followed by a retry is treated as reuse and requires a
new login. Rotation transactions are never automatically retried, including ambiguous
commit failures. A DB failure before commit rolls back consumption and insertion.
Access uses HS256 with a required environment key, fixed algorithm/type, issuer
`xiangqi`, audience `xiangqi-account`, UUID subject, issued-at and exact 900-second
expiry validation. `AccountTokens` is exported for later account-auth consumers;
the game gateway and guest authorization remain as before. Family revocation does
not revoke already issued access tokens; their maximum remaining lifetime is 15 minutes.

## `GET /api/auth/me`

The account of the current cookies: `200 AccountView`, or `200 null` when nobody is signed in
or the login expired (not an error: a guest is normal). The web app calls it once when it
starts, so a remembered login survives a reload.

GET Me verifies the access cookie only and never rotates or writes tokens. The real
`AccountService.me()` restores the session for AppLayout bootstrap as follows:

1. GET Me returns AccountView immediately when access is valid, with no refresh.
2. If Me returns null, acquire the origin-wide exclusive Web Lock
   `xiangqi-account-refresh`. After acquiring it, GET Me again: another tab may have
   installed fresh cookies while this tab waited.
3. Only if the second Me is still null, POST Refresh with JSON `{}` through the
   existing API wrapper (`credentials: include`). The browser supplies Origin,
   Sec-Fetch-Site and HttpOnly cookies; tokens never enter application JavaScript.
   Return the AccountView from Refresh to bootstrap.
4. Refresh `401 ACCESS_DENIED` resolves to null, covering missing, expired, revoked
   and reused refresh tokens. No request is automatically retried. Network/500/CSRF
   failures remain ApiRequestError rejections and do not clear account state or cookies.

Login and Refresh use the **same** exclusive `xiangqi-account-refresh` Web Lock.
Login cannot send its cookie-changing request until a pending Refresh response has
been fully consumed, and vice versa. The callbacks never acquire this lock recursively.
Refresh still rechecks Me after acquiring it. Native lock release on success or failure
allows subsequent operations to proceed; errors are never retried outside the lock.

Me calls share one in-flight promise within the current tab's session generation.
An accepted Login increments that generation and invalidates the cached recovery both
when it starts and when it settles (including failure). Older recovery results reject
as operationally superseded rather than applying an old account. Me calls arriving
during Login wait for it to settle before reading the session. A stale promise's finally
handler cannot clear a newer generation's cached promise.

Only **one Login is accepted at a time per tab**. An overlapping Login rejects with a
client-side INTERNAL_ERROR before sending any request; it does not cancel the accepted
Login or change cookies. Another Login can be submitted after the first settles.
Across tabs, cookie-changing requests follow the shared lock queue; the last successful
serialized Login determines the shared browser cookies. Each tab's store remains a
snapshot: this change does not synchronize already displayed accounts between tabs.
A new Me read observes the shared cookie session after earlier local recovery settles.

The coordination channel contains only a fixed lock name, never tokens or account
data. This relies on cooperating same-origin clients using this service; direct cookie
mutation callers or older clients bypassing it are outside that coordination guarantee.

Web Locks require a supporting browser and a secure context (HTTPS or trusted local
loopback). When Web Locks are unavailable, valid access still works; if recovery is
needed, the service rejects with a client-side INTERNAL_ERROR without attempting an
uncoordinated rotation. Bootstrap leaves the current store untouched (initially a
guest). Ordinary Login remains available with the same one-pending-Login-per-tab rule
and local generation invalidation. Without Web Locks, competing Logins in different
tabs cannot be ordered; cross-tab Login exclusion is not claimed in that fallback.
No unsafe storage-based lock fallback is used.

AppLayout retains its existing component-active and initial-store-identity checks.
Results received after unmount or after a newer login/logout state update are ignored.
Operational bootstrap failures leave state untouched; there is no new UI or retry loop.

Validation: service/wrapper tests cover single-flight, cross-tab lock/recheck, deferred
Login/Refresh races, generation invalidation, stale finally handlers, overlapping Login
rejection, rejected refresh and lock release after failures. AppLayout tests cover a
late real-service bootstrap response after Login, newer store state and unmount.
PostgreSQL/HTTP tests cover expired access → Refresh → Me with replacement cookies.
An Edge 159.0.4402.55 smoke check through real Vite ingress verified HttpOnly cookie
transport, two tabs producing a single rotation, an active surviving family, and full
AppLayout reload recovery with a controlled backend clock. It also held Refresh's
response at the server before Set-Cookie was sent, then requested Login in the same
tab and in a second tab: Login stayed queued, cookies were applied in the correct
order, and fresh Me plus the Login tab's store identified the same new account.
The same-tab superseded recovery could not overwrite that Login state. Browser validation
used the explicit local HTTP override; production HTTPS/nginx and other browser engines
were not exercised by that smoke check.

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

### Login limiter implementation (SCRUM-202)

Based on dependent PR #104 (feature/SCRUM-201-login-token-rotation), not yet merged.
Uses the existing ClientIpResolver with TRUSTED_PROXY_CIDRS and the socket peer;
untrusted forwarding headers and payload IPs have no authority.
Failures at exactly now minus 15 minutes are excluded; locks expire at the exact deadline.
Locked requests do not extend deadlines. Retry seconds use ceil and the maximum active deadline.
Unknown accounts and wrong passwords share the rejection path. Successful verification clears
only account history; IP history remains. Malformed emails count against IP; malformed passwords
count against both keys. Invalid remember payloads count against IP; origin/configuration failures do not count.
Database, verification infrastructure and signing errors do not count as bad credentials.
The post-verification synchronous check is the success decision point before token creation.
Storage is process-local, capped at 20,000 entries with lazy expiry cleanup on checks and no timers.
Capacity pressure fails closed with 429; restart loses counters and replicas do not share quota.
No credentials or quota keys are returned or logged by the limiter.

Admission is bounded to 64 in-flight login operations per process, with immediate 429
and retryAfterSeconds=1 at capacity, no queue and release on all error paths.
Success is linearized at the synchronous post-Argon2 check; a later lock does not
retroactively cancel an already accepted login while its token write is pending.
Account history is cleared only after the token write succeeds.
