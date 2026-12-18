# API contract: guest session, rooms, match start, moves

Covers US-11 (SCRUM-72), US-13 (SCRUM-74), US-14 (SCRUM-75), the moves of US-20..22
(SCRUM-81..83), the match end of US-17 / US-23 (SCRUM-78, SCRUM-84), the AI match setup of US-33
and the AI turn of US-34 (SCRUM-95).
The types live in `packages/shared` (`guest-session.ts`, `room.ts`, `match.ts`, `events.ts`, `errors.ts`);
this page explains them. **If this page and the types disagree, the types win**: change the
types first, then this page.

## Conventions

- REST is under `/api`, Socket.IO on the same origin (Vite proxy in dev, nginx in Docker).
- Every client → server socket event may carry `requestId` and is answered with `Ack<T>`:
  `{ ok: true, requestId, data }` or `{ ok: false, requestId, error: ApiError }`.
- `ApiError = { code, message, requestId?, details? }`. `details` is new: for
  `VALIDATION_FAILED` it carries `{ field, allowed }` so the UI can list valid values.
  On the server, pass it as the 4th argument of `DomainException`.
- Times are ISO 8601 strings; durations are milliseconds.

## 1. Guest session (US-11) — REST

| Method & path                 | Body                    | Success                       | Errors                                               |
| ----------------------------- | ----------------------- | ----------------------------- | ---------------------------------------------------- |
| `POST /api/guest-session`     | `{ nickname?: string }` | `201` new / `200` reused (A1) | `400 VALIDATION_FAILED` (`details.field = nickname`) |
| `GET /api/guest-session/me`   | —                       | `200`                         | `401 ACCESS_DENIED` (no or expired cookie)           |
| `PATCH /api/guest-session/me` | `{ nickname: string }`  | `200`                         | `400 VALIDATION_FAILED`, `401 ACCESS_DENIED`         |

All success bodies are `GuestSessionView = { guestId, nickname, expiresAt }`.

- Cookie `xq_rt`: `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=30 days`. Value is a
  random 32-byte (256-bit) token, base64url. The DB stores only its SHA-256
  (`guest_session.reconnect_token_hash`). The token never appears in a body or URL.
- `POST` with a valid cookie reuses that session (A1) and ignores `nickname` unless the session has
  none. Every authenticated request extends `expiresAt` by 30 days (CFG-07).
- `guestId` is a random UUID (not sequential) and is safe to show to the client.
- Nickname: `normalizeNickname()` then `isValidNickname()` (2–20 code points). Both sides use
  the same helpers; empty means "no nickname".
- Socket.IO authenticates from the same cookie at handshake. A socket without a valid
  session gets `ACCESS_DENIED` on every event.

**Client boot (SCRUM-139):** `POST /api/guest-session` → store `{ guestId, nickname }` →
`connectSocket()`.

## 2. Create room (US-13) — socket `CreateRoom`

Request `CreateRoomRequest = { timeControl, preferredSide }` → Ack `RoomView`.

- `timeControl` must be one of `TIME_CONTROL_PRESETS` (check with `isTimeControlPreset`).
  Otherwise `VALIDATION_FAILED` with `details = { field: 'timeControl', allowed: TIME_CONTROL_PRESETS }` (E1).
- `preferredSide` must be one of `SIDE_PREFERENCES`; otherwise `VALIDATION_FAILED` with
  `details = { field: 'preferredSide', allowed: SIDE_PREFERENCES }`.
- `RANDOM` is resolved at creation, so `hostSide` is always `RED` or `BLACK`.
- `roomId`: 32 random bytes, base64url (43 chars). `joinCode`: 8 chars from
  `JOIN_CODE_ALPHABET`; regenerate on unique collision.
- The server joins the host's socket to the Socket.IO room `room:<roomId>`.
- Invite link: `/room/:roomId` (`paths.room`).

## 3. Join room (US-14) — socket `JoinRoom`

Request `JoinRoomRequest = { roomId } | { joinCode }` → Ack `RoomView`.
The client sends `normalizeJoinCode(input)`.

### Room-code rate limit (SCRUM-226)

