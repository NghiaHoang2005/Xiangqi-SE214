# Kiểm thử API quyết toán Elo idempotent, công thức & ván hòa (`SCRUM-216`)

Task **SCRUM-216** (`[QA-API] Test công thức, idempotent, hòa`), thuộc story **SCRUM-104 — US-43 Quyết toán Elo idempotent**.
Truy vết SRS (`SRS-SE214-XQ-01`): **UC-19, FR-37, FR-40, BR-26..BR-29, BR-32, NFR-20, AC-27**.

Bộ test E2E tự động nằm tại [elo-settlement.e2e.test.ts](../../apps/server/src/modules/match/elo-settlement.e2e.test.ts), chạy trên toàn bộ `AppModule` thật (`GameGateway`, `MatchService`, `MatchRepository`, `settleRankedMatch`, `calculateEloSettlement`, `AiWorkerService` bản build và PostgreSQL 16 thật) không mock database hay giao dịch quyết toán.

## 1. Các hàm cần kiểm thử & Phạm vi

| Nhóm kiểm thử                                            | API / Socket Event                                                                                                                                                                                      | Hàm backend & Shared chịu tải                                                                                                                                                                                | Số ca mới |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------: |
| Công thức Elo chuẩn (`K = 32`, `S = 1 / 0.5 / 0`)        | Hàm dùng chung `@xiangqi/shared`                                                                                                                                                                        | `calculateEloSettlement` (`packages/shared/src/match.ts`)                                                                                                                                                    |        12 |
| Hòa (`S = 0.5`), phát `RatingUpdated`, `eloAchievedAt`   | `DrawOffer` → `DrawResponse(ACCEPT)` → `GameEnded` + `RatingUpdated`, `JoinMatch` (`ratingChanges`)                                                                                                     | `GameGateway.offerDraw`, `answerDraw`, `publishEnded`, `MatchService.answerDraw`, `MatchRepository.finalizeLocked`, `settleRankedMatch`, `ratingPayload`                                                     |         2 |
| Chiếu bí, Đầu hàng, Hết giờ & Idempotent / 1 transaction | `SubmitMove` (`CHECKMATE`) + retry cùng `moveId`; `Resign` lặp (E3); `checkTimeout` song song; 2 ván cùng 1 account kết thúc đồng thời; rollback transaction; insert trùng `RatingSettlement` (`P2002`) | `GameGateway.submitMove`, `resign`, `MatchService.finalizeMatch`, `checkTimeout`, `MatchRepository.commitMove`, `finalizeLocked`, `settleRankedMatch` (`ORDER BY account_id FOR UPDATE` + `Unique(matchId)`) |         3 |
| Không đổi Elo với PVP thường & PVE                       | `CreateRoom`/`JoinRoom`/`Resign` (kể cả socket mang đồng thời cookie guest + account); `CreateAIMatch`/`Resign`                                                                                         | `GameGateway.createRoom`, `joinRoom`, `createAIMatch`, `resign`, `settleRankedMatch` (`mode !== 'PVP_RANKED'`)                                                                                               |         2 |
| **Tổng bộ E2E mới (`elo-settlement.e2e.test.ts`)**       | Socket.IO + PostgreSQL 16 thật                                                                                                                                                                          | Toàn bộ luồng US-43                                                                                                                                                                                          |    **19** |

Các bộ test có sẵn cùng chạy đối chiếu: `rating-settlement.db.test.ts` (3), `finalize-match.test.ts` (39), `packages/shared/src/match.test.ts` (2) — tổng **63/63 test đạt**.

## 2. Tiêu chí kiểm thử & Kết quả mong muốn vs Thực tế

