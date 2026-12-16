# AI worker API (SCRUM-187)

Import `AiModule` and inject `AiWorkerService`. Call:

```ts
const result = await aiWorkerService.chooseMove(position, difficulty);
// result.move: AiMove | null
// result.completedDepth, result.elapsedMs, result.source: internal diagnostics
```

`Position` and `AiDifficulty` use existing rules/shared contracts. The worker receives a
structured clone, never a Prisma client, Nest service or mutable database state.
Only a genuinely empty legal-move set returns `move: null` (`source: 'no-legal-move'`).
No client event or payload is introduced. `AiService.chooseEasyMove` remains synchronous
and compatible; the worker calls the same extracted Easy function unchanged.

## Difficulty and deadlines

- Easy: existing one-ply evaluation and immediate-win preference.
- Medium: one alpha-beta pass at `AI_BUDGET.MEDIUM.maxPly` (3).
- Hard: successive complete passes at depths 1 through `AI_BUDGET.HARD.maxPly` (5),
  within `AI_BUDGET.HARD.maxMs` (1000 ms).

The monotonic `performance.now()` deadline starts at API entry, before worker creation
and structured cloning. Node worker threads share the process monotonic time origin.
Startup and fallback generation consume this same budget; it is never reset.
The worker passes the deadline predicate to the existing `searchAlphaBeta.shouldStop`.
Only complete passes replace the previous result. An interrupted pass is discarded.
Before searching, the worker prepares the first legal move within the deadline. If
no pass completes, that move is returned with `source: 'fallback'`, depth 0.
Expiration before fallback preparation completes throws `AI_DEADLINE_EXCEEDED`.

Cancellation is cooperative: a rules/move-generation operation between stop checks
may overrun slightly. `elapsedMs` includes startup and worker computation through
result preparation. API wall time also includes message delivery and termination.
A parent watchdog terminates Hard workers at the original deadline + 500 ms grace;
grace is for cancellation/delivery, not extra search time. Results received beyond
this watchdog deadline are rejected. Easy/Medium have no Hard search deadline;
a separate 30-second fault watchdog prevents runaway work and rejects on expiry.

## Capacity, errors and shutdown

Each singleton service admits at most **2** workers, with **0 queued jobs**.
An excess call rejects immediately with `AI_BUSY`; callers decide when to try again.
Capacity remains occupied until worker termination completes. Each call owns its
worker and listeners, so concurrent results cannot be mixed. Finish is guarded once;
late messages/errors cannot settle twice. Timers/listeners/workers are cleaned on
success, protocol error, watchdog expiry, worker error or unexpected exit (including
exit code 0 without a result).

Other errors: `AI_SHUTDOWN`, `AI_INVALID_DIFFICULTY`, `AI_INVALID_RESULT`,
`AI_WATCHDOG_TIMEOUT`, `AI_WORKER_EXIT:<code>`, or the original worker/creation error.
These are internal rejected Errors, not new socket error contracts. Timeout or worker
failure never masquerades as a terminal game. Watchdog failure rejects rather than
inventing a move on the main thread.

Nest module destruction closes admission, rejects pending requests and terminates
workers. Bootstrap enables Nest shutdown hooks for process signals. Callers creating
the service outside Nest must await `onModuleDestroy()`.

## Integration and verification

The match-creation and post-human-move tasks can await this API with a snapshot of
the authoritative position, then validate the still-current match/version before
committing the move. Match creation, thinking events, retries, clocks and AI move
persistence remain responsibilities of those callers.

Run `pnpm build` before tests: production-worker tests intentionally load
`apps/server/dist/modules/ai/ai-worker.service.js` and its sibling `ai.worker.js`,
exactly as shipped by Nest. No source-TypeScript loader is required in production
or in `nest start --watch` output. Docker's existing server image builds and deploys
these files on Node 22; no Dockerfile change is needed.

```sh
pnpm lint
pnpm build
pnpm typecheck
pnpm test
node apps/server/scripts/ai-worker-smoke.mjs
docker build -f apps/server/Dockerfile -t xiangqi-scrum187-worker .
docker run --rm --entrypoint node xiangqi-scrum187-worker scripts/ai-worker-smoke.mjs
```

The smoke script bypasses the normal migration/server entrypoint and needs no database.
It checks legal moves and immutable inputs, and reports elapsed and wall time for
opening, tactical midgame and sparse endgame positions. These are individual engine
samples, not an end-to-end human-to-AI latency percentile. Unit tests use controlled
clocks for cancellation and fake worker events/timers for lifecycle races. Production
tests exercise real workers, snapshot isolation, event-loop progress, crashes,
concurrent admission and shutdown.

### Observed runtime samples

On 2026-12-13, the production Docker image on Node v22.24.0 produced the following
single-run samples on the development machine (rounded milliseconds):

| Position | Difficulty | Completed depth | Elapsed including startup | API wall time |
| -------- | ---------- | --------------: | ------------------------: | ------------: |
| Opening  | Medium     |               3 |                       415 |           437 |
| Opening  | Hard       |               3 |                      1001 |          1008 |
| Midgame  | Medium     |               3 |                       172 |           181 |
| Midgame  | Hard       |               5 |                       662 |           667 |
| Endgame  | Medium     |               3 |                        87 |            91 |
| Endgame  | Hard       |               5 |                       113 |           128 |

Delivery/termination added about 4–22 ms in these samples. Startup is already
included in elapsed time, not separately isolated. Other runs under build/test
load were slower and sometimes completed fewer depths within the same deadline.
These samples are not a throughput, saturation, or p95 guarantee.

### Verification result

`pnpm lint`, `pnpm build`, `pnpm typecheck` and Docker build/smoke passed.
The initial default `pnpm test` run had three frontend UI/clock timing failures
(RoomPage, MatchPage, ReplayPage) while other work was running. The full rerun with
`pnpm test --fileParallelism=false` passed **668 tests**: shared 17, rules 133,
server 185 and web 333. All 37 AI tests passed. In that run, **155 database tests were
skipped** because `TEST_DATABASE_URL` was not loaded into the test process. The value
was present in the root `.env`; Vitest does not load that file automatically.

To run the server suites with the root environment file, first verify that
`TEST_DATABASE_URL` names a disposable test database, then run from `apps/server`:

```sh
node --env-file=../../.env node_modules/vitest/vitest.mjs run
```

These suites reset the database named by `TEST_DATABASE_URL`.

The follow-up run with `.env` explicitly loaded passed **all 340 server tests across
26 files**, including all 155 database tests, with no skips. It used the isolated
`xiangqi_test` database at `127.0.0.1:55432`, confirmed distinct from the application
database. No production/application database was reset.