- After guest authentication, code-entry attempts share a quota per resolved client
  IP across sockets, tabs and guest sessions. Successful and unsuccessful attempts count,
  including malformed/missing codes and mixed code/roomId payloads. Only roomId-only requests
  bypass this quota; `JoinMatch`/resume is unaffected. RoomService keeps its existing code
  normalization and validation. Unauthenticated requests still receive `ACCESS_DENIED`.
- At most 10 attempts pass in the rolling interval `(serverNow - 60_000, serverNow]`.
  Jira specifies the threshold but not the window algorithm; a rolling window prevents bursts
  across minute boundaries. The next attempt starts a 900_000 ms block and performs no room
  lookup/join. Requests during the block do not extend it. At the exact deadline a fresh quota
  is available.
- Rejections use the existing Ack: `{ ok: false, requestId, error: { code: 'RATE_LIMITED',
message, requestId, details: { retryAfterMs } } }`. `retryAfterMs` is the remaining block
  duration computed at rejection using the server clock, not a client timestamp or a promise
  of admission after the wait. No room existence, IP or token is included.
- Direct mode (default): `TRUSTED_PROXY_CIDRS` is empty. Only Socket.IO's transport
  `conn.remoteAddress` is used; forwarding headers from untrusted peers are ignored.
  Payload addresses and headers other than `X-Forwarded-For` never select the quota.
- Proxy mode: set `TRUSTED_PROXY_CIDRS` on the **server** to comma-separated, explicit IPv4/IPv6
  addresses or CIDRs. Configuration is validated at gateway construction; invalid entries,
  aliases, empty entries and `/0` ranges fail startup without echoing the values. No implicit
  trust of private networks, loopback, hop counts or all proxies is enabled. IPv4-mapped IPv6
  and equivalent IPv6 spellings are canonicalized for both trust matching and quota keys.
- If the transport peer is trusted, walk `X-Forwarded-For` right-to-left from that peer and
  stop at the first untrusted address. A client-supplied prefix before that boundary is ignored.
  A missing, malformed, duplicate-array, oversized (over 2048 characters) or excessive-hop
  (over 16 addresses) header falls back to the transport peer; invalid hops are never skipped.
  Header values must be bare IP literals, without ports, brackets or zone identifiers.
- The repository's nginx and Vite are **direct client ingresses**: both replace incoming
  `X-Forwarded-For` with their observed transport client IP for HTTP and WebSocket requests.
  They do not preserve client-supplied chains. If an additional upstream ingress is introduced,
  its trust and header-sanitization policy must be configured explicitly; do not blindly switch
  to the first forwarded address or append arbitrary client headers.
- Local Vite: set `TRUSTED_PROXY_CIDRS=127.0.0.1/32,::1/128` in the repo-root `.env`, then
  restart the backend. Vite connects to `localhost:3000`; both loopback families are covered.
  This trusts local processes as proxies: use only on a development machine where those
  processes are trusted. It does not make arbitrary remote peers trusted.
- Docker: Compose passes `TRUSTED_PROXY_CIDRS` to the server, empty by default. An operator
  must supply the actual nginx-to-server peer address(es), e.g. the web container address
  inspected on the Compose network, with `/32` or `/128`. Verify the address in the running
  topology and reconfigure/restart the server when it changes; no dynamic container IP is
  hard-coded here. A dedicated, access-controlled ingress-only subnet may instead be explicitly
  allowed as a CIDR, but every member of that subnet can then assert client identities.
  Do not trust the whole default Docker network or a published-port/NAT peer merely because it
  is private: direct callers sharing a trusted NAT peer could otherwise spoof headers.
  Until the correct trust list and ingress isolation are configured, proxy clients still
  share the peer quota. These changes do not configure deployment networking or TLS.
- State is local to one gateway process. Restart clears it; replicas have independent quotas.
  Enforcing a global quota across replicas would require shared storage. Each IP stores at
  most 10 timestamps or one block deadline. The existing 30-second maintenance timer removes
  idle entries after their final timestamp ages out, and blocked entries after expiry.
  There are no per-IP timers; expired blocks also reset lazily on the next request.

