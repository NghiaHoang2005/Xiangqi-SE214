# Script kiểm thử tải API & Socket.IO (`SCRUM-222`)

Task **SCRUM-222** (`[QA-API] Script load test (k6/Artillery + socket)`), thuộc story **SCRUM-108 — US-47 Kiểm thử tải 20 ván đồng thời (bản rút gọn)**.
Truy vết SRS (`SRS-SE214-XQ-01`): **NFR-02, NFR-03, NFR-06, NFR-17, AC-12, R7** và điều kiện ghi nhận môi trường mục **11.3**.

Bộ script chạy trực tiếp vào backend NestJS + Socket.IO 4.8.4 + PostgreSQL 16 thật (không mock gateway, rules engine, AI worker hay database).

## 1. Cấu trúc bộ script

| Thành phần                                                                                             | Vai trò                                                                                                                      |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| [scripts/load-test/k6/xiangqi-load.js](../../scripts/load-test/k6/xiangqi-load.js)                     | Script tải chính bằng **k6** (`k6/http` + `k6/websockets` giao thức Engine.IO v4 / Socket.IO v4) với ngưỡng SLA tích hợp.    |
| [scripts/load-test/k6/lib/socket-io-client.js](../../scripts/load-test/k6/lib/socket-io-client.js)     | Client Engine.IO v4 / Socket.IO v4 cho k6 (handshake, ping/pong, ACK theo ID, event waiter, tách `CookieJar` cho mỗi guest). |
| [scripts/load-test/socket-load.mjs](../../scripts/load-test/socket-load.mjs)                           | Script tải dự phòng dùng trực tiếp `socket.io-client@4.8.4`, `@xiangqi/shared` và `@xiangqi/rules` (chạy không cần cài k6).  |
| [scripts/load-test/run-load-test.mjs](../../scripts/load-test/run-load-test.mjs)                       | CLI điều phối tự thu thập thông tin thiết bị mục 11.3, kiểm tra `/api/ready`, gọi driver `k6` hoặc `socket` và xuất JSON.    |
| [scripts/load-test/fixtures/pvp-50-plies.json](../../scripts/load-test/fixtures/pvp-50-plies.json)     | Kịch bản 50 nước đi hợp lệ (đủ 7 loại quân, 7 nước ăn quân, 1 nước chiếu và hóa giải chiếu, kèm 9 khai cuộc PVE).            |
| [apps/server/src/test/load-test-fixture.test.ts](../../apps/server/src/test/load-test-fixture.test.ts) | Unit test Vitest kiểm chứng tự động toàn bộ 50 nước đi, chu kỳ mở rộng và `stateHash` cuối ván đối chiếu `@xiangqi/rules`.   |

## 2. Kịch bản tải và tuân thủ quy tắc hệ thống

Mỗi lần chạy tiêu chuẩn thực thi đồng thời 4 kịch bản để phản ánh đúng tải thật của backend:

