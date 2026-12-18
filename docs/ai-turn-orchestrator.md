# AI turn orchestration (SCRUM-191)

The gateway schedules a turn after a newly committed human PVE move, using the committed
match/version. It also schedules from an eligible JoinMatch snapshot, as the existing FE
contract requires. Human retries return the stored Ack without scheduling another turn.
CreateAIMatch and its opening move remain unchanged.

## Transaction and publication boundaries

MatchService deduplicates active work by canonical match ID in this process. Each attempt
enters the gateway's per-match publication queue only to read the row under lock, check
mode/status/version/AI side and timeout, and publish AIThinking. The transaction completes
before publication and before calling AiWorkerService.chooseMove(position, difficulty).
Search never holds a DB lock or the publication queue. Other matches and timeout/resign
operations can proceed while a worker searches.

After search, commit and publication re-enter the same queue. MatchRepository.commitMove
checks timeout, status and expected version under its existing row lock; the rules reducer
validates the move again on the current position. Persistence uses the existing move,
snapshot, capture, clock, ply, version and finalization transaction. AI moves have a new
server UUID and actorType=AI, guestId=null. A stale result cannot modify a newer position.
The row/version checks also prevent duplicate commits from competing callers; process-local
deduplication avoids duplicate searches in the supported single-gateway deployment. Multiple
replicas would require shared publication ordering (already a gateway limitation).

Observed event order is human MoveAccepted, human Ack, AIThinking(attempt=1), then AI
MoveAccepted and, when terminal, GameEnded. Nest sends the Ack before the setImmediate
AI trigger. Each retry emits AIThinking(attempt=2) with the same source version. A timeout
or resign wins under the match lock: its GameEnded is published and a late worker result
is discarded. JoinMatch joins the room and returns its consistent snapshot before its
scheduled AI trigger. FE continues identifying turns using matchId/version; no payload or
shared-contract changes are required.

## Failure policy and lifecycle

The existing docs/api-contract.md AI-turn section specifies the notification policy:
retry one failed search immediately, after a fresh locked eligibility/timeout check, and
emit one AIError(reasonCode=AI_UNAVAILABLE, retryable=true) only after both failures.
Worker rejection (including AI_BUSY/watchdog), null and illegal results are search failures;
none means stalemate. There is no waiting worker queue, fallback move, clock pause, new time
budget or automatic forfeit. Each chooseMove call retains the worker's existing budgets
and admission limit. Clock time continues across both attempts. After final failure the
match remains unchanged and IN_PROGRESS with AI to move until an existing end condition
wins. JoinMatch can explicitly start a fresh two-attempt cycle; no background retry loop
runs. This implementation does not use the contract's optional fatal/stopped mode.

Commit errors are a separate boundary: never retry a transaction with an uncertain outcome.
A fresh locked read emits AIError only if the original turn is still current; if it advanced,
no move is submitted again. If DB access itself remains unavailable, log and stop; a later
JoinMatch reconciles persisted state/history. Delivery exceptions are logged independently
and never trigger search/commit retries or change the human Ack. Missed realtime events are
recovered through the existing JoinMatch history/snapshot behavior.

Shutdown cancels pending gateway callbacks, stops admitting AI turns, invokes the existing
worker shutdown/termination, drains active orchestration and then publication work. Restart
has no durable orchestration recovery: in-flight searches disappear; the next authenticated
JoinMatch on an eligible persisted AI turn starts fresh work, per the FE contract. Existing
clock timestamps remain authoritative, including elapsed downtime. No recovery infrastructure
or schema migration is introduced.

## Verification

Verified on 2026-12-17 with Windows, Node v24.22.3 and PostgreSQL 16.16. The test URL
was explicitly loaded from the repository .env, validated as 127.0.0.1:55432/xiangqi_test,
and confirmed with SELECT current_database() before running destructive migrations/tests.
The development database was not used or modified. Test commands do not automatically
load .env; export TEST_DATABASE_URL explicitly as shown below.

### Acceptance coverage

