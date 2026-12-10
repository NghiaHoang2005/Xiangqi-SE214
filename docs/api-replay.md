# API contract: match replay (US-36)

Covers US-36 (SCRUM-97): the FE screen is SCRUM-196, the server side is SCRUM-195.
The types live in `packages/shared/src/replay.ts`. **If this page and the types disagree, the
types win.** Conventions (errors, `ApiError`, ISO times, ms durations) are the same as in
`api-contract.md`.

> Status: the server endpoint does not exist yet. The web app talks to a mock
> (`apps/web/src/services/mock/replay.ts`, `VITE_USE_MOCK=true`) that follows this page.
> If the server ends up with a different shape, change the types first, then the web service.

## `GET /api/matches/:matchId/replay`

Needs the guest session cookie. Returns the whole finished match in **one** response
(`ReplayView`); the client rebuilds every position from `initialFen` and `moves` with the Rules
Engine, so stepping, autoplay and jumping to a move never call the server again.

Response `200` (`ReplayView`):

| Field         | Meaning                                                              |
| ------------- | -------------------------------------------------------------------- |
| `matchId`     | UUID                                                                 |
| `code`        | short code for the title, `M-` + first 4 hex of the id, upper case   |
| `mode`        | `PVP` `PVE` `PVP_RANKED`                                             |
| `timeControl` | `{ initialMinutes, incrementSeconds }`                               |
| `mySide`      | the caller's side; the board is shown from it                        |
| `players`     | `RED` / `BLACK`: `{ kind, name, rating, eloDelta, aiDifficulty }`    |
| `result`      | `{ winner, endReason }`, as in `GameEnded`                           |
| `opening`     | opening name, or `null` when not recognised                          |
| `initialFen`  | FEN before the first move                                            |
| `moves`       | `{ ply, side, from, to, capture, clocks, atMs }[]`, ordered by `ply` |
| `startedAt`   | ISO 8601                                                             |
| `endedAt`     | ISO 8601                                                             |

`rating` and `eloDelta` are `null` outside ranked (FR-40). `clocks` are both clocks right after
the move (increment included); `atMs` is the time since the match started.

## Errors

| Status | Code            | When                                                              |
| ------ | --------------- | ----------------------------------------------------------------- |
| 401    | `ACCESS_DENIED` | no session                                                        |
| 403    | `ACCESS_DENIED` | the caller did not play the match (PVP: the 2 guests; PVE: owner) |
| 404    | `NOT_FOUND`     | unknown id, or the match is not finished yet                      |

The web app does **not** renew the guest session on `ACCESS_DENIED` here (unlike other calls).
This response can mean the guest session is missing or expired (`401`), or that the current guest
was not a player in the match (`403`). The client does not distinguish these cases for renewal: a
new guest identity would not be a player of the old match, and creating one would replace the
current guest session. The user may return home and continue as a new guest, but the old match
replay remains unavailable to that new identity.
