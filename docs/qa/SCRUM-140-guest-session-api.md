# Kiểm thử API guest session

Task **SCRUM-140**, thuộc **US-11 Tạo và tái sử dụng phiên khách**.
Bộ test gọi HTTP thật vào NestJS và lưu dữ liệu trong PostgreSQL thật, không mock
controller, service hoặc database.

Test tự động nằm tại
[guest-session.e2e.test.ts](../../apps/server/src/modules/auth/guest-session.e2e.test.ts).
Hợp đồng kiểm thử là mục Guest session trong [api-contract.md](../api-contract.md)
và các kiểu tại [guest-session.ts](../../packages/shared/src/guest-session.ts).

## Phạm vi và truy vết

| Nhóm                 | Nội dung                                                                                                                                                           | Số test |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------: |
| Tạo phiên và cookie  | Tạo phiên ẩn danh, UUID, thời hạn 30 ngày, chỉ trả trường công khai, chỉ lưu hash token, chuẩn hóa nickname, độ dài biên và Unicode, hai client có danh tính riêng |       9 |
| A1 tái sử dụng phiên | Giữ guestId và token, không tạo thêm bản ghi, không ghi đè nickname đã có, bổ sung nickname cho phiên ẩn danh, gia hạn trên POST, GET và PATCH                     |       7 |
| Xác thực nickname    | Từ chối dữ liệu quá ngắn, quá dài hoặc sai kiểu; PATCH thiếu nickname; rollback khi không hợp lệ; cập nhật và xóa nickname qua API                                 |      18 |
| Phiên không hợp lệ   | GET và PATCH thiếu cookie, cookie sai định dạng, token không tồn tại hoặc hết hạn; POST tạo phiên mới khi token không dùng được                                    |      11 |
| Tổng                 | HTTP E2E với PostgreSQL                                                                                                                                            |      45 |

A1 được ghi rõ trong hợp đồng API. Task còn nhắc E1 và E2 nhưng repo chưa có
mô tả chi tiết hai nhánh đó của UC-01. Các ca lỗi trên bám theo mã HTTP và mã lỗi
đã công bố; cần đối chiếu mô tả UC-01 trước khi gắn từng nhóm vào nhãn E1 hoặc E2.

## Các kết quả cần xác nhận

- `POST /api/guest-session`: trả `201` khi tạo mới, `200` khi tái sử dụng.
- `GET /api/guest-session/me` và `PATCH /api/guest-session/me`: trả `200` khi thành công.
- Nickname không hợp lệ: `400 VALIDATION_FAILED`, có `details.field = nickname`.
- GET hoặc PATCH không xác thực được: `401 ACCESS_DENIED`, không phát cookie mới.
- Mã lỗi và header phản hồi giữ cùng request ID do client gửi.
- Cookie `xq_rt` có `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/` và thời hạn 30 ngày.
- Token gốc chỉ đi qua cookie, không có trong JSON phản hồi hay bản ghi database;
  database chỉ chứa SHA-256 của token.
- Request hợp lệ gia hạn phiên và cookie. PATCH hoặc thao tác bổ sung nickname
  không hợp lệ phải rollback cả nickname lẫn thời hạn và thời điểm truy cập.
- Phiên hết hạn không được hồi sinh bởi GET hoặc PATCH. POST tạo danh tính và token mới,
  giữ nguyên bản ghi hết hạn của phiên cũ.

Test dựng dữ liệu hết hạn bằng Prisma, sau đó gửi yêu cầu HTTP và đọc lại database
để kiểm tra kết quả. Không gọi trực tiếp GuestSessionService để thay thế thao tác API.
Cookie được chuyển thủ công giữa các request Node; bộ test kiểm tra cờ `Secure`
nhưng không xác nhận hành vi trình duyệt, HTTPS, giao diện hoặc Socket.IO.

## Chạy trên Windows

Cần Node, pnpm và PostgreSQL dành riêng cho test. Bộ test reset và áp dụng lại
migrations cho database trong `TEST_DATABASE_URL`; không trỏ biến này đến dữ liệu
phát triển hoặc dữ liệu thật. Khi không có biến này, các test database bị skip.
CI hiện đã cấp PostgreSQL và biến môi trường này.

Ví dụ tạo PostgreSQL tạm, chỉ mở cổng trên localhost và không gắn volume:

```powershell
docker run --rm --detach --name xiangqi-qa140 -e POSTGRES_USER=qa140 -e POSTGRES_DB=qa140_test -e POSTGRES_HOST_AUTH_METHOD=trust -p 127.0.0.1::5432 postgres:16-alpine
docker exec xiangqi-qa140 pg_isready -U qa140 -d qa140_test
```

Chỉ chạy tiếp khi `pg_isready` trả `accepting connections`; nếu chưa sẵn sàng,
chạy lại lệnh kiểm tra. Sau đó, từ thư mục gốc repo:

```powershell
$qa140Port = (docker port xiangqi-qa140 5432/tcp).Split(':')[-1]
$env:TEST_DATABASE_URL = "postgresql://qa140@127.0.0.1:$qa140Port/qa140_test"
pnpm.cmd build
pnpm.cmd --filter @xiangqi/server exec vitest run src/modules/auth/guest-session.e2e.test.ts
```

Chạy toàn bộ test backend trên cùng database test:

```powershell
pnpm.cmd --filter @xiangqi/server test
```

Dừng container sau khi hoàn tất; do dùng `--rm`, database tạm cũng bị xóa:

```powershell
docker stop xiangqi-qa140
Remove-Item Env:\TEST_DATABASE_URL
```

## Kết quả thực hiện

Ngày **2026-11-30**, trên code nền **09bcc91**, dùng PostgreSQL 16 trong container
tạm chỉ mở cổng localhost, không có volume lưu dữ liệu phát triển.

- Bộ E2E guest session: **45 trên 45 test đạt**, không skip.
- Toàn bộ test backend: **75 trên 75 test đạt**, không skip.
- Build và typecheck toàn repo đạt.
- ESLint và Prettier của các file code thay đổi đạt.

Helper reset database được đổi sang chạy Prisma bằng Node trực tiếp để hoạt động
trên Windows và Linux, thay vì phụ thuộc khả năng thực thi shim `pnpm` của shell.
Không thay đổi API hoặc logic guest session của production.
