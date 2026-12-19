# Kiểm thử API ghép trận đồng thời & nới cửa sổ Elo (`SCRUM-211`)

Task **SCRUM-211** (`[QA-API] Test ghép đồng thời, nới cửa sổ`), thuộc story **SCRUM-102 — US-41 Hàng đợi xếp hạng (matchmaker)**.
Truy vết SRS (`SRS-SE214-XQ-01`): **UC-18, FR-35, BR-30, BR-31, AC-25, NFR-21**.

Bộ test E2E tự động nằm tại [ranked-matchmaking.e2e.test.ts](../../apps/server/src/modules/ranked/ranked-matchmaking.e2e.test.ts), chạy trên toàn bộ `AppModule` thật (Socket.IO `RankedGateway`, `RankedService`, `RankedMatch` production consumer, `AccountTokens` và PostgreSQL 16 thật) không mock database hay luật ghép cặp.

## 1. Các hàm cần kiểm thử & Phạm vi

| Nhóm kiểm thử                                          | Event / Hợp đồng                                                                                                          | Hàm backend & SQL chịu tải                                                                                                                                    | Số ca E2E mới |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------: |
| Xác thực tài khoản & 1 vé `ACTIVE`/account             | `JoinRankedQueue`, `CancelRankedQueue` (6 tab song song, guest-only, wrong Origin)                                        | `RankedGateway.join`, `RankedGateway.cancel`, `AccountTokens.socketAccount`, `RankedService.join` (ràng buộc partial unique `P2002` → `QUEUE_ALREADY_ACTIVE`) |             2 |
| Nới cửa sổ Elo trong SQL PostgreSQL                    | `JoinRankedQueue` → `RankedService.sweep` → `MatchFound` tại các mốc `0s / 9.999s / 10s / 20s / 30s / 40s / 300s`         | `RankedService.matchAnchor` (SQL `EXTRACT(EPOCH ...)`, `FLOOR`, `LEAST`), `compatible`, `eloWindowAt`, `RankedMatch.createMatch`, `RankedMatch.afterCommit`   |             6 |
| Ghép đồng thời nhiều người & khóa nguyên tử            | 11 account join song song + 4 worker `sweep()` cạnh tranh; tranh chấp khóa hàng giữa `CancelRankedQueue` và `matchAnchor` | `RankedService.sweep`, `RankedService.matchAnchor` (`pg_try_advisory_xact_lock(208, 1)` + `FOR UPDATE`), `RankedService.cancel`, `RankedMatch`                |             2 |
| Hủy vé (A2) & Timeout hàng đợi không tạo ván           | `CancelRankedQueue` (có/không `ticketId`), vé quá hạn `expiresAt <= now` → `TIMED_OUT` → rejoin                           | `RankedService.cancel`, `RankedService.expire` (`FOR UPDATE SKIP LOCKED`), `RankedService.sweep`, `RankedService.join`                                        |             2 |
| **Tổng bộ E2E mới (`ranked-matchmaking.e2e.test.ts`)** | Socket.IO + PostgreSQL 16 thật                                                                                            | Toàn bộ luồng US-41                                                                                                                                           |        **12** |

Các bộ test có sẵn cùng chạy đối chiếu: `ranked.e2e.test.ts` (21), `ranked.test.ts` (13), `ranked-ticket.db.test.ts` (1) — tổng **47/47 test đạt**.

## 2. Tiêu chí kiểm thử & Kết quả mong muốn vs Thực tế