1. **`rtt_baseline` (t = 0 s):** Kiểm tra `GET /api/health`, `GET /api/ready` và gửi 30 gói `Ping` Socket.IO để đo RTT nền trước khi bơm tải.
2. **`pvp_matches` (t = 2 s, 20 ván = 40 client đồng thời, 50 nước/ván = 1.000 nước):**
   - Mỗi ván tạo 2 phiên khách riêng biệt qua `POST /api/guest-session` (`201 Created`) và mở 2 kết nối WebSocket Socket.IO độc lập (`RED`, `BLACK`).
   - Chủ phòng gọi `CreateRoom` (`15+5`, `preferredSide: 'RED'`), đối thủ gọi `JoinRoom({ roomId })`, cả hai nhận `MatchStarted` và gọi `JoinMatch({ matchId, afterPly: 0 })`.
   - Với từng nước đi (`ply 1..50`), đo từ trước lúc gửi `SubmitMove` đến khi nhận đủ cả `Ack`, `MoveAccepted` của người đi và `MoveAccepted` của đối thủ; đồng thời kiểm tra **NFR-06** (`stateHash === SHA-256(fen)` và khớp dữ liệu giữa 2 phía).
   - **Reconnect giữa ván (NFR-03):** Tại `ply 19` (`RED` ngắt kết nối) và `ply 36` (`BLACK` ngắt kết nối) — tổng **40 lượt reconnect** trong lúc 20 ván đang chạy song song. Script xác nhận đối thủ nhận `ConnectionState: RECONNECTING` (`policyDeadline - disconnectedAt = 600.000 ms`), đối thủ đi tiếp 1 nước, sau đó bên ngắt kết nối mở socket mới bằng cùng cookie `xq_rt` và gửi `JoinMatch({ matchId, afterPly })`. Đo toàn bộ thời gian kết nối lại + nhận snapshot bù đúng 1 nước đã lỡ + xác nhận đối thủ nhận `ConnectionState: CONNECTED`.
   - Sau `ply 50`, đối chiếu `finalFen` & `finalStateHash` rồi gọi `Resign` và xác nhận `GameEnded` để kết thúc ván sạch sẽ (không để tồn đọng ván `IN_PROGRESS` cho `ClockScheduler`).
3. **`ai_turns` (t = 2 s, chạy song song cùng 20 ván PVP):** Thực hiện 18 lượt AI chia đều cho `EASY`, `MEDIUM`, `HARD` (6 lượt/mức). Đo từ trước lúc người chơi gửi `SubmitMove` đến khi nhận `MoveAccepted` của `actorType: 'AI'` (bao gồm giao dịch nước người chơi, `AIThinking`, tìm nước trên worker thread, commit DB và phát sóng, giống chuẩn `docs/ai-turn-orchestrator.md`).
4. **`rtt_loaded` (t = 2 s, chạy song song):** Gửi `Ping` Socket.IO mỗi 250 ms (35 mẫu) và `GET /api/health` định kỳ trong suốt thời gian tải để xác nhận RTT dưới tải vẫn `≤ 100 ms`.

### Các quy tắc backend được tuân thủ trực tiếp trong script

- **Rate limit mã phòng (`SCRUM-226`):** `RoomCodeRateLimiter` giới hạn 10 lần `JoinRoom({ joinCode })` / 60 s / IP và chặn 15 phút (`RATE_LIMITED`). Script dùng luồng link mời `JoinRoom({ roomId })` theo [api-contract.md](../api-contract.md) mục 3 để tạo 20 phòng đồng thời từ một máy sinh tải mà không vượt ngưỡng chống dò mã phòng.
- **Giới hạn AI worker (`SCRUM-187`):** `AiWorkerService` chỉ nhận tối đa `AI_WORKER_LIMIT = 2` worker đồng thời và không xếp hàng (`AI_BUSY`). Tham số `AI_VUS` được kẹp trong khoảng `0..2` (mặc định `1`, kiểm thử tải cực đại dùng `2`).
- **Cookie phiên khách (`SCRUM-140`):** `POST /api/guest-session` gắn cờ `Secure` cho `xq_rt` và tái sử dụng phiên (`200 OK`, nhánh A1) nếu request mang sẵn cookie. Trong k6, mỗi lần tạo người chơi dùng một `new http.CookieJar()` cô lập và truyền thủ công `Cookie: xq_rt=...` vào handshake WebSocket.
- **Tránh race condition sự kiện:** Mọi waiter cho `MatchStarted`, `MoveAccepted`, `ConnectionState`, `AIThinking`, `GameEnded` đều được đăng ký **trước** khi gửi lệnh hoặc ngắt kết nối.

## 3. Tiêu chí chấp nhận & Truy vết SRS

