# SCRUM-223 | Backend performance review

**Decision: keep the current backend.** The standard US-47 workload passed on
`dbab219`. Even the slowest observed move took 121 ms against a 500 ms p95
budget. No measured failure justified changing transaction boundaries, adding
an index or reducing AI search time.

## Independent run

The summary timestamp was 2026-12-19 18:31:41 UTC. The load generator and server
shared a Windows host (10.0.26300, Intel Core i5-12500H, 16 logical CPUs,
15.71 GiB visible RAM). Node.js 24.22.3 ran the compiled NestJS server against
a freshly migrated PostgreSQL 16.16 container on port 55323. The client was
k6 2.0.0 using Socket.IO over WebSocket, without a browser or proxy.

All times are milliseconds. The p95 limits come from US-47 (SCRUM-108).
The driver evaluates overall socket RTT. Loaded RTT also passed separately.

| Measurement                   | Samples |     p50 |     p95 |     p99 |  Max | p95 limit | Result    |
| ----------------------------- | ------: | ------: | ------: | ------: | ---: | --------: | --------- |
| Socket RTT                    |      65 |       1 |   11.80 |   17.16 |   21 |       100 | PASS      |
| RTT before load               |      30 |    0.50 |    3.55 |    4.71 |    5 |           | Reference |
| RTT under load                |      35 |       2 |   12.90 |   18.96 |   21 |       100 | PASS      |
| SubmitMove to MoveAccepted    |    1000 |      64 |     109 |     118 |  121 |       500 | PASS      |
| Reconnect including JoinMatch |      40 |     121 |  140.05 |  143.44 |  145 |      2000 | PASS      |
| AI response                   |      18 |  587.50 | 1100.65 | 1148.93 | 1161 |      2000 | PASS      |
| AI easy                       |       6 |  269.50 |  299.25 |  299.85 |  300 |           | Reference |
| AI medium                     |       6 |  587.50 |  656.75 |  669.75 |  673 |           | Reference |
| AI hard                       |       6 | 1072.50 | 1143.25 | 1157.45 | 1161 |           | Reference |

At 120 ms pacing, 40 clients completed 20 concurrent PVP games of 50 plies.
All 1,000 moves committed, all 40 reconnects at plies 19 and 36 completed,
and one AI virtual user completed 18 turns. The driver reported zero load
errors and 100% state hash convergence. PostgreSQL showed 20 finished PVP
and 18 finished PVE games after teardown. No warnings or errors were found
in the server's structured logs.

## Comparison with QA

These earlier p95 values come from the [QA report](../qa/SCRUM-222-load-test.md).
Only the standard k6 scenario was repeated for this review.

| Earlier run                         |   Move | Reconnect |      AI |
| ----------------------------------- | -----: | --------: | ------: |
| Standard k6                         |     60 |     78.05 | 1080.10 |
| Burst k6, zero pacing, two AI users | 214.05 |       339 | 1258.75 |
| Node Socket.IO client               |  56.54 |    135.64 | 1072.56 |

Move and reconnect latencies exceeded the earlier standard measurements.
Loaded RTT also rose from 2.60 to 12.90 ms. Host conditions and runtime
versions differ, so the difference cannot be attributed to a code regression
without rerunning both revisions on the same host.

## Backend assessment

- **Moves.** MatchRepository locks the match row, checks move identity and
  persists the move in the transaction. The Ack and MoveAccepted both had a
  p95 of 109 ms. Opponent delivery measured 106 ms across 960 connected
  samples. The remaining 40 moves occurred during planned disconnects.
  Keep commit-before-acknowledgement and per-match serialization.
- **Recovery.** MatchService reads moves after `afterPly` through the snapshot
  ply under the match lock. JoinMatch alone measured 110.05 ms p95. Each
  reconnect recovered one missed move. Large history gaps remain untested.
- **AI.** The hard level was slowest. AiWorkerService limits active searches
  to two workers. The standard run used one AI user and cannot establish
  behavior at saturation. Six samples per difficulty give limited tail precision.

This run measures local latency, not WAN, TLS, browser rendering or sustained
memory use. It does not isolate SQL timings or lock waits. If a same-host
repeat misses a target with RTT within budget, measure lock waits and query
time before changing persistence, or profile worker startup and search time
for AI delays. No backend changes were made, so there is no before/after gain.

## Regression checks and separate AI benchmark

Lint, build and typecheck passed. The workspace test run had 1,166 passes,
one timeout (the access isolation case in security-privacy.e2e.test.ts) and
one opt-in benchmark skipped. All seven security tests passed on an isolated
rerun with the original timeout. The full suite was not repeated.

The skipped benchmark passed separately with PostgreSQL and built workers.
Each cell is the p95 in ms from human submission to AI publication for
100 samples after five warmups, without the concurrent k6 workload.

| Position |  Easy | Medium |   Hard |
| -------- | ----: | -----: | -----: |
| Opening  | 263.1 |  463.6 | 1111.8 |
| Midgame  | 239.7 |  286.9 |  722.3 |
| Endgame  | 267.3 |  239.2 |  262.8 |

To reproduce after building, set TEST_DATABASE_URL to a dedicated test
database (the suite resets it), then run in a separate PowerShell session:

```powershell
$env:AI_TURN_BENCHMARK = '1'
pnpm --filter @xiangqi/server test src/gateway/move-accepted.e2e.test.ts -t 'measures human submission'
```

## Reproduction

Use the [QA setup](../qa/SCRUM-222-load-test.md) for a disposable PostgreSQL
instance. Run these commands from the repository root with its DATABASE_URL
in the server shell. Keep the test suite and demo databases separate.

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @xiangqi/server exec prisma migrate deploy
$env:SERVER_PORT = '3222'
node apps/server/dist/main.js
```

In a second terminal, check readiness and run the unchanged standard driver.

```powershell
Invoke-RestMethod http://127.0.0.1:3222/api/ready
node scripts/load-test/run-load-test.mjs --driver k6 --base-url http://127.0.0.1:3222 --out scripts/load-test/results/223-local.json
```

Compare the summary's workload counts and convergence before interpreting
percentiles. Stop the server and disposable container after collecting results.
