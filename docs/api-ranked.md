# Ranked queue backend

## Source and scope

SCRUM-208 implements queue admission, cancellation and transactional pairing only.
Jira's parent acceptance criteria, `packages/shared/src/constants.ts`,
`packages/shared/src/ranked.ts` and the existing ranked lobby are the available
sources. The original SRS was inaccessible (Confluence returned 403); the decisions
below are implementation policy, not quotations from UC-18 or BR-30/31.

The dependency is the open auth PR [#104](https://github.com/NghiaHoang2005/Xiangqi-SE214/pull/104).
Branch `feature/SCRUM-208-ranked-matchmaker` starts at its head `cdf849c`, which
already contains the implementation baseline main `ab01d16`, the ranked ticket migration (#99) and
ranked account match references. No migrations or copied auth implementation are added.

## Authentication and transport

Use the existing `JoinRankedQueue` and `CancelRankedQueue` Socket.IO events.
Only `xq_account_access` verified by `AccountTokens.verify` authenticates these
events. Payload/handshake account IDs, Elo and timestamps are ignored. Each command
checks access expiry and exact handshake Origin against `ACCOUNT_ORIGIN`.
Guests, missing/invalid/expired tokens and foreign Origins receive an Ack with
`ACCESS_DENIED`. No change is made to guest game/room authentication.

Login and Refresh now delete the legacy access cookie at `/api/auth` and issue the
access cookie at `/`. It remains HttpOnly, Secure and SameSite=Strict (the existing
explicit local HTTP override still applies). Refresh cookies remain at `/api/auth`.
Refresh denial clears access cookies at both paths and the narrow refresh cookie.
Root scope is necessary for `/socket.io`; CORS alone does not protect WebSockets,
so ranked commands enforce Origin. Existing sessions require Login or Refresh once
to obtain the root cookie. Same-origin Vite and nginx preserve the Socket.IO path.

An established socket retains its handshake cookies. The real service reconnects
before join/cancel, sharing concurrent ranked connection attempts. This minimal
transport change picks up Login/Refresh cookies without changing the lobby or
payloads. It does not implement automatic account recovery: expired access must
first be refreshed through the existing account service. Guest bootstrap is not
account refresh. Account changes in another tab apply at the next handshake;
existing sockets remain authenticated by their original access token until expiry.

## Commands

Requests keep the shared `requestId` envelope. Responses use `Ack<T>` including
`requestId` and `ApiError.requestId`. Successful join returns `RankedTicketView`.
The account's database Elo is snapshotted in the ticket; `queuedAt` comes from the
injectable server clock. Client-provided identity/Elo/wait time has no effect.
The partial unique index is the final arbiter for concurrent admission. P2002
becomes `QUEUE_ALREADY_ACTIVE`; retries do not reset queue time. No foreign ticket
or account details are included in errors.

Cancel accepts optional `ticketId`. Without it, cancel the authenticated account's
active ticket (the existing lobby uses this after `QUEUE_ALREADY_ACTIVE`). With it,
both account and ticket must match. Success returns `{ticketId,status:'CANCELLED'}`.
Missing/foreign/cancelled/matched/timed-out tickets all return `NOT_FOUND` with
`No active ranked queue ticket`; repeated cancellation is not a second success.
Malformed IDs return `VALIDATION_FAILED`. Expired tickets become TIMED_OUT before
returning NOT_FOUND; that expiry is committed. Join expires the account's overdue
ticket before attempting admission.

Only the requesting socket receives an Ack. There is no queue broadcast, extra
state event, fake game or MatchFound publication. Other tabs recover via duplicate
join and cancel-without-ID. Disconnect does not cancel a persisted ticket; the
existing lobby attempts cancellation on unmount, but crash/offline delivery is not
guaranteed. A reconnect or restart never silently resets queuedAt or consumes tickets.

## Pair selection and lifecycle policy

Radius is ±200 initially, +50 at 10, 20, 30 and 40 seconds, capped at ±400.
The clock and queuedAt are server-owned. A pair is eligible only when **both**
windows contain the Elo difference (`difference <= min(radiusA,radiusB)`), both
tickets are ACTIVE, neither deadline has passed and accounts differ. This symmetric,
conservative acceptance rule is provisional pending SRS confirmation. The FE mock
uses `max(radiusA,radiusB)` instead; it is not evidence of SRS wording. The mock and
lobby remain unchanged. Unit and PostgreSQL tests pin the backend choice.

Each sweep visits up to 32 ACTIVE anchors ordered by queuedAt then ticket UUID.
For each anchor it chooses the oldest eligible opponent, breaking equal times by
ticket UUID rather than Elo proximity. A keyset cursor rotates anchor batches,
including incompatible old tickets, before restarting at the oldest. Consequently
priority is oldest-first within each pass/batch, not a globally strict FIFO order
under concurrent writes. Opponent queries use the full active queue, so batch
boundaries do not prevent pairing. Cross-process contention can defer an attempt
until another pass. This is a deterministic policy for a fixed database/clock;
concurrent admission/cancellation naturally changes the snapshot.

The 1-second worker starts an immediate database sweep, prevents overlapping local
runs, clears its timer and awaits its current sweep at shutdown. Expiry updates
at most 128 overdue tickets per pass using row locks and SKIP LOCKED. Pairing has
at most 32 transactions per pass, each locking at most two tickets; candidate SQL
can inspect more rows to find the oldest eligible opponent. There is no Redis or
per-request timeout timer. On restart, the worker uses persisted status, queuedAt
and expiresAt with a fresh cursor.

No queue timeout duration is specified in the available sources. New tickets use
`expiresAt=null`: no automatic deadline, including after restart. This is an
explicit unresolved product/SRS decision, not a completed timeout policy. An
existing non-null deadline is honored by join, cancel, expiry sweep and pairing,
including equality at the deadline. Reaching ±400 does not expire a ticket.

## Transaction handoff for SCRUM-212

`RANKED_MATCH_CONSUMER` is an optional Nest token. To connect production creation,
provide it in `RankedModule` (or import a module exporting it into that module),
implementing `RankedMatchConsumer.createMatch(tx, [ticketA,ticketB])`.
The callback must use **only the supplied transaction client** to create the real
ranked match and return its UUID. It must not mutate tickets, publish events, wait
on timers or perform network calls. Match creation, side assignment, clocks and
publication belong to SCRUM-212, not this implementation.

`matchAnchor` uses a PostgreSQL transaction advisory lock (`208,1`) to serialize
selectors across processes, without relying on a process mutex. It then locks both
ticket rows in UUID order, reloads and rechecks eligibility after acquiring locks,
invokes the consumer, checks the returned match's ranked mode, running state and
two account references, rechecks deadlines, and links/marks exactly two ACTIVE
tickets MATCHED. The match FK and count check protect the handoff. Callback errors,
invalid matches or expired deadlines roll back the match and both ticket updates.
The final eligibility check is the consumption decision point; cancellation and
expiry cannot change the locked rows until the transaction ends. DB transaction
timeouts remain Prisma's existing defaults; no lock is held while awaiting a timer
or network operation in production.

Cancel locks the owned active ticket, rechecks its deadline under the lock and
updates it. Expiry locks rows as part of its atomic update. If either wins first,
the matchmaker recheck prevents creation. If matching wins, cancellation returns
NOT_FOUND and expiry cannot turn MATCHED into TIMED_OUT. A deadline crossed during
the consumer callback rolls back creation; a later sweep persists timeout.

With no consumer registered (current production configuration), pairing does not
run and never marks tickets MATCHED. Expiry still runs. Test consumers create only
controlled fixture matches in a separately named PostgreSQL test database.

SCRUM-212 must add post-commit, account-scoped MatchFound delivery: `matchAnchor`
resolves with matchId only after transaction commit. The current sweep discards
that result and publishes nothing; SCRUM-212 must wire the committed result to
its publisher and define delivery/recovery for disconnected clients. This is not
a production ranked end-to-end flow. No durable outbox/delivery guarantee is added.

## Verification

Backend tests use the injectable AccountClock, without real timeout sleeps.
`ranked.e2e.test.ts` covers actual HTTP Login plus Socket.IO WebSocket and polling,
Path-aware cookie selection, auth rejection, spoofed payloads, concurrent joins,
cancel ownership, persistence/reconstruction, deterministic opponents, PostgreSQL
selector/row-lock races, atomic handoff and rollback. The Node HTTP/Socket tests
check Set-Cookie and select the path-eligible cookie explicitly; they do not prove
browser Secure/SameSite enforcement or a production HTTPS proxy deployment.

Only use `TEST_DATABASE_URL` naming a separate test database: these suites reset it.
Without it, DB suites skip; never substitute DATABASE_URL. The existing database
test guard rejects databases without a test name segment and rejects equality with
DATABASE_URL. The transport test verifies reconnection precedes ranked events.