| Tiêu chí US-47 / AC-12                  | Metric trong script                    | Ngưỡng đạt                  | Truy vết SRS          |
| --------------------------------------- | -------------------------------------- | --------------------------- | --------------------- |
| 20 ván đồng thời (40 client), 1000 nước | `matches_completed`, `moves_committed` | `>= 20` ván, `>= 1000` nước | NFR-17, AC-12, R7     |
| RTT ≤ 100 ms                            | `socket_rtt_ms`                        | `p95 <= 100 ms`             | NFR-02, AC-12, 11.3   |
| `SubmitMove → MoveAccepted` ≤ 500 ms    | `submit_move_accepted_ms`              | `p95 <= 500 ms`             | NFR-02, AC-12, R7     |
| Reconnect ≤ 2 s                         | `reconnect_ms`                         | `p95 <= 2000 ms`            | NFR-03, AC-12         |
| Phản hồi AI ≤ 2 s                       | `ai_turn_ms`                           | `p95 <= 2000 ms`            | NFR-02, NFR-17, AC-12 |
| Đồng bộ trạng thái 2 phía               | `state_hash_ok`                        | `rate == 100%`              | NFR-06                |
| Không lỗi giao thức / timeout           | `load_errors`                          | `count == 0`                | NFR-17, AC-12         |

## 4. Cách chạy lại an toàn (Windows PowerShell)

Chạy trên một container PostgreSQL 16 tạm, chỉ mở cổng trên `127.0.0.1` và không gắn volume dữ liệu phát triển.

### Bước 1: Dựng PostgreSQL tạm, chạy migration và build

```powershell
pnpm install --frozen-lockfile
pnpm build

docker run --rm --detach --name xiangqi-qa222 `
  -e POSTGRES_USER=qa222 `
  -e POSTGRES_DB=qa222_load `
  -e POSTGRES_HOST_AUTH_METHOD=trust `
  -p 127.0.0.1::5432 `
  postgres:16-alpine

docker exec xiangqi-qa222 pg_isready -U qa222 -d qa222_load
$pgPort = (docker port xiangqi-qa222 5432/tcp).Split(':')[-1].Trim()
$env:DATABASE_URL = "postgresql://qa222@127.0.0.1:$pgPort/qa222_load"
node apps/server/scripts/prisma.mjs migrate deploy
```

### Bước 2: Khởi chạy backend đã build trên cổng riêng (terminal 1)

```powershell
$env:DATABASE_URL = "postgresql://qa222@127.0.0.1:$pgPort/qa222_load"
$env:SERVER_PORT = "3222"
$env:TRUSTED_PROXY_CIDRS = ""
node apps/server/dist/main.js
```

### Bước 3: Chạy script tải (terminal 2)

```powershell
# Chạy bằng k6 (mặc định: 20 ván / 40 client / 1000 nước / 40 reconnect / 18 lượt AI)
node scripts/load-test/run-load-test.mjs --driver k6 --base-url http://127.0.0.1:3222 --out scripts/load-test/results/k6-full-20matches.json

# Chạy tải cực đại không nghỉ giữa các nước (pace=0) + bão hòa 2 AI worker (ai-vus=2)
node scripts/load-test/run-load-test.mjs --driver k6 --base-url http://127.0.0.1:3222 --pace 0 --ai-vus 2 --ai-turns 9 --out scripts/load-test/results/k6-burst-20matches.json

# Hoặc chạy trực tiếp bằng k6 CLI
k6 run -e BASE_URL=http://127.0.0.1:3222 scripts/load-test/k6/xiangqi-load.js

