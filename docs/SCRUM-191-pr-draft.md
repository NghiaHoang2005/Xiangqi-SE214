## Jira

SCRUM-191

## Changes

- Schedule one active PVE AI turn after a newly committed human move and resume eligible turns on JoinMatch, preserving the existing FE contracts and match-creation/opening responsibilities.
- Search outside database row locks and the gateway publication queue. Commit through the existing authoritative move transaction with timeout, version, turn and Rules Engine checks, actorType=AI and guestId=null.
- Retry search once, emit final AI_UNAVAILABLE, isolate delivery and uncertain commit failures, and stop/drain orchestration during shutdown.
- Add controlled race tests, multi-socket PostgreSQL integration cases and a real-worker end-to-end latency benchmark. Document retry, restart and recovery policies without schema or frontend changes.

## How to test

- pnpm lint, pnpm build and pnpm typecheck passed. Build precedes production-worker tests.
- With TEST_DATABASE_URL explicitly loaded from .env and confirmed as the disposable xiangqi_test database: pnpm test --fileParallelism=false passed 1000 tests after merging main (shared 20, rules 133, backend 483, frontend 364), with workspace concurrency set to one. All DB suites ran; only the separately invoked opt-in benchmark was skipped in that run.
- The opt-in PostgreSQL/Socket.IO/production-worker benchmark passed on the original implementation commit 2a25d44: 5 warmups + 100 measured fresh matches per position/difficulty, totaling 900 measured samples. All 9 workload p95 values are below 2000 ms; the slowest is Opening/Hard at 1121.1 ms (max 1311.2 ms).
- Verify duplicate human submissions from two sockets, stale results, timeout/resign while searching, one search retry, final unavailable/busy/null/illegal errors, terminal MoveAccepted before one GameEnded, and uncertain commit/delivery failures. The main integration also verifies GameEnded before RatingUpdated with no rating metadata in GameEnded, and updates gateway test-double cleanup hooks.
- See docs/ai-turn-orchestrator.md for exact reproduction commands, acceptance coverage, all percentile results and the local sequential workload limits. No external AI service is used.

## Checklist

- [x] Branch name and PR title include the **sub-task** key (feature/SCRUM-191-ai-turn-orchestrator)
- [x] pnpm lint, pnpm build, pnpm typecheck and pnpm test pass (test flags/environment described above)
- [x] Checked against the parent story's acceptance criteria
- [x] Updated packages/shared if events or error codes changed (existing contracts reused unchanged)
