# API contract: Elo leaderboard (US-44)

Covers US-44 (SCRUM-105): the FE screen is SCRUM-218, the server side is SCRUM-217.
The types live in `packages/shared/src/leaderboard.ts`. **If this page and the types disagree,
the types win.** Conventions (`ApiError`, ISO 8601 timestamps) follow `api-contract.md`.

> Status: the server endpoint does not exist yet. The web app talks to an in-browser mock
> (`apps/web/src/services/mock/leaderboard.ts`, `VITE_USE_MOCK=true`) that follows this page.
> If the server ends up with a different shape, change the types first, then the web service.

## Privacy & sorting rules (SRS FR-38, BR-33, AC-28)

- **Public data only:** entries expose `rank`, `nickname`, `elo`, `tier`, `matchesPlayed`, `wins`,
  `draws`, `losses`, `winRate`, `recentForm`, and `achievedAt`. Email addresses, auth tokens, and
  internal credentials are **never** included.
- **Canonical order:** `elo DESC`, then `wins DESC`, then `achievedAt ASC` (earlier achievement
  wins ties).

## `GET /api/leaderboard`

Accessible without signing in (guests and visitors can browse the public leaderboard). If a valid
auth cookie is present, the server also populates `me` with the caller's global entry.

Query (`LeaderboardQuery`):

| Param      | Values                                                        | Default |
| ---------- | ------------------------------------------------------------- | ------- |
| `page`     | integer ≥ 1                                                   | `1`     |
| `pageSize` | `1..50` (`LEADERBOARD_PAGE_SIZE_MAX`)                         | `10`    |
| `tier`     | `ALL` `GRANDMASTER` `MASTER` `EXPERT` `INTERMEDIATE` `NOVICE` | `ALL`   |
| `q`        | optional, case-insensitive nickname substring                 | —       |

Response `200` (`LeaderboardPageResponse`):

```json
{
  "items": [],
  "podium": [],
  "me": null,
  "page": 1,
  "pageSize": 10,
  "total": 45,
  "updatedAt": "2026-12-15T00:00:00.000Z"
}
```

- `items` / `total`: only the global top 100 (`LEADERBOARD_TOP_LIMIT`) are listed. `tier` and `q`
  filter within that top 100, so `total` is at most 100; a `page` past the end returns no items.
- `podium`: up to the global top 3 entries (always unfiltered so the podium stays stable while
  paging/filtering the table).
- `me`: the signed-in account's `LeaderboardEntry` with its real global rank (even beyond 100), or `null` when signed out or when the account
  has no settled ranked match yet. Only accounts with at least one ranked match are ranked.
- Errors: `400 VALIDATION_FAILED` with `details { field, allowed }` for an unknown `tier` or invalid
  paging parameters.

### Elo tiers in the mock (pending backend confirmation)

| Elo       | Code           | Display label  |
| --------- | -------------- | -------------- |
| ≥ 2400    | `GRANDMASTER`  | Đặc Cấp Đại Sư |
| 2100–2399 | `MASTER`       | Đại Sư         |
| 1800–2099 | `EXPERT`       | Danh Thủ       |
| 1400–1799 | `INTERMEDIATE` | Kỳ Thủ         |
| < 1400    | `NOVICE`       | Tân Thủ        |