# Hoặc chạy bằng driver Node socket.io-client (khi máy chưa cài k6)
node scripts/load-test/run-load-test.mjs --driver socket --base-url http://127.0.0.1:3222 --out scripts/load-test/results/socket-full-20matches.json
```

### Bước 4: Dọn môi trường sau khi chạy

Dừng tiến trình `node apps/server/dist/main.js` bằng `Ctrl+C`, sau đó dừng container tạm (`--rm` sẽ tự xóa dữ liệu tạm):

```powershell
docker stop xiangqi-qa222
```

### Tham số tùy chỉnh

| Biến môi trường / Cờ CLI                | Mặc định                | Ý nghĩa                                                                             |
| --------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------- |
| `BASE_URL` / `--base-url`               | `http://127.0.0.1:3000` | Địa chỉ backend cần kiểm thử                                                        |
| `MATCH_COUNT` / `--matches`             | `20`                    | Số ván PVP đồng thời (`2 × MATCH_COUNT` client)                                     |
| `MOVES_PER_MATCH` / `--moves`           | `50`                    | Số nước mỗi ván (`MATCH_COUNT × MOVES_PER_MATCH = 1000`)                            |
| `MOVE_PACE_MS` / `--pace`               | `120`                   | Khoảng nghỉ giữa các nước trong một ván (`0` = burst tối đa)                        |
| `RECONNECT_PLIES` / `--reconnect-plies` | `19,36`                 | Danh sách ply kích hoạt ngắt/kết nối lại (`none` để tắt)                            |
| `AI_VUS` / `--ai-vus`                   | `1`                     | Số phiên AI chạy song song (`0..2`, theo `AI_WORKER_LIMIT`)                         |
| `AI_TURNS_PER_VU` / `--ai-turns`        | `18`                    | Số lượt AI mỗi phiên (luân phiên `EASY`, `MEDIUM`, `HARD`)                          |
| `SUMMARY_JSON` / `--out`                | _(trống)_               | Đường dẫn ghi file báo cáo JSON (được gitignore trong `scripts/load-test/results/`) |

## 5. Kết quả thực thi thực tế (theo mục 11.3)

### Môi trường đo (SRS 11.3)

- **Ngày thực hiện:** `2026-12-19`
- **Phiên bản mã nguồn (base commit `main`):** `a882315`
- **Thiết bị:** `Windows_NT 10.0.22631 (x64)`, CPU `AMD Ryzen 5 5600H with Radeon Graphics` (12 luồng logic), RAM `15.4 GiB`
- **Trình duyệt / Client sinh tải:**
  - Driver 1: `k6.exe v2.0.0` (`go1.26.3`, `windows/amd64`, `k6/websockets` Engine.IO v4 / Socket.IO v4 — client API headless cho tải 40 socket)
  - Driver 2: `Node.js v24.14.1` + `socket.io-client 4.8.4` + `@xiangqi/rules` (client API headless)
  - Ghi chú trình duyệt UI: tải 40 client chạy ở tầng API/Socket; ma trận kiểm thử trình duyệt giao diện (`Chrome Desktop 1366×768 / 360×780`) được ghi nhận riêng tại [qa-ui-matrix.md](../qa-ui-matrix.md).
- **Backend & Database:** NestJS build (`apps/server/dist/main.js`, Socket.IO `4.8.4`, `Node.js v24.14.1`) trên `http://127.0.0.1:3222` kết nối `PostgreSQL 16.16` (`postgres:16-alpine`, container cô lập `xiangqi-qa222` trên loopback `127.0.0.1`).
- **RTT đo được:** RTT nền `p50 = 0.33 ms / p95 = 0.44 ms` (`socket.io-client`) và `p95 = 1.00 ms` (`k6`, độ phân giải 1 ms); RTT dưới tải `p95 = 2.60–4.11 ms` (tải tiêu chuẩn) và `p95 = 10.30 ms` (tải burst `pace=0`). Tất cả đều đạt điều kiện **RTT ≤ 100 ms**.

### Lần chạy 1 — `k6` tải đồng thời tiêu chuẩn (`20 ván / 40 client / 1.000 nước / pace=120 ms / ai-vus=1`)

- Kết quả: **20/20 ván**, **1.000/1.000 nước**, **40/40 reconnect**, **18/18 lượt AI**, **100% đồng bộ `stateHash` (NFR-06)**, **0 lỗi**, exit code `0`.

