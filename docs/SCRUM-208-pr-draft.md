# SCRUM-208 feat(server): add ranked queue tickets and transactional matchmaking

## Jira

SCRUM-208

## Changes

- Authenticate the existing ranked Socket.IO join/cancel events with verified account access cookies and exact Origin checks. Read identity, Elo and queue time on the server. Keep guest game/room authentication.
- Scope access cookies to `/`, clear the legacy `/api/auth` cookie on Login/Refresh, retain narrow refresh cookies and reconnect ranked commands before sending them so a preceding guest handshake cannot hide fresh account credentials. No lobby UI changes or new payloads.
- Enforce one ACTIVE ticket/account through the existing PostgreSQL partial unique index; map concurrent duplicates to QUEUE_ALREADY_ACTIVE. Restrict cancellation to the verified owner; return NOT_FOUND for absent, foreign or inactive tickets.
- Expand the Elo window from ±200 by 50 every 10 seconds to ±400. Require both players' windows to accept the difference. Prefer the oldest eligible opponent, breaking ties by ticket UUID, with bounded rotating anchor batches.
- Lock/recheck two tickets in a database transaction and consume them only with a real ranked match persisted by an optional transaction consumer. Roll back on consumer failure or a deadline crossed during handoff. Production has no consumer yet and retains ACTIVE tickets; no fake matches or MatchFound events.
- Sweep persisted deadlines in bounded batches and recover from restart using database state. New tickets have expiresAt=null because no queue TTL has been confirmed. Document the provisional symmetric-window decision, which differs from the current mock's max-window policy.
- Add controlled-clock unit tests, real PostgreSQL constraint/concurrency/handoff tests, HTTP Login→Socket.IO tests for both transports and a focused transport reconnection test. Update API/auth documentation; shared contracts and migrations are unchanged.

Dependency/base: [auth PR #104](https://github.com/NghiaHoang2005/Xiangqi-SE214/pull/104), still open at PR creation. This branch starts at its head, which includes the implementation baseline main `ab01d16` and the ranked ticket schema. Target the auth branch while that PR is open; retarget to main after it merges. Main advanced independently after validation; no main changes were merged into this stacked PR. Do not merge the dependency as part of this change.

## How to test

- Run `pnpm lint`, `pnpm build`, `pnpm typecheck` and `pnpm test`.
- Set only `TEST_DATABASE_URL` to an explicitly separate PostgreSQL test database before DB tests; the suites erase it. Never use a development/production database. Without that variable the DB suites skip.
- Configure the existing account secret, exact account Origin and HTTPS cookie settings (or the existing explicit localhost HTTP override). Register/Login, then join from two tabs: one succeeds and one gets QUEUE_ALREADY_ACTIVE. Spoofed identity/Elo/time must have no effect. Cancel with a foreign ID gets NOT_FOUND; cancel without ID affects only the caller's active ticket. Repeated cancellation gets NOT_FOUND.
- Run `pnpm --filter @xiangqi/server test src/modules/ranked src/database/ranked-ticket.db.test.ts src/modules/auth/account-login.e2e.test.ts` for focused HTTP/Socket and PostgreSQL checks. The injected test consumer is a fixture only.
- Verify the production module does not consume compatible tickets without a real consumer. Post-commit account-scoped publication and disconnected-client delivery remain for the ranked match creation task. This is not a ranked end-to-end test.

## Checklist

- [x] Branch name and PR title include the **sub-task** key (`feature/SCRUM-208-ranked-matchmaker`)
- [x] `pnpm lint`, `pnpm build`, `pnpm typecheck` and `pnpm test` pass
- [x] Checked against the parent story's acceptance criteria
- [x] Updated `packages/shared` if events or error codes changed (not needed: contracts unchanged)

## Limits and validation

The original SRS was unavailable (Confluence 403). Jira acceptance criteria and existing contracts/constants were used with the user's approval. Symmetric acceptance and the absence of a default TTL are documented decisions awaiting original SRS/product confirmation. Node HTTP/Socket tests check cookie paths and explicitly select eligible cookies; browser Secure/SameSite behavior and a production HTTPS proxy are not claimed to have been tested here.

Validation on 2026-12-18 (Asia/Saigon):

- `pnpm lint`, `pnpm build` and `pnpm typecheck`: passed. Build was rerun after the PostgreSQL tests exited because Windows locks the Prisma engine DLL while a test process is using it; the sequential rerun passed.
- `pnpm test` with explicit `TEST_DATABASE_URL`: 1,042 tests passed (shared 20, rules 133, web 394, server 495), no skips. After that full run, only additional/strengthened backend tests were added; the final focused run below passed against those final tests.
- Final focused PostgreSQL/HTTP/Socket/queue/auth run: 46 tests passed across 4 files, no skips (18 ranked integration cases, 11 queue policy/scheduler cases, 1 unique-index case, 16 account HTTP regression cases). Controlled race tests observe real PostgreSQL row-lock waiters; the background queue scheduler is disabled in integration tests and invoked explicitly, while its timing/shutdown behavior is unit tested.
- Used only the explicitly named `xiangqi_test` database on `127.0.0.1:55432` in the existing test container. No development/production database reset. No containers were created, stopped or reconfigured.
- Changed files pass Prettier and `git diff --check`. No merges or direct Jira writes were performed.