| Case                            | Result                                                 |
| ------------------------------- | ------------------------------------------------------ |
| Unknown room / code             | `ROOM_NOT_FOUND`                                       |
| Status `CLOSED` or `EXPIRED`    | `ROOM_EXPIRED`                                         |
| Guest already holds a seat (A1) | Ack with that seat; nothing new is created             |
| Both seats taken by others      | `ROOM_FULL`                                            |
| Second seat taken               | Ack, then `RoomUpdated` and `MatchStarted` to the room |

- Seat assignment is atomic: insert the `room_seat` row inside a transaction. The primary key
  `(room_id, side)` makes a third seat impossible; map the unique violation to `ROOM_FULL`.
- When both seats are filled, in the same transaction: create the `match` (turn `RED`,
  `version 0`), set the room to `STARTED`.

## 4. Close room — socket `CloseRoom`

Request `{ roomId }` → Ack `RoomView` with `status: 'CLOSED'`. Host only (`ACCESS_DENIED`
otherwise). Later `JoinRoom` calls get `ROOM_EXPIRED` (UC-03 A1). Emits `RoomUpdated`.

## 5. Server → client events

| Event          | Payload               | When                                                             |
| -------------- | --------------------- | ---------------------------------------------------------------- |
| `RoomUpdated`  | `RoomView`            | A seat is taken, a seat's connection changes, the room is closed |
| `MatchStarted` | `MatchStartedPayload` | Second seat taken; sent to both seats                            |

`RoomView.yourSide` is per recipient, so the server sends `RoomUpdated` to each socket
separately rather than broadcasting one object.