| Chỉ số                       | Số mẫu |        p50 |        p95 |        p99 |        max |    Ngưỡng | Kết quả   |
| ---------------------------- | -----: | ---------: | ---------: | ---------: | ---------: | --------: | --------- |
| RTT (Socket Ping tổng hợp)   |     65 |    1.00 ms |    2.00 ms |    4.72 ms |    6.00 ms |  ≤ 100 ms | **Đạt**   |
| RTT (Nền trước tải)          |     30 |    0.00 ms |    1.00 ms |    1.00 ms |    1.00 ms |         — | Thông tin |
| RTT (Trong lúc tải)          |     35 |    1.00 ms |    2.60 ms |    5.32 ms |    6.00 ms |         — | Thông tin |
| HTTP `/api/health` RTT       |      8 |    1.06 ms |    1.41 ms |    1.45 ms |    1.45 ms |         — | Thông tin |
| `SubmitMove → MoveAccepted`  |   1000 |   36.00 ms |   60.00 ms |   94.03 ms |  107.00 ms |  ≤ 500 ms | **Đạt**   |
| `SubmitMove → Ack`           |   1000 |   36.00 ms |   60.00 ms |   94.03 ms |  107.00 ms |         — | Thông tin |
| `MoveAccepted` tới đối thủ   |    960 |   35.00 ms |   59.05 ms |   94.82 ms |  106.00 ms |         — | Thông tin |
| Reconnect (WS + JoinMatch)   |     40 |   64.50 ms |   78.05 ms |   80.22 ms |   81.00 ms | ≤ 2000 ms | **Đạt**   |
| Reconnect (`JoinMatch` Ack)  |     40 |   48.00 ms |   59.05 ms |   60.61 ms |   61.00 ms |         — | Thông tin |
| Phản hồi AI (tổng hợp 3 mức) |     18 |  287.50 ms | 1080.10 ms | 1089.62 ms | 1092.00 ms | ≤ 2000 ms | **Đạt**   |
| — AI mức `EASY`              |      6 |  175.50 ms |  260.00 ms |  270.40 ms |  273.00 ms |         — | Thông tin |
| — AI mức `MEDIUM`            |      6 |  287.50 ms |  366.25 ms |  377.25 ms |  380.00 ms |         — | Thông tin |
| — AI mức `HARD`              |      6 | 1062.00 ms | 1088.50 ms | 1091.30 ms | 1092.00 ms |         — | Thông tin |

### Lần chạy 2 — `k6` tải burst cực đại (`20 ván / 40 client / 1.000 nước / pace=0 ms / ai-vus=2`)

Chạy không nghỉ giữa các nước để dồn tải tối đa lên PostgreSQL/Gateway đồng thời bão hòa toàn bộ 2 luồng AI worker (`AI_WORKER_LIMIT = 2`):

- Kết quả: **20/20 ván**, **1.000/1.000 nước**, **40/40 reconnect**, **18/18 lượt AI**, **100% đồng bộ `stateHash`**, **0 lỗi**, exit code `0`.

| Chỉ số                                |    Số mẫu |       p50 |                          p95 |        p99 |                 max |    Ngưỡng | Kết quả   |
| ------------------------------------- | --------: | --------: | ---------------------------: | ---------: | ------------------: | --------: | --------- |
| RTT (Socket Ping tổng hợp)            |        65 |   1.00 ms |                     10.00 ms |   12.08 ms |            14.00 ms |  ≤ 100 ms | **Đạt**   |
| RTT (Trong lúc tải)                   |        35 |   6.00 ms |                     10.30 ms |   12.98 ms |            14.00 ms |         — | Thông tin |
| `SubmitMove → MoveAccepted`           |      1000 | 121.00 ms |                    214.05 ms |  250.01 ms |           271.00 ms |  ≤ 500 ms | **Đạt**   |
| Reconnect (WS + JoinMatch)            |        40 | 205.00 ms |                    339.00 ms |  343.88 ms |           347.00 ms | ≤ 2000 ms | **Đạt**   |
| Phản hồi AI (tổng hợp 3 mức)          |        18 | 679.50 ms |                   1258.75 ms | 1275.75 ms |          1280.00 ms | ≤ 2000 ms | **Đạt**   |
| — AI `EASY` / `MEDIUM` / `HARD` (p95) | 6 / 6 / 6 |         — | 428.75 / 902.00 / 1273.75 ms |          — | 430 / 906 / 1280 ms |         — | Thông tin |

