Title: SCRUM-187 feat(server): add bounded AI workers and iterative deepening

## Jira

SCRUM-187

## Changes

- Add `AiWorkerService.chooseMove(position, difficulty)` backed by isolated Node workers,
  with a two-worker limit and immediate overload rejection (no queue).
- Reuse existing alpha-beta: Medium searches three ply; Hard deepens from one to five
  ply within the shared 1000 ms budget, measured from API entry including worker startup.
- Keep only completed passes, prepare a legal fallback inside the worker budget, and
  distinguish terminal positions from deadline/worker failures.
- Clean workers, listeners and timers on completion, errors, watchdog expiry and Nest
  shutdown. Preserve the existing Easy API and algorithm through a shared pure function.
- Document the internal API and integration boundary, and add production-build worker
  tests, deterministic deadline/lifecycle tests and a database-free smoke script.

## How to test

- Run `pnpm lint`, `pnpm build`, `pnpm typecheck` and `pnpm test --fileParallelism=false`.
  Build before testing: production-worker tests load the compiled JavaScript worker.
- Run `node apps/server/scripts/ai-worker-smoke.mjs` for legal-move/immutability checks
  and elapsed/wall timings on opening, midgame and endgame fixtures.
- Build with `docker build -f apps/server/Dockerfile -t xiangqi-scrum187-worker .`, then run
  `docker run --rm --entrypoint node xiangqi-scrum187-worker scripts/ai-worker-smoke.mjs`.
  This bypasses migrations and uses no database.
- From `apps/server`, run `node --env-file=../../.env node_modules/vitest/vitest.mjs run`
  to load the root `.env` explicitly and execute the database suites. Verify that
  `TEST_DATABASE_URL` points to a disposable test database: these suites reset it.
  Verified locally against isolated `xiangqi_test`: **340 server tests passed across
  26 files**, including all 155 database tests, with no skips.
- The initial parallel `pnpm test` run hit three frontend UI/clock timing failures
  (RoomPage, MatchPage and ReplayPage). The complete serial rerun passed: 668 tests,
  with 155 database tests skipped because the environment file had not been loaded.
  No frontend code is changed.
- Hard cancellation is cooperative between existing search/rules operations. Worker
  cleanup and delivery add overhead beyond the search deadline. Engine fixture timings
  do not establish an end-to-end latency percentile.

## Checklist

- [x] Branch name and PR title include the **sub-task** key (e.g. `feature/SCRUM-187-ai-worker-budget`)
- [ ] `pnpm lint`, `pnpm build`, `pnpm typecheck` and `pnpm test` pass
- [x] Checked against the parent story's acceptance criteria
- [x] Updated `packages/shared` if events or error codes changed (not applicable: no shared contract changes)

Lint, build, typecheck and the complete serial test run pass. The aggregate default-test
checkbox remains open because the initial default run had the frontend timing failures
listed above. All 37 AI tests pass, including native-worker watchdog and production tests.
The follow-up database-enabled server run passed all 340 tests with no skips.