| Nhóm                                                              | Tiêu chí test                                                                                                                                                                                                                                                                                       | Kết quả mong muốn (Pass Criteria)                                                                                                                                                                                                                                                            | Kết quả thực tế (2026-12-19)                                                                                                                | Trạng thái |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | :--------: |
| **1. Xác thực & 1 vé `ACTIVE`** _(FR-35, BR-31)_                  | Chỉ account đăng nhập hợp lệ (`xq_account_access` + đúng `Origin`); 6 tab cùng account join đồng thời; bỏ qua Elo/accountId giả mạo                                                                                                                                                                 | Guest/anonymous/wrong Origin nhận `ACCESS_DENIED` (0 vé tạo mới); 6 tab đồng thời chỉ có **1** thành công và **5** nhận `QUEUE_ALREADY_ACTIVE`; vé giữ nguyên Elo snapshot DB                                                                                                                | 100% bị chặn đúng mã `ACCESS_DENIED`; đúng `1` vé `ACTIVE` / `5` `QUEUE_ALREADY_ACTIVE`; Elo snapshot `1485` không bị đổi khi sửa DB sau đó |  **PASS**  |
| **2. Nới cửa sổ Elo ±200 → ±400** _(BR-30, AC-25)_                | Đo chính xác tại từng mốc mili-giây trong SQL PostgreSQL: `200 @ 0 ms`, `250 @ 10.000 ms` (chưa ghép lúc `9.999 ms`), `300 @ 20.000 ms` (chưa lúc `19.999 ms`), `350 @ 30.000 ms`, `400 @ 40.000 ms`; trần `±400` không ghép chênh `401` kể cả sau `300 s`; điều kiện đối xứng `gap <= min(rA, rB)` | Chưa ghép ở `t - 1 ms`; ghép đúng lúc `t` và phát `MatchFound` (10+5, `RED`/`BLACK` đủ 2 phía, 2 vé `MATCHED`); chênh `401` không bao giờ ghép và không bị hết hạn; người mới vào (`±200`) chỉ ghép với người cũ (`±400`, chênh `250`) khi bản thân chờ đủ `10.000 ms`                       | Cả 5 bậc cửa sổ + ca đối xứng & trần `±400` đều khớp chính xác từng mili-giây trên PostgreSQL 16 thật                                       |  **PASS**  |
| **3. Ghép đồng thời & tiêu thụ 2 vé nguyên tử** _(NFR-21, AC-25)_ | 11 tài khoản join đồng thời + 4 worker `RankedService.sweep()` chạy song song; tranh chấp row-lock `CancelRankedQueue` vs `matchAnchor` (cả 2 chiều thắng)                                                                                                                                          | Tạo đúng **5** ván `PVP_RANKED` rời nhau (10 vé `MATCHED`, mỗi account tối đa 1 ván, mỗi người ghép nhận đúng 1 `MatchFound`), 1 người lẻ giữ `ACTIVE` (0 `MatchFound`); khi Cancel thắng thì 0 ván / 0 `MatchFound`; khi Match thắng thì Cancel trả `NOT_FOUND` và 2 phía nhận `MatchFound` | Đúng `5` ván rời nhau, `10` vé `MATCHED`, `1` vé `ACTIVE`, 0 trùng lặp; cả 2 nhánh tranh chấp row-lock đều giữ toàn vẹn nguyên tử           |  **PASS**  |
| **4. Hủy vé (A2) & Timeout không tạo ván** _(UC-18 A2, BR-31)_    | Hủy bằng `CancelRankedQueue` (không có & có `ticketId`), hủy lặp lại (`NOT_FOUND`); vé chạm mốc `expiresAt <= now`                                                                                                                                                                                  | Không tạo ván nào (`match.count = 0`), không phát `MatchFound`, vé chuyển `CANCELLED` hoặc `TIMED_OUT` với `matchId = null`, tài khoản join lại bình thường sau đó                                                                                                                           | 0 ván được tạo sau hủy và timeout; hủy lặp trả `NOT_FOUND`; rejoin sau hủy/timeout ghép trận mới thành công                                 |  **PASS**  |

## 3. Cách chạy lại (Windows PowerShell)

```powershell
# 1. Dựng PostgreSQL 16 tạm trên localhost
docker run --rm --detach --name xiangqi-qa211 `
  -e POSTGRES_USER=qa211 `
  -e POSTGRES_DB=qa211_test `
  -e POSTGRES_HOST_AUTH_METHOD=trust `
  -p 127.0.0.1::5432 `
  postgres:16-alpine

docker exec xiangqi-qa211 pg_isready -U qa211 -d qa211_test
$pgPort = (docker port xiangqi-qa211 5432/tcp).Split(':')[-1].Trim()
$env:TEST_DATABASE_URL = "postgresql://qa211@127.0.0.1:$pgPort/qa211_test"

# 2. Chạy toàn bộ bộ test ranked (47 test)
pnpm build
pnpm --filter @xiangqi/server exec vitest run src/modules/ranked/ src/database/ranked-ticket.db.test.ts

# 3. Dọn container tạm
docker stop xiangqi-qa211
Remove-Item Env:\TEST_DATABASE_URL
```
