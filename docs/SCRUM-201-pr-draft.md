# SCRUM-201 feat(auth): add login, token rotation and session restoration

## Jira

SCRUM-201

## Changes

- Add `POST /api/auth/login`, `POST /api/auth/refresh` and access-cookie verification through `GET /api/auth/me`, preserving the existing AccountView/error contracts and guest authentication.
- Verify Register's Argon2id hashes and normalized emails; use one precomputed dummy hash for unknown accounts and the same 401 response for invalid credentials.
- Issue HS256 access cookies for 15 minutes with a required environment secret and strict claim validation. Store only SHA-256 hashes of 256-bit random refresh tokens.
- Rotate refresh tokens in an explicit Read Committed PostgreSQL transaction under an account-row lock. Reuse commits whole-family revocation before returning 401. Absolute family expiry is 30 days, with persistent or browser-session cookies according to remember.
- Require the configured same-origin Origin and JSON requests for Login/Refresh. Default to Secure, HttpOnly, SameSite=Strict account cookies; document the explicit local HTTP override and Compose settings.
- Add HTTP/PostgreSQL tests for concurrency, reuse, rollback, ambiguous commit, cookie flags, expiry, safe logging and Register/guest regression. Require a separately named test database before destructive test resets.
- Restore remembered sessions through the existing account service: valid access avoids refresh; null Me triggers a JSON Refresh under an origin-wide Web Lock after rechecking Me. Single-flight merges callers within a tab, and existing AppLayout guards protect newer login/logout state. No UI changes are needed.
- Use the same Web Lock for Login and Refresh through complete response consumption, so a delayed refresh Set-Cookie cannot overwrite a later Login. Invalidate recovery generations at Login start/settlement, wait for pending Login before new Me reads, and prevent stale finally handlers from clearing a newer single-flight promise. Only one Login is accepted per tab; overlapping attempts fail before HTTP. No nested lock acquisition is used.
- Document future lockout integration points without implementing lockout, rate limits, logout or password reset. No migration is needed.

## How to test

- Configure `ACCOUNT_TOKEN_SECRET` with at least 32 random bytes and `ACCOUNT_ORIGIN` with the exact public HTTPS origin. For local Vite HTTP only, use `ACCOUNT_ORIGIN=http://localhost:5173` and `ACCOUNT_COOKIE_INSECURE_LOCAL=true` outside production.
- Register an account, then POST JSON `{ email, password, remember }` to `/api/auth/login` with the configured Origin. Expect AccountView and two HttpOnly cookies, with no tokens in JSON.
- POST JSON `{}` to `/api/auth/refresh` with the refresh cookie and Origin. Use the replacement token successfully, then replay an older family member: expect 401, cleared account cookies and persisted family revocation.
- Open two tabs with expired access and call AccountService.me() concurrently: both restore the account with only one rotation. Reloading the app after 15 minutes restores the remembered account through bootstrap. The service rechecks Me after acquiring the shared lock.
- Hold a Refresh response pending, then request Login for another account: Login must remain queued until Refresh finishes. After Login succeeds, Me and the Login tab's store must reflect the new account. A late previous Me response must reject as superseded, and subsequent Me calls must not share its old single-flight promise. Failed operations must release exclusion so the next Login can proceed.
- Direct concurrent Refresh calls still enforce strict reuse: at most one succeeds, and reuse revokes the successor. A lost committed response followed by a retry requires login again. The service does not automatically retry failed requests.
- Run `pnpm lint`, `pnpm build`, `pnpm typecheck`, and `pnpm test` with the repository-root `.env` loaded. `TEST_DATABASE_URL` must target a separate database whose name contains a test segment; tests erase it. Local validation details are recorded below.

## Checklist

- [x] Branch name and PR title include the **sub-task** key (`feature/SCRUM-201-login-token-rotation`)
- [x] `pnpm lint`, `pnpm build`, `pnpm typecheck` and relevant account/bootstrap/auth tests pass (commands and scope below)
- [x] Checked against the parent story's acceptance criteria (rate limiting remains a separate task)
- [x] Updated `packages/shared` for token lifetime constants; request/response/error shapes are unchanged

## Limits and follow-up

- Access tokens issued before family revocation remain valid until their 15-minute expiry.
- GET Me verifies access only; AccountService.me() coordinates recovery through POST Refresh. Logout/password reset remain separate tasks.
- Recovery requires Web Locks in a secure context. Browsers without Web Locks fail safely with an operational error, leaving state untouched and avoiding uncoordinated rotation; valid access and explicit login remain available.
- Overlapping Logins in one tab are rejected before HTTP. Without Web Locks, ordinary Login and local generation guards still work, but exclusion between Logins in different tabs is unavailable. Stores are not globally synchronized when another tab logs in; coordinated cookie mutations and fresh reads are the scope of this change.
- Retain revoked family members until their deadline for reuse detection. Future family-revocation writers must use the same account-row locking convention.
- The story mentions account/IP rate limits while the existing FE contract describes account-based lockout. The rate-limit task must resolve this; this change only identifies normalized email and credential-result integration points.
- Browser validation uses local Vite ingress with the explicit insecure-local cookie setting, not a production HTTPS/nginx deployment.

## Local validation (2026-12-17)

- `pnpm lint`, `pnpm build`, and `pnpm typecheck`: passed on the final implementation.
- Final race-fix validation: `pnpm --filter @xiangqi/web test` passed all 393 frontend tests (45 files), including 22 account service/wrapper cases, 7 bootstrap guards and the existing LoginPage/API wrapper tests. No tests were skipped.
- With root `.env` loaded, `pnpm --filter @xiangqi/server test src/modules/auth/account-login.e2e.test.ts src/modules/auth/account-tokens.test.ts` passed 20 tests: all 16 real HTTP/PostgreSQL cases and 4 access-token unit cases. No tests were skipped. The full root suite was not rerun after this frontend-only race fix; backend implementation remains unchanged.
- Real-browser smoke check passed with Edge 159.0.4402.55 through Vite and PostgreSQL: valid access performs no refresh; four concurrent Me calls across two tabs produce one rotation with one active family member; a full AppLayout reload after controlled access expiry restores the account. A server-side response gate then held Refresh before sending Set-Cookie: Login stayed queued in both same-tab and cross-tab scenarios. After release, fresh Me/cookies and the Login tab's store agreed on the new account; superseded recovery could not overwrite the same-tab Login. The browser accepted/sent HttpOnly cookies with the expected path/SameSite settings; application JavaScript could not read them. This used a one-off Playwright-core harness outside the repository, not part of `pnpm test`.
- Used only the separately configured `TEST_DATABASE_URL`, naming `xiangqi_test`; no development database reset. Started the existing test container on its configured local port for validation and stopped it afterward.
- Changed files pass Prettier and `git diff --check`. Default `pnpm format:check` reports existing Windows CRLF checkout differences; `pnpm exec prettier --check . --end-of-line auto` passes the entire repository.