### Lần chạy 3 — Đối chiếu bằng `socket.io-client` (`20 ván / 40 client / 1.000 nước / pace=120 ms / ai-vus=1`)

- Kết quả: **20/20 ván**, **1.000/1.000 nước**, **40/40 reconnect**, **18/18 lượt AI**, **100% đồng bộ `stateHash` (kiểm tra qua `@xiangqi/rules` `stateHash(parseFen(fen))`)**, **0 lỗi**, tổng thời gian `13.11 s`, exit code `0`.

| Chỉ số                                |    Số mẫu |            p50 |                          p95 |            p99 |                          max |    Ngưỡng | Kết quả   |
| ------------------------------------- | --------: | -------------: | ---------------------------: | -------------: | ---------------------------: | --------: | --------- |
| RTT (Socket Ping tổng hợp)            |        65 |        0.54 ms |                      3.40 ms |        4.37 ms |                      4.37 ms |  ≤ 100 ms | **Đạt**   |
| RTT (Nền / Dưới tải)                  |   30 / 35 | 0.33 / 1.61 ms |               0.44 / 4.11 ms | 0.49 / 4.37 ms |               0.49 / 4.37 ms |         — | Thông tin |
| `SubmitMove → MoveAccepted`           |      1000 |       35.37 ms |                     56.54 ms |       93.86 ms |                    112.05 ms |  ≤ 500 ms | **Đạt**   |
| Reconnect (WS + JoinMatch)            |        40 |       65.40 ms |                    135.64 ms |      141.63 ms |                    141.63 ms | ≤ 2000 ms | **Đạt**   |
| Phản hồi AI (tổng hợp 3 mức)          |        18 |      295.29 ms |                   1072.56 ms |     1072.56 ms |                   1072.56 ms | ≤ 2000 ms | **Đạt**   |
| — AI `EASY` / `MEDIUM` / `HARD` (p95) | 6 / 6 / 6 |              — | 293.62 / 502.70 / 1072.56 ms |              — | 293.62 / 502.70 / 1072.56 ms |         — | Thông tin |

### Kiểm tra toàn vẹn dữ liệu & log backend sau toàn bộ phiên chạy

Kiểm tra trực tiếp trên container PostgreSQL `xiangqi-qa222` và stdout log của NestJS sau cả các lượt smoke + 3 lượt full load test:

- Bảng `"match"`: **62 PVP `FINISHED`**, **60 PVE `FINISHED`**, **0 ván `IN_PROGRESS` tồn đọng**.
- Bảng `move`: **3.080 nước `HUMAN`** và **60 nước `AI`** khớp chính xác tổng số nước đã xác nhận (không mất nước, không ghi trùng).
- Bảng `room_seat`: **124/124 ghế** trở về trạng thái `CONNECTED` sau toàn bộ các đợt reconnect.
- Log backend (`StructuredLogger`): **0 dòng `error`** và **0 dòng `warn`**.

## 6. Giới hạn phạm vi đo

- Các số đo trên được thực hiện trên môi trường loopback cục bộ (`127.0.0.1`, RTT nền `< 1 ms`) nên phản ánh năng lực xử lý của máy chủ NestJS, Socket.IO, worker AI và PostgreSQL 16 mà chưa gồm độ trễ mạng WAN hoặc TLS/Nginx proxy.
- Khi triển khai lên môi trường staging/production hoặc chạy qua mạng thật, cần chạy lại `run-load-test.mjs --base-url <URL>` và ghi nhận lại RTT thực tế (đảm bảo điều kiện tiên quyết `RTT ≤ 100 ms` theo mục 11.3 trước khi kết luận ngưỡng hiệu năng của hạ tầng triển khai).
