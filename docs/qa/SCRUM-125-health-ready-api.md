# Kiểm thử API `/api/health`, `/api/ready` (DB up/down) & Log ẩn danh (`SCRUM-125`)

Task **SCRUM-125** (`[QA-API] Test API health/ready (DB up/down)`), thuộc story **SCRUM-66 — US-05 Health/Ready endpoint và log ẩn danh**.
Truy vết SRS (`SRS-SE214-XQ-01`): **UC-14, FR-26, NFR-15, AC-15**.

Bộ test E2E tự động nằm tại [health-ready.e2e.test.ts](../../apps/server/src/health/health-ready.e2e.test.ts), chạy trên toàn bộ `AppModule` thật (`RequestIdMiddleware` + `HttpExceptionFilter` + `HealthModule` + `DatabaseModule` + `GatewayModule` + `MatchModule`), kết nối tới PostgreSQL 16 thật qua một TCP proxy nội bộ có thể chuyển trạng thái **UP → DOWN → UP** và **HANG (treo TCP > 2 s)** mà không mock `PrismaService` hay `ReadinessService`.

## 1. Các hàm cần kiểm thử & Phạm vi

| Nhóm kiểm thử                                           | API / Event                                                                                                                       | Hàm & thành phần hệ thống                                                                                                           | Số ca E2E mới |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------: |
| Liveness & biên định tuyến                              | `GET /api/health`, `POST /api/health`, `POST /api/ready`, `GET /health`, `GET /ready`                                             | `HealthController.health`, `RequestIdMiddleware.use`, `resolveRequestId`, `HttpExceptionFilter.catch`                               |             2 |
| Readiness DB UP (đơn lẻ & đồng thời)                    | `GET /api/ready` (1 và 8 request song song)                                                                                       | `ReadyController.ready`, `ReadinessService.check`, `PrismaService.$queryRaw` (`SELECT 1`)                                           |             1 |
| Readiness DB DOWN → UP thực tế                          | `GET /api/ready` (503) + `GET /api/health` (200) khi cắt TCP DB, sau đó mở lại TCP DB (200)                                       | `ReadyController.ready`, `ReadinessService.check`, `HealthController.health`, `HttpExceptionFilter.catch`, `StructuredLogger.error` |             1 |
| Readiness DB HANG (timeout 2 s + phục hồi)              | 4× `GET /api/ready` song song + `GET /api/health` khi DB treo không phản hồi                                                      | `ReadinessService.check` (`READINESS_TIMEOUT_MS = 2000`, single-flight), `HealthController.health`                                  |             1 |
| Log lỗi ẩn danh có `requestId`, `matchId`, `reasonCode` | Socket `SubmitMove` (`MOVE_ILLEGAL`), Socket `Resign` (`ACCESS_DENIED`), HTTP `GET /api/matches/:id/replay` (`403 ACCESS_DENIED`) | `StructuredLogger`, `logContext`, `setVerifiedMatchId`, `runHandler`, `HttpExceptionFilter`, `ReplayController`, `MatchService`     |             1 |
| **Tổng bộ E2E mới (`health-ready.e2e.test.ts`)**        | HTTP + Socket.IO + PostgreSQL 16 thật                                                                                             | Toàn bộ luồng US-05                                                                                                                 |         **6** |

Các bộ test có sẵn liên quan cùng được chạy đối chiếu: `health.http.test.ts` (6), `health.integration.test.ts` (1), `health.controller.test.ts` (1), `structured-logging.test.ts` (19), `logging.socket.test.ts` (5) — tổng **38/38 test đạt**.

## 2. Tiêu chí kiểm thử & Kết quả mong muốn vs Thực tế