| Requirement                                                   | Evidence                                                                                                                                                        |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One authoritative AI move after a human PVE move              | PostgreSQL/Socket.IO persisted actorType=AI, guestId=null, version/ply, clock and snapshot checks                                                               |
| Human retries, multiple sockets and concurrent triggers       | Two sockets submit the same move concurrently; JoinMatch during search; one worker call and one AI row                                                          |
| No AI for PVP/ranked, finished matches or another side's turn | Orchestrator eligibility tests and gateway trigger guards                                                                                                       |
| No transaction/publication lock during search                 | An independent real PostgreSQL transaction acquires the same row lock while the controlled worker is blocked                                                    |
| Stale result and timeout/resign races                         | Real PostgreSQL version change, timeout and resign during search; no late AI row                                                                                |
| Search retry and final failure                                | Real Socket.IO/PostgreSQL cases: first failure then success, both unavailable, AI_BUSY, null and illegal results; attempts 1/2 and exact final AIError contract |
| Clock continues without resetting                             | Both search failures leave the committed human clock reference unchanged; timeout is checked under the commit lock                                              |
| Terminal event order and idempotency                          | Real AI checkmate: human MoveAccepted, AIThinking, AI MoveAccepted, one GameEnded; human retry returns its original Ack                                         |
| Search/commit/delivery separation                             | Controlled uncertain transaction response and delivery failures never resubmit the AI move; successful human Ack is preserved                                   |
| Reconnect, shutdown and worker lifecycle                      | JoinMatch scheduling/deduplication, active-turn shutdown, production worker termination and admission-limit tests                                               |
| Real worker integration                                       | Production-worker orchestration smoke plus the full PostgreSQL/Socket.IO benchmark below                                                                        |

Test files: apps/server/src/modules/match/ai-turn.test.ts,
apps/server/src/gateway/move-accepted.test.ts and move-accepted.e2e.test.ts,
plus the existing repository, clock, finalization and worker suites.

The latest full workspace run after merging main passed **1000 tests**: shared 20, rules 133, backend 483, frontend 364.
All database suites ran on an isolated disposable PostgreSQL container during the merge validation, leaving other workspaces and their database configuration untouched. The opt-in AI benchmark was the sole skip in that run; it
had already passed separately on the original implementation commit 2a25d44. Workspaces and test files ran sequentially to avoid
frontend mock/timing noise and benchmark interference. No frontend changes were needed.
Lint, build and typecheck passed; build preceded production-worker tests.

### Human-to-AI latency

The benchmark results below were measured on commit 2a25d44; the conflict-resolution rerun did not repeat the 900-sample benchmark or change worker budgets. The benchmark uses the built production AiWorkerService, real PostgreSQL transactions and
an actual authenticated Socket.IO client. Each workload uses five warmups followed by
100 measured, sequential, fresh PVE matches: **900 measured samples and 45 warmups** across
three positions and three difficulty levels. It validates exactly one persisted AI move
per match. No other test workload ran concurrently with the benchmark.

Timing starts immediately before client SubmitMove and ends when the client receives the
AI MoveAccepted. This conservatively includes the human transaction, AI orchestration/search,
AI transaction and network publication, rather than timing only worker search. p95 is the
nearest-rank 95th percentile (sorted sample at index 94 of 100).

| Position | Difficulty | p50 (ms) | p95 (ms) | Max (ms) |
| -------- | ---------- | -------: | -------: | -------: |
| Opening  | Easy       |    219.0 |    256.6 |    284.5 |
| Opening  | Medium     |    411.4 |    450.2 |    564.6 |
| Opening  | Hard       |   1069.5 |   1121.1 |   1311.2 |
| Midgame  | Easy       |    202.7 |    254.7 |    304.2 |
| Midgame  | Medium     |    246.0 |    309.3 |    355.8 |
| Midgame  | Hard       |    674.2 |    726.9 |    807.5 |
| Endgame  | Easy       |    207.2 |    250.8 |    358.8 |
| Endgame  | Medium     |    191.0 |    229.6 |    287.7 |
| Endgame  | Hard       |    231.7 |    278.6 |    329.9 |

All nine workload assertions passed the **p95 <= 2000 ms** acceptance target. The slowest
group was Opening/Hard at 1121.1 ms p95. These measurements characterize the documented
local sequential workloads; they do not establish a production SLA under arbitrary load
or guarantee that retries finish within the same latency. Worker budgets and admission
limits were unchanged. Positions and assertions are in move-accepted.e2e.test.ts.

### Reproduce safely

TEST_DATABASE_URL must identify a disposable test database: the suites wipe it. This example
loads only that variable, without printing credentials or substituting DATABASE_URL.

```powershell
$entry = Get-Content .env | Where-Object { $_ -match '^\s*TEST_DATABASE_URL\s*=' } | Select-Object -Last 1
if (!$entry) { throw 'Missing TEST_DATABASE_URL' }
$env:TEST_DATABASE_URL = ($entry -split '=', 2)[1].Trim().Trim('"').Trim("'")
if (([uri]$env:TEST_DATABASE_URL).AbsolutePath -ne '/xiangqi_test') { throw 'Unexpected test database' }
$env:npm_config_workspace_concurrency = '1'
pnpm lint
pnpm build
pnpm typecheck
pnpm test --fileParallelism=false
$env:AI_TURN_BENCHMARK = '1'
pnpm --filter @xiangqi/server exec vitest run src/gateway/move-accepted.e2e.test.ts -t 'measures human submission'
```

The benchmark is opt-in to keep normal CI duration bounded. Its filtered invocation skips
the other cases, which were already exercised in the full workspace run above.
