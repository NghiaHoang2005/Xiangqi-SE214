# API contract: match history (US-35)

Covers US-35 (SCRUM-96): the FE screen is SCRUM-194, the server side is SCRUM-193.
The types live in `packages/shared/src/history.ts`. **If this page and the types disagree, the
types win.** Conventions (errors, `ApiError`, ISO times, ms durations) are the same as in
`api-contract.md`.

> Status: the server endpoints do not exist yet. The web app talks to a mock
> (`apps/web/src/services/mock/history.ts`, `VITE_USE_MOCK=true`) that follows this page.
> If the server ends up with a different shape, change the types first, then the web service.

All three endpoints need the guest session cookie and only ever return the caller's own
finished matches (UC-11). No session → `401 ACCESS_DENIED`.

## Why three endpoints

- The list is paged; the stat cards (totals, win rate, form, Elo, monthly report) are not.
  Splitting them means changing page or filter does not recompute the stats on the server.
  The summary is fetched once per range (7 / 30 days).
- The PGN is only built when the player clicks "Xuất PGN", never with the list.
- The web app caches pages it already has for the current filters, and debounces search
  (350 ms), so typing a name sends one request.

## 1. `GET /api/history`

Query (`HistoryQuery`):

| Param       | Values                                | Default |
| ----------- | ------------------------------------- | ------- |
| `page`      | integer ≥ 1                           | 1       |
| `pageSize`  | 1..50 (`HISTORY_PAGE_SIZE_MAX`)       | 10      |
| `mode`      | `ALL` `PVP_RANKED` `PVP` `PVE`        | `ALL`   |
| `outcome`   | `ALL` `WIN` `DRAW` `LOSS`             | `ALL`   |
| `rangeDays` | `7` `30` (`HISTORY_RANGE_DAYS`)       | `30`    |
| `q`         | optional, opponent name or match code | —       |

Response `200` (`HistoryPage`): `{ items: HistoryItem[], page, pageSize, total }`, newest first.

`HistoryItem`: `matchId`, `code` (`M-XXXX`, see `matchCode`), `mode`, `timeControl`, `mySide`,
`opponent { kind: 'HUMAN' | 'AI', name, rating, aiDifficulty, aiApproxRating }`, `outcome`
(from the caller's side), `endReason`, `eloDelta` (`null` outside ranked, FR-40), `plies`,
`durationMs`, `startedAt`, `endedAt`.

Errors: `400 VALIDATION_FAILED` with `details { field, allowed }` for a bad `mode`, `outcome` or
`rangeDays`.

## 2. `GET /api/history/summary?rangeDays=7|30`

Response `200` (`HistorySummary`): `rangeDays`, `total`, `wins`, `draws`, `losses`, `winRate`
(0..1), `winRateDelta` (vs the previous period of the same length, `null` if that period is
empty), `recentForm` (last 5 outcomes, newest first), `rating` (`null` for a guest with no
ranked games: `{ elo, peak, tier, level, weeklyDelta }`), `report` (`null` under 5 games this
month: `{ month, side, opening, winRate, accuracy }`). `report.accuracy` is `null` until the
server can analyze moves with the engine; the web mock returns `null` rather than an estimate.

### Elo tiers in the mock (pending backend confirmation)

| Elo       | Tier           | Level |
| --------- | -------------- | ----- |
| < 1100    | Hạng Đồng      | 2     |
| 1100–1249 | Hạng Bạc       | 3     |
| 1250–1499 | Hạng Vàng      | 4     |
| 1500–1799 | Hạng Bạch Kim  | 5     |
| ≥ 1800    | Hạng Kim Cương | 6     |

## 3. `GET /api/history/export`

Same `mode`, `outcome`, `rangeDays`, `q` as the list, no paging. Response `200`:
`{ filename, pgn }`. One game per PGN block, moves in ICCS (`h2e2`), tags `Game`, `Event`
(match code), `Date`, `Red`, `Black`, `Result`, `Format "ICCS"`. Tag values escape `\` and `"` (a
nickname may contain a quote).