`MatchStartedPayload` contains `matchId`, `version`, `turn: 'RED'`, `fen` (`toFen` from
`@xiangqi/rules`), `clocks`, `startedAt` (Red's clock runs from this instant), and
`players.RED` and `players.BLACK` (`{ guestId, nickname }`).
The client finds its side by comparing its `guestId` with `players`, uses it for the board
orientation, then navigates to `/match/:matchId`.

## 6. Match (US-20..23) — socket `JoinMatch`, `SubmitMove`

### Subscribing — `JoinMatch`

Request `JoinMatchRequest = { matchId, afterPly? }` → Ack `JoinMatchResult`, an additive
`MatchSnapshot` with `history: MoveAcceptedPayload[]`. Not in SRS 9.3: it is how a
socket gets the match events and the state after a reload.

For `PVP_RANKED`, the private Ack also includes `mySide?: Side`. The server returns
the authenticated account's seat on every successful join, including reconnects,
incremental history requests and finished games. Guest PVP and AI omit this field.
It is separate from the stored position, state hash and shared broadcasts.

- The server joins the socket to the Socket.IO room `match:<matchId>`. A socket that never sent
  `JoinMatch` gets no `MoveAccepted` / `GameEnded`.
- Socket.IO forgets room membership on reconnect, so the client sends `JoinMatch` on opening
  `/match/:matchId` **and after every reconnect**, then replaces its state with the snapshot.
- Errors: `NOT_FOUND` (unknown or malformed `matchId`), `ACCESS_DENIED` (missing, invalid or
  expired session; no seat in the match), `RECONNECT_DENIED` only when the reconnect window of
  a disconnected seat has expired (see Session resume).
- `afterPly` is the last committed **move ply** held locally, not a match version. It must be
  a safe integer in `[0, snapshot.ply]`; null, strings, fractions and future cursors return
  `VALIDATION_FAILED` with `details.field = 'afterPly'`. Omitted means 0 for older callers.
  History contains exactly `afterPly < ply <= snapshot.ply`, ordered by ascending ply.
  Each entry uses the persisted MoveAccepted representation, including moveId and version.
- Also works on a finished match: `status: 'FINISHED'` and `result` set.

`MatchSnapshot`: `matchId, mode, version, status, timeControl, players, turn, fen, stateHash,
checkState, lastMove, ply, clocks, serverTime, result`. `ply` is the number of moves played (the
`ply` of `lastMove`, 0 before the first move); `version` also counts the end of the match, so the
client cannot derive the move count from it. `result` is `{ winner, endReason }`, null while
in progress. The client finds its side by comparing its `guestId` with `players`.

### Session resume (SCRUM-180)

JoinMatch revalidates the existing HttpOnly guest cookie on every call. Body guestId/side
are never authorization inputs; tokens are never returned or logged. For a room-backed
match both the match player and the persisted room seat must agree.

Resume locks room then match; the room lock serializes it with disconnect, which locks only
the room. The match clock timeout check runs first, so a flag that fell returns the finished
match instead of a denial. For a still IN_PROGRESS seat,
`now < disconnectedAt + RECONNECT_GRACE_MS` is required when disconnectedAt exists.
At the exact deadline and afterwards the Ack is `RECONNECT_DENIED`, with
`details.reason = 'RECONNECT_WINDOW_EXPIRED'` and the original `policyDeadline`.
No timestamp is cleared and no deadline is extended, even if the forfeit job is delayed.
A disconnected seat without a timestamp is also denied (fail closed).
Before the deadline a valid resume atomically clears disconnectedAt and restores CONNECTED.
Repeated joins and additional tabs are idempotent. Match version and clocks are not reset.
A finished match returns its frozen
board, result and catch-up history without restoring the seat or restarting the clock.

The socket subscribes to both match and room events and registers presence before the next
gateway move can commit. Snapshot and history are read in one transaction under the same
match lock as SubmitMove and terminal state writers. History is fetched in one range query
using the `(match_id, ply)` primary key; there are no queries per move.

Local verification on 2026-12-03 used PostgreSQL 16.16 in a dedicated Docker container,
the NestJS server and Socket.IO WebSocket transport on the same development machine.
The test commits 300 legal reversible horse moves through MatchService, then restores
a persisted RECONNECTING seat on every request with `afterPly=0` (all 300 history entries).
After 10 warm-up requests, 100 sequential requests measured from emit to decoded Ack
gave p50 **61.12 ms**, p95 **81.93 ms**, maximum **92.70 ms** (nearest-rank percentiles).
Every response also verifies all 300 ordered plies and agreement between the last history
FEN and snapshot. This passes the 2-second p95 target in this local scenario; it does not
measure connection establishment, WAN latency or production/concurrent resume load.
Reproduce with a confirmed disposable `TEST_DATABASE_URL` and
`pnpm --filter @xiangqi/server exec vitest run src/gateway/move-accepted.e2e.test.ts`.

For SCRUM-182: replace local board/version/clocks from the returned snapshot; merge history
by `(matchId, ply)` or moveId, and use snapshot.ply as the next cursor. Do not replay the
catch-up moves onto the already current snapshot. Deduplicate buffered live MoveAccepted
events at or below snapshot.version; apply later versions in order. This covers a committed
move whose publication arrives after the snapshot. Snapshot fields remain at the top level
so existing callers can continue replacing state as before.

JoinRoom retains waiting-room restoration, but never restores a started room's seat.
Started-room callers must complete JoinMatch; JoinRoom cannot clear a reconnect deadline.
SCRUM-181 must finalize expired seats through `finalizeMatch` with
`endReason: 'DISCONNECT_FORFEIT'`, using the persisted deadline and rechecking the seat under
lock. DISCONNECT_FORFEIT is a terminal endReason, not an API error code; resume rejects an
expired seat but does not schedule or finalize forfeits.

### Moving — `SubmitMove`

Request `SubmitMoveRequest = { matchId, moveId, version, from, to }` → Ack `MoveAcceptedPayload`.

- `moveId` is a UUID v4 made by the client per move. Resending the same `moveId` (after a
  timeout or reconnect) returns the Ack of the first commit and broadcasts nothing (UC-06 E3).
- `version` is the match version the client saw. The server compares it inside the locked
  transaction (`MatchRepository.commitMove`).
- The Ack is sent only after the move, match snapshot and clocks are committed (NFR-07). A
  failed commit answers `INTERNAL_ERROR` and nothing is broadcast (E4).

On success the server also emits `MoveAccepted` (same payload) to the Socket.IO room
`match:<matchId>`, the mover included. Clients apply a payload only if its `version` is
greater than theirs, so the Ack and the event can arrive in either order. A payload with a
gap (`version > current + 1`) is still safe to apply: `fen` is the whole board.

`MoveAcceptedPayload`: `matchId, moveId, ply, version, actorType, side, from, to, capture,
turn, checkState, fen, stateHash, clocks { redMs, blackMs }, committedAt`.
`checkState` is `NONE | CHECK | CHECKMATE | STALEMATE` for the side to move; a game-ending
move is followed by `GameEnded`. `ply` counts moves; `version` counts every committed change
(a timeout also bumps it), so never derive one from the other. Clients check `stateHash` against `stateHash(parseFen(fen))`
to prove both boards converged (NFR-06).

### Rejection

A rejected move is the failed Ack. The SRS 9.3 `MoveRejected` fields travel in it, so no
separate `MoveRejected` event is emitted:

| `error.code`                  | When                                                         | `error.details`        |
| ----------------------------- | ------------------------------------------------------------ | ---------------------- |
| `MOVE_ILLEGAL`                | Breaks a rule or leaves own General in check                 | `{ moveId, snapshot }` |
| `NOT_YOUR_TURN`               | Not the sender's turn                                        | `{ moveId, snapshot }` |
| `STALE_STATE`                 | `version` is not the current version                         | `{ moveId, snapshot }` |
| `GAME_FINISHED`               | Match finished, also a move after the clock deadline (FR-18) | `{ moveId, snapshot }` |
| `VALIDATION_FAILED`           | Malformed body or square off the board                       | `{ field }`            |
| `ACCESS_DENIED` / `NOT_FOUND` | Sender has no seat / unknown match                           | none (no state leaks)  |

`isMoveRejection(error)` tells the two groups apart. `snapshot` is a `MatchSnapshot`
(see above); the client replaces its board with it, drops the pending move and keeps its move
history (FR-12). `ServerEvent.MoveRejected` stays in the event list only because SRS 9.3 names it.

### Clocks

`clocks` is always "remaining time at a reference instant": `committedAt` in `MoveAccepted`
(the mover's increment already added), `serverTime` in `MatchSnapshot`, `startedAt` in
`MatchStarted`. Only the side to move is running:

```
remaining(turn) = clocks[turn] - (Date.now() + offset - reference)
offset          = Date.parse(snapshot.serverTime) - Date.now()   // taken at JoinMatch
```

The client only displays this; the server decides the timeout (FR-13, BR-14).

Server implementation (SCRUM-167): persisted clocks also contain `turnStartedAt`.
The row lock protects deadline checks, move charging, increment and the next reference
instant. A committed `moveId` is replayed before checking the current deadline; no clock
write occurs on replay. Rejections project clocks at `serverTime` without changing the
stored reference. `move.created_at` uses the same server instant as `clock_after`.

A non-overlapping scheduler sweep runs immediately at startup and every 250 ms. It queries
all `IN_PROGRESS` matches from PostgreSQL, including matches persisted before a restart;
elapsed downtime counts against the running side. The sweep reads clocks without a lock
and keeps only matches whose running side is already at zero. Those candidates are checked
in parallel: each one enters the gateway's per-match queue and is re-read under the row
lock before TIMEOUT is decided. No per-turn
timer can finish a later turn. Finished matches leave the candidate set; shutdown clears
the sweep timer and waits for in-flight work. Timeout detection can lag the deadline by
the sweep interval plus queue/database latency, but a move decided at or after the deadline
cannot commit. This recovery policy is an implementation choice: the Jira story specifies
server deadlines but does not prescribe a restart mechanism.

Only the transaction that changes a running match to TIMEOUT publishes `GameEnded`, after
commit and within the same per-match publication queue. As with `MoveAccepted`, publication
assumes one gateway process and is best effort: there is no durable event outbox for a
process failure between commit and emit. A subsequent `JoinMatch` reads the persisted result.

### Match end — `GameEnded`

Emitted to `match:<matchId>` once the result is committed, exactly once per match (UC-13).

`GameEndedPayload`: `matchId, version, winner, endReason, clocks, endedAt`. `winner` is null on a
draw. Checkmate and stalemate both lose for the side that cannot move (BR-12, BR-13); a timeout
loses for the side whose clock reached 0 (BR-14). A move that arrives after the deadline is
answered `GAME_FINISHED` with the finished snapshot and triggers `GameEnded` (FR-18).

Backend end triggers use `GameGateway.finalizeMatch(matchId, { winner, endReason })` to
keep finalization and publication in the same per-match queue as moves and clock sweeps.
This is an internal integration point, not a new socket event. Its caller must authorize
the actor and validate the trigger (resignation, draw agreement or disconnect forfeiture).
`MatchService.finalizeMatch` performs the transaction and emits the committed end through
`endEvents`; the gateway forwards it to the match room. The repository uses the same row
lock and finalization path for explicit ends, timeout and game-ending moves.

Explicit finalization first checks the running clock under the same row lock, using one
server instant. If the deadline has elapsed, `TIMEOUT` and the opponent's win take precedence
over the requested reason, even before the next scheduler sweep.

The first committed end wins: later calls return `{ finalized: false, match }` with the
original result, version, frozen clocks and timestamp, without another write or event.
`DRAW_AGREEMENT` requires `winner: null`; all other reasons require `RED` or `BLACK`.
Stalemate is a loss, not a draw. No schema or event payload changes are required.
New moves after finish return `GAME_FINISHED`; an identical retry of an already committed
move still returns its original Ack, preserving the SubmitMove idempotency contract.
Publication remains best effort without an outbox; retries do not republish after a
commit-to-emit failure. A subsequent snapshot recovers the stored result.

### Resigning — `Resign`

`ResignRequest`: `requestId?, matchId, version`. Ack: the committed `GameEndedPayload`
(`endReason: RESIGN`, the opponent wins) (UC-10, FR-16). The web app sends it only after the
player confirms the Đồng ý/Hủy dialog (SRS 9.2). The server must check that the caller holds a
seat, finalize through `GameGateway.finalizeMatch` (so a clock that already ran out wins, BR-18)
and broadcast `GameEnded` once. A match that already ended answers `GAME_FINISHED` (E2); a
repeated `Resign` from the same seat answers the same `GameEndedPayload` without a second event
(E3). A non-player gets `ACCESS_DENIED` (E1). Server side: SCRUM-174.

### Draw offers — `DrawOffer`, `DrawResponse`

PVP only (UC-09, FR-17, BR-15). `DrawOffer` request: `requestId?, matchId, version`; Ack: the open
`DrawOfferPayload` `{ matchId, offerId, offeredBy, status, version }`. `DrawResponse` request:
`requestId?, matchId, offerId, action: ACCEPT | DECLINE`, sent only by the other seat; Ack: the
closed offer. The server emits `DrawOffer` (same name, server → client) to the match room whenever
an offer opens (`OPEN`) or closes (`ACCEPTED`, `DECLINED`, `EXPIRED`). Rules: one open offer per
match (`DRAW_OFFER_PENDING`, E1); a committed move makes it `EXPIRED` (A2); ACCEPT finishes through
`GameGateway.finalizeMatch` with `DRAW_AGREEMENT`, `winner: null`, then `GameEnded`; a finished
match answers `GAME_FINISHED`; an answer to an offer that is no longer open answers `NOT_FOUND`;
the offering seat cannot answer its own offer (`ACCESS_DENIED`); PVE answers `VALIDATION_FAILED`
(E2, BR-23). `MatchSnapshot.drawOffer` carries the open offer so a reload shows it. Server side:
SCRUM-176.

### Creating an AI match — `CreateAIMatch`

PVE only (UC-05, FR-28, FR-30, BR-21, AC-18). Request: `timeControl` (one of
`TIME_CONTROL_PRESETS`), `preferredSide` (`RED`, `BLACK` or `RANDOM`, drawn by the server) and
`difficulty` (`EASY`, `MEDIUM` or `HARD`). There is no room: the Ack is the `MatchSnapshot` of a new
`IN_PROGRESS` match with `mode: 'PVE'` and `ai: { side, difficulty }`, and the client opens
`/match/<matchId>` and sends `JoinMatch` as for any match. The AI seat's `players` entry carries a
display nickname such as "Máy (Khó)".

When the human plays Black, the AI's opening move is committed before the Ack (ply 1, version 1,
`actorType: 'AI'`), so the snapshot already has the human to move and no `AIThinking` is sent.

Errors: `VALIDATION_FAILED` with `details.field` and `details.allowed` for a value outside the
lists above; `AI_UNAVAILABLE` (E2) when the engine cannot start, in which case no match is created.
Client side: SCRUM-189.

### AI turn — `AIThinking`, `AIError`

PVE only (UC-07, FR-29, BR-22..BR-25). SRS 9.3 lists `matchId; stateVersion; retryable;
reasonCode?`; here `stateVersion` is `version`, as everywhere else in this contract.

`MatchSnapshot.ai` is `{ side, difficulty, stopped? }` for PVE and absent or null otherwise. While the
match is `IN_PROGRESS` and `turn === ai.side`, the AI is thinking: the client derives this from
any snapshot (JoinMatch, reload, rejection), not only from the event.

`AIThinkingPayload`: `matchId, version, side, attempt, startedAt`. Emitted to `match:<matchId>`
right after the human move is committed and its `MoveAccepted` sent, before each search. `version`
is the version the engine searches from. `attempt` is 1, then 2 for the single retry (UC-07 E2).
When human picks Black, the opening AI move is committed inside `CreateAIMatch` and no event is sent.

The result is an ordinary `MoveAccepted` with `actorType: 'AI'` and a server-generated `moveId`,
re-validated by the Rules Engine first (BR-23). If the AI move ends the game, `GameEnded` follows.
If the match ends while the engine is searching (timeout, resign), the result is discarded and
only `GameEnded` is sent. The AI clock runs during the search (BR-24); the client keeps counting
down the AI side as for any turn.

`AIErrorPayload`: `matchId, version, side, retryable, reasonCode: 'AI_UNAVAILABLE'`. Emitted once
when both attempts fail. Nothing is committed, the snapshot is unchanged and the AI clock keeps
running, so an engine that never recovers loses on time (BR-14). With `retryable: true` the client
shows the `AI_UNAVAILABLE` message with "Thử lại", which sends `JoinMatch` (with `afterPly`): if it is
the AI's turn, no search is running and `ai.stopped` is not set, the server starts a new one and
emits `AIThinking` again. The same rule restarts the AI turn after a server restart, and also after
a reconnect, since the client re-sends `JoinMatch` then.

`retryable: false` means the engine gives up on this match: the server stores `ai.stopped = true`
before emitting the error and from then on starts no search for it, whatever sends `JoinMatch`
(reconnect, reload, server restart). The match stays `IN_PROGRESS` with the AI to move, so its clock
runs out (BR-14) unless the player resigns first. The client shows the message without "Thử lại"
whenever `ai.stopped` is set and it is the AI's turn, so a reload shows it from the snapshot alone.

Client rules: ignore an `AIThinking` or `AIError` whose `version` is lower than the local version
or whose `matchId` is another match. Show the thinking state as text ("Máy đang nghĩ…", NFR-16)
and keep the board locked; clear it on `MoveAccepted`, `GameEnded`, or `AIError`. Server side:
SCRUM-191; client side: SCRUM-192.

### Mock backend

`pnpm --filter @xiangqi/web dev:mock` plays both seats in two tabs. To try the rollback UI, run
`localStorage.setItem('xq.mock.rejectNextMove', 'STALE_STATE')` (any `MOVE_REJECTION_CODES`
value) in the console: the next `SubmitMove` is refused with that code. The mock checks the
timeout only when a move or `JoinMatch` arrives.

PVE: the mock AI answers after 800 ms with a capture or a random legal move (not the real engine).
`localStorage.setItem('xq.mock.aiFailNextTurn', 'retry' | 'fail' | 'fatal')` makes the next AI
turn fail its first attempt only, both attempts (`AIError`, retryable), or both without retry
(`fatal` also sets `ai.stopped`, so no later `JoinMatch` restarts it).
`localStorage.setItem('xq.mock.aiUnavailable', '1')` makes `CreateAIMatch` answer `AI_UNAVAILABLE`.
Tests can seed a PVE match directly with `storeAIMatch`, which builds it the same way.

## Flow

```
Host                         Server                          Guest
 | POST /guest-session  -->   | set-cookie xq_rt              |
 | CreateRoom           -->   | room WAITING, seat hostSide   |
 | <-- Ack RoomView           |                               |
 |                            |   <-- POST /guest-session     |
 |                            |   <-- JoinRoom {joinCode}     |
 |                            | seat 2, match, room STARTED   |
 |                            |   Ack RoomView -->            |
 | <-- RoomUpdated            |   RoomUpdated -->             |
 | <-- MatchStarted           |   MatchStarted -->            |
```

## Agreed decisions

Confirmed by the team on 2026-11-25:

1. Nickname length 2–20 (`NICKNAME_MIN_LENGTH`, `NICKNAME_MAX_LENGTH`). The DB column allows 32.
2. Join code alphabet without `0 O 1 I L U` (`JOIN_CODE_ALPHABET`).
3. `SameSite=Lax`. It must become `None` (with `Secure`) if FE and BE are ever deployed on different sites.

## Seat connection notification — `ConnectionState`

`ServerEventPayloads.ConnectionState` is the exported `ConnectionStatePayload`:

```ts
| {
    matchId: string;
    side: 'RED' | 'BLACK';
    connectionState: 'RECONNECTING';
    disconnectedAt: string;
    policyDeadline: string;
  }
| {
    matchId: string;
    side: 'RED' | 'BLACK';
    connectionState: 'CONNECTED';
    disconnectedAt: null;
    policyDeadline: null;
  }
```

Both timestamps are server-generated ISO 8601 UTC strings, with milliseconds.
`policyDeadline = new Date(Date.parse(disconnectedAt) + RECONNECT_GRACE_MS).toISOString()`;
`RECONNECT_GRACE_MS` is 600000 (10 minutes). Repeated disconnect callbacks do not reset
`disconnectedAt` or extend this deadline. The room seat remains the persistent source of truth.

Only a transition from CONNECTED for an authenticated seat in an IN_PROGRESS room-backed
match emits this notification. It goes to the opponent's connected sockets subscribed to
that room or match, never spectators or the disconnected player's other sessions.
A successful JoinMatch alone registers presence; JoinRoom is not required. Another live
socket for the same guest and room-backed match suppresses the disconnect transition.
Presence joins and disconnect callbacks are serialized per authenticated guest in the
single gateway process, including joins still awaiting authorization. Waiting rooms keep
DISCONNECTED and RoomUpdated behavior without ConnectionState notifications.

On a successful active-seat restoration, ConnectionState is also emitted with
`connectionState: 'CONNECTED'`, `disconnectedAt: null` and `policyDeadline: null`, to the
same recipients as RECONNECTING: the opponent's sockets subscribed to that room or match.
No transition event is emitted for repeated resume or a finished match.
The deadline is enforced by JoinMatch; connection tracking itself performs no scheduler,
forfeit, clock pause, move or result mutation. Finished matches emit no disconnect event.
Multi-process presence would require shared socket membership and serialization before scaling.

## Ranked queue

`JoinRankedQueue` and `CancelRankedQueue` use the existing shared request/Ack contracts.
See [ranked queue API](api-ranked.md) for account-cookie transport, cancellation,
pairing policy, transactional handoff, persistence and unresolved timeout policy.
After commit, each authenticated player receives `MatchFound` with the match ID,
their ticket ID, side, 10+5 control and opponent nickname/Elo. See
[ranked delivery and recovery](api-ranked.md#ranked-creation-and-delivery-scrum-212).
For `PVP_RANKED`, section 6 uses the verified account cookie and Origin instead
of guest seats. Send `JoinMatch` with the match ID on entry and reconnect.