| Mã nhóm                          | Tiêu chí test                                                                                                                   | Kết quả mong muốn (Pass Criteria)                                                                                                                                                                                                                                                  | Kết quả thực tế (2026-12-19)                                                                                                                                                                                                          | Trạng thái |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `HLTH-01..02`                    | `GET /api/health` ẩn danh + `x-request-id` hợp lệ / không an toàn                                                               | Trả `200`, `{ status: 'ok', uptimeSeconds >= 0 }` nguyên không giảm; lặp lại `x-request-id` an toàn, thay thế `x-request-id` không an toàn bằng UUID; 0 log lỗi                                                                                                                    | `200 OK`, `uptimeSeconds` tăng đều, echo đúng `scrum125_health_01`, thay giá trị chứa secret bằng UUID, 0 log lỗi                                                                                                                     | **PASS**   |
| `HLTH-03`                        | Đường dẫn không có `/api` (`/health`, `/ready`) & phương thức `POST /api/health`, `POST /api/ready`                             | Trả `404` `ApiError` (`code: 'NOT_FOUND'`), có `requestId`, log JSON không rò rỉ `Authorization`/`Cookie`                                                                                                                                                                          | Cả 4 ca trả `404 NOT_FOUND`, 4 log `HTTP`, 0 rò rỉ secret (xem ghi chú về `/health` không có tiền tố bên dưới)                                                                                                                        | **PASS**   |
| `RDY-UP-01..02`                  | `GET /api/ready` đơn lẻ & 8 request song song khi DB UP                                                                         | Trả `200` `{ status: 'ready' }` qua `SELECT 1` thật trên PostgreSQL, echo đủ `x-request-id`, 0 log lỗi                                                                                                                                                                             | 1 + 8/8 trả `200` `{ status: 'ready' }`, 0 log lỗi                                                                                                                                                                                    | **PASS**   |
| `RDY-DOWN-01..02` & `RDY-REC-01` | Cắt kết nối TCP tới PostgreSQL (DB DOWN), gửi kèm `Cookie`/`Authorization`/query secret, sau đó khôi phục (DB UP)               | `/api/ready` → `503` `{ code: 'INTERNAL_ERROR', message: 'Service not ready', requestId }`; `/api/health` → vẫn `200`; log JSON có `requestId`, `reasonCode: 'INTERNAL_ERROR'`, không có `matchId`/token/`DATABASE_URL`; khi DB lên lại `/api/ready` tự về `200` không cần restart | `/api/ready` trả `503` đúng thân JSON & header, `/api/health` trả `200`, log ẩn danh khớp tuyệt đối, tự phục hồi `200` sau khi mở lại TCP                                                                                             | **PASS**   |
| `RDY-HANG-01`                    | Treo TCP tới PostgreSQL (blackhole), bắn 4× `/api/ready` song song + `/api/health`                                              | `/api/health` trả `200` nhanh (`< 1 s`); cả 4 `/api/ready` trả `503` quanh mốc `2.000 ms` (không treo vô hạn); sau khi gỡ treo `/api/ready` phục hồi `200`                                                                                                                         | Hoàn tất cả 4 probe trong `2.142 ms` (`503`), `/api/health` `200` ngay lập tức, sau đó phục hồi `200`                                                                                                                                 | **PASS**   |
| `LOG-01..02`                     | Lỗi trên ván thật (`MOVE_ILLEGAL` có quyền; `Resign` & HTTP replay `403` không có quyền)                                        | Lỗi hợp lệ ghi đủ `requestId`, `matchId`, `reasonCode: 'MOVE_ILLEGAL'`; lỗi không có quyền ghi `requestId`, `reasonCode: 'ACCESS_DENIED'` và **không** ghi `matchId`; 0 rò rỉ token thô, hash token, `guestId`, nickname, `DATABASE_URL`                                           | Khớp đầy đủ từng trường JSON cho cả Socket và HTTP, 0 rò rỉ token/định danh                                                                                                                                                           | **PASS**   |
| `LIVE-DOCKER`                    | Kiểm chứng trực tiếp trên binary build (`apps/server/dist/main.js`) bằng `docker stop` / `docker start` container PostgreSQL 16 | DB UP: `/api/health` `200`, `/api/ready` `200`; `docker stop`: `/api/ready` `503` (≤ 2 s), `/api/health` `200`, stdout JSON không lộ secret/DB URL; `docker start`: `/api/ready` tự về `200`                                                                                       | UP: `health` `200` (`42 ms`), `ready` `200` (`6 ms`); `docker stop`: `ready` `503` (`2.009 ms`), `health` `200` (`1 ms`); `docker start`: `ready` tự về `200` ngay lần gọi đầu (`4 ms`); kiểm toán `52` dòng JSON stdout: **0 rò rỉ** | **PASS**   |

### Ghi nhận hành vi thực tế của `AppModule`

- `RequestIdMiddleware` được đăng ký bằng `consumer.apply(RequestIdMiddleware).forRoutes('*')` cùng `app.setGlobalPrefix('api')`. Vì vậy mọi route dưới tiền tố `/api/*` (gồm `/api/health`, `/api/ready`, `POST /api/*`, `/api/matches/*`) đều chạy qua middleware và echo `x-request-id` trên response header; các đường dẫn ngoài `/api` (như `GET /health`, `GET /ready`) vẫn trả `404 NOT_FOUND` kèm `requestId` UUID mới sinh trong JSON body và log lỗi, nhưng không có header `x-request-id`.

## 3. Cách chạy lại (Windows PowerShell)

```powershell
# 1. Dựng PostgreSQL 16 tạm trên localhost (không đụng DB phát triển)
docker run --rm --detach --name xiangqi-qa125 `
  -e POSTGRES_USER=qa125 `
  -e POSTGRES_DB=qa125_test `
  -e POSTGRES_HOST_AUTH_METHOD=trust `
  -p 127.0.0.1::5432 `
  postgres:16-alpine

docker exec xiangqi-qa125 pg_isready -U qa125 -d qa125_test
$pgPort = (docker port xiangqi-qa125 5432/tcp).Split(':')[-1].Trim()
$env:TEST_DATABASE_URL = "postgresql://qa125@127.0.0.1:$pgPort/qa125_test"

# 2. Chạy bộ E2E SCRUM-125 và toàn bộ test health/logging
pnpm build
pnpm --filter @xiangqi/server exec vitest run src/health/ src/common/structured-logging.test.ts src/gateway/logging.socket.test.ts

# 3. Dọn container tạm sau khi xong
docker stop xiangqi-qa125
Remove-Item Env:\TEST_DATABASE_URL
```