| Nhóm                                                                              | Tiêu chí test                                                                                                                                                                                                                                                          | Kết quả mong muốn (Pass Criteria)                                                                                                                                                                                                                                                                              | Kết quả thực tế (2026-12-19)                                                                                                                   | Trạng thái |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | :--------: |
| **1. Công thức Elo** _(BR-26..BR-29)_                                             | Kiểm tra 12 tổ hợp `Ra vs Rb` (`1200/1200`, `1200/1400`, `1200/1600`, `1600/1200`) cho cả `RED` thắng (`S=1`), `BLACK` thắng (`S=0`) và Hòa (`S=0.5`) theo `E = 1/(1 + 10^((Rb-Ra)/400))`, `R' = round(R + 32*(S - E))`                                                | Đúng từng giá trị làm tròn (`±16`, `0`, `±24`, `±8`, `±29`, `±3`, `±13`), tổng `deltaRed + deltaBlack === 0`, đối xứng đảo chiều                                                                                                                                                                               | Khớp tuyệt đối 12/12 tổ hợp                                                                                                                    |  **PASS**  |
| **2. Ván hòa (`S = 0.5`) & phát `RatingUpdated`** _(UC-19, FR-37, AC-27)_         | Hòa qua `DrawOffer` → `DrawResponse(ACCEPT)` cho 2 ca: ngang Elo (`1200 vs 1200` → `0 / 0`) và lệch Elo (`1200 vs 1400` → `+8 / -8`)                                                                                                                                   | Cả 2 socket nhận đúng 1 `GameEnded(DRAW_AGREEMENT, winner: null)` và 1 `RatingUpdated`; `rankedDraws` tăng `+1`; ngang Elo giữ nguyên `eloAchievedAt` cũ, lệch Elo cập nhật `eloAchievedAt = settledAt`; `JoinMatch` sau ván trả đúng `ratingChanges`                                                          | Cả 2 ca hòa ngang và lệch Elo đều phát đúng 1 `RatingUpdated`, lưu đúng `RatingSettlement`, cập nhật `rankedDraws` & `eloAchievedAt` chuẩn xác |  **PASS**  |
| **3. Chiếu bí, Đầu hàng, Hết giờ & Idempotent / 1 Transaction** _(BR-32, NFR-20)_ | Chiếu bí `1200 vs 1600` (`+29 / -29`) + retry cùng `moveId` (E3); 2 lệnh `Resign` đồng thời; 2 `checkTimeout` song song; insert trùng `RatingSettlement` DB; gọi lặp `settleRankedMatch`; 2 ván cùng 1 account kết thúc đồng thời; lỗi giữa transaction sau quyết toán | Mỗi ván chỉ tạo **1** dòng `RatingSettlement` (insert trùng báo `P2002`), chỉ cộng Elo **1 lần**, phát **1** `RatingUpdated`; 2 ván song song cùng account A (`1200 -> 1216 -> 1231`, `rankedWins = 2`) không mất cập nhật; lỗi transaction rollback đồng thời cả `match`, `ratingSettlement` và `account.elo` | Tất cả 3 ca (Chiếu bí + replay, Resign/Timeout lặp, 2 ván song song + rollback) đều giữ nguyên tính nguyên tử và idempotent 100%               |  **PASS**  |
| **4. PVP thường & PVE không đổi Elo** _(FR-40, BR-32)_                            | Kết thúc ván PVP thường (kể cả khi socket mang kèm cookie `xq_account_access` của tài khoản đang đăng nhập) và ván PVE với máy                                                                                                                                         | Phát `GameEnded`, **không** phát `RatingUpdated`, `ratingSettlement.count === 0`, `account.elo` và `rankedWins`/`rankedDraws`/`rankedLosses` giữ nguyên, `JoinMatch` không có `ratingChanges`                                                                                                                  | Cả PVP thường (`1350`) lẫn PVE (`1420`) đều giữ nguyên Elo & bộ đếm, `0` `RatingUpdated`, `0` `RatingSettlement`                               |  **PASS**  |

## 3. Cách chạy lại (Windows PowerShell)

```powershell
# 1. Dựng PostgreSQL 16 tạm trên localhost
docker run --rm --detach --name xiangqi-qa216 `
  -e POSTGRES_USER=qa216 `
  -e POSTGRES_DB=qa216_test `
  -e POSTGRES_HOST_AUTH_METHOD=trust `
  -p 127.0.0.1::5432 `
  postgres:16-alpine

docker exec xiangqi-qa216 pg_isready -U qa216 -d qa216_test
$pgPort = (docker port xiangqi-qa216 5432/tcp).Split(':')[-1].Trim()
$env:TEST_DATABASE_URL = "postgresql://qa216@127.0.0.1:$pgPort/qa216_test"

# 2. Build (cần dist cho AiWorkerService trong ca PVE) và chạy bộ test quyết toán Elo
pnpm build
pnpm --filter @xiangqi/server exec vitest run src/modules/match/elo-settlement.e2e.test.ts src/modules/match/rating-settlement.db.test.ts src/modules/match/finalize-match.test.ts

# 3. Dọn container tạm
docker stop xiangqi-qa216
Remove-Item Env:\TEST_DATABASE_URL
```
