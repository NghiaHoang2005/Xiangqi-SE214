# API contract: personal Elo history (US-45)

Covers US-45 (SCRUM-106): the FE screen is SCRUM-220, the server side is SCRUM-219.
The types live in `packages/shared/src/elo-history.ts`. **If this page and the types disagree,
the types win.** Conventions (`ApiError`, ISO 8601 timestamps) follow `api-contract.md`.

> Status: the server endpoint does not exist yet. The web app talks to an in-browser mock
> (`apps/web/src/services/mock/eloHistory.ts`, `VITE_USE_MOCK=true`) that follows this page.
> If the server ends up with a different shape, change the types first, then the web service.

## Authentication rule (SRS FR-39, UC-20 A2)

- Requires an authenticated account session cookie (guests are not ranked accounts).
- Unauthenticated or expired account sessions receive `401 ACCESS_DENIED`, and the web app
  redirects the user to `/login`.

## `GET /api/rating/history`

Query (`EloHistoryQuery`):

| Param      | Values                                | Default |
| ---------- | ------------------------------------- | ------- |
| `page`     | integer ≥ 1                           | `1`     |
| `pageSize` | `1..50` (`ELO_HISTORY_PAGE_SIZE_MAX`) | `10`    |

Response `200` (`EloHistoryPageResponse`):

```json
{
  "summary": {
    "nickname": "minhanh",
    "elo": 1284,
    "peakElo": 1310,
    "lowestElo": 1184,
    "totalRanked": 18,
    "wins": 11,
    "draws": 2,
    "losses": 5,
    "winRate": 0.6111,
    "netDelta": 84
  },
  "items": [
    {
      "matchId": "ranked-1",
      "code": "M-R001",
      "opponentName": "TranHaoNam",
      "opponentElo": 1268,
      "mySide": "RED",
      "outcome": "WIN",
      "endReason": "CHECKMATE",
      "eloBefore": 1268,
      "eloAfter": 1284,
      "eloDelta": 16,
      "endedAt": "2026-12-10T14:15:00.000Z"
    }
  ],
  "page": 1,
  "pageSize": 10,
  "total": 18
}
```

- Ordered newest first (`endedAt DESC`).
- Every row satisfies `eloBefore + eloDelta === eloAfter`.
- Errors: `401 ACCESS_DENIED` when signed out; `400 VALIDATION_FAILED` for invalid paging.
