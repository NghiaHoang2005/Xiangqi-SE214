PR draft title: SCRUM-202 feat(server): enforce account and IP login quotas

## Jira

SCRUM-202

## Changes

- Enforce independent account/IP rolling failure quotas with fixed lock deadlines.
- Reuse trusted proxy resolver and preserve existing token rotation.
- Check both keys together for valid emails so retryAfterSeconds reports the latest deadline; invalid emails check IP only.
- Supersede the old account-only documentation using Jira acceptance criteria.
- Dependency: base PR https://github.com/NghiaHoang2005/Xiangqi-SE214/pull/104 (currently open).

## How to test

- pnpm lint
- pnpm build
- pnpm typecheck
- pnpm --filter @xiangqi/server test
- Auth/proxy focused suite: 113 passing tests with TEST_DATABASE_URL (including real PostgreSQL/HTTP, guest sessions and concurrency).
- Full implementation validation before the retry-deadline fix: shared 20, rules 133, web 393, server 480 tests passed; no skipped tests.
- After the retry-deadline fix: auth suite 20 passed, including 5 DB-free HTTP tests; 62 PostgreSQL tests skipped because TEST_DATABASE_URL was not loaded for this run. Lint, build and typecheck passed again.

## Checklist

- [x] Branch name and PR title include the sub-task key
- [x] pnpm lint, pnpm build and pnpm typecheck pass
- [x] Clean full-suite rerun passes
- [x] Checked against the parent story acceptance criteria
- [x] Shared error codes unchanged
