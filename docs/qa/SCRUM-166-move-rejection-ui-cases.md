# Bộ ca kiểm thử UI các ca từ chối nước đi và rollback phía client

Task **SCRUM-166**, thuộc story **SCRUM-83 US-22 Từ chối nước và rollback phía client**.
Truy vết theo tiêu chí chấp nhận của story: **FR-12, AC-05, mục 9.4**.

Bộ ca kiểm tra hành vi giao diện (`MatchPage` / `XiangqiBoard` / `Toast`) khi một nước đi bị từ chối hoặc gặp sự cố mạng/version lệch, dựa trên hợp đồng `MoveRejectedError` trong `packages/shared/src/match.ts` và khóa mô phỏng `MOCK_REJECT_NEXT_MOVE_KEY` (`xq.mock.rejectNextMove`) trong `apps/web/src/services/mock/match.ts`.

Danh sách chi tiết từng ca kiểm thử nằm trong [SCRUM-166-move-rejection-ui-cases.csv](SCRUM-166-move-rejection-ui-cases.csv).

## Kết quả thực thi

Chạy ngày 02/12/2026 trên `main` sau khi merge **SCRUM-165** (PR #43), web ở chế độ mock
(`VITE_USE_MOCK=true`), Chrome, hai tab cùng trình duyệt làm hai kỳ thủ (Đỏ và Đen).

| Kết quả          | Số ca | Mã ca                                                                        |
| ---------------- | ----: | ---------------------------------------------------------------------------- |
| Pass             |    12 | ILL-01..03, TURN-01..02, STALE-01, STALE-03, FIN-01..02, NET-03, A11Y-01..02 |
| Pass (unit test) |     2 | NET-01, NET-02                                                               |
| Partial          |     1 | STALE-02                                                                     |
| Fail             |     0 |                                                                              |

- **NET-01, NET-02:** mock chạy ngay trong trang nên không giả được mất mạng hay timeout ACK;
  dùng kết quả unit test tương ứng trong `apps/web/src/pages/MatchPage.test.tsx` (đều pass).
- **STALE-02:** đồng hồ lấy từ snapshot đã có unit test; phần hiển thị "Chiếu!" thuộc
  US-24 (SCRUM-85), chưa làm nên chưa kiểm được trên giao diện.
- **STALE-01** và **FIN-01** dùng tình huống thật của mock (tăng `version` của ván, cho đồng hồ
  Đen còn 1 ms trong `xq.mock.matches`), không ép mã lỗi. Các ca còn lại ép mã lỗi bằng
  `xq.mock.rejectNextMove`; khi đó snapshot trả về là trạng thái hiện tại của ván.
- **Chưa chạy với server thật:** SCRUM-164 (`[BE] MoveRejected + snapshot chuẩn`) vẫn đang làm.
- Ảnh bằng chứng: thư mục [SCRUM-166-evidence](SCRUM-166-evidence/).

**Quan sát ngoài phạm vi US-22** (không tính là lỗi của story này):

- Sau khi ván kết thúc (FIN-01), thanh trên vẫn ghi "Lượt đi: Phe Đen" và chưa có thông báo
  thắng/thua; phần màn hình kết quả thuộc story kết thúc ván.

## Quy ước & cách thực hiện kiểm thử

1. **Môi trường:** `apps/web` chạy chế độ mock (`VITE_USE_MOCK=true pnpm --filter @xiangqi/web dev`) hoặc kết nối server thật. Tạo phòng ở tab 1, mở liên kết mời ở tab 2 cùng trình duyệt để có hai kỳ thủ.
2. **Cách kích hoạt ca từ chối ở chế độ mock:**
   - Mở trận đấu `/match/:matchId` (ví dụ sau khi tạo phòng và vào bàn).
   - Trước khi thực hiện nước đi cần test, đặt `localStorage.setItem('xq.mock.rejectNextMove', '<ERROR_CODE>')` (ví dụ `'STALE_STATE'`, `'MOVE_ILLEGAL'`, `'NOT_YOUR_TURN'`, `'GAME_FINISHED'`).
   - Thực hiện nước đi hợp lệ trên bàn cờ (ví dụ Pháo 2 bình 5).
3. **Điểm kiểm tra bắt buộc cho mỗi ca:**
   - **Bàn cờ (`XiangqiBoard`):** quân vừa đi phải quay về ô cũ (hoặc cập nhật đúng theo `details.snapshot.fen` đối với `STALE_STATE`), highlight `lastMove` khớp với `snapshot.lastMove`.
   - **Thông tin lượt & lịch sử (`TurnStatusBar`, `PlayerPanel`, Biên bản):** lượt hiện tại, số nước đi (`moveCount`), và biên bản không giữ nước bị từ chối.
   - **Thông báo lỗi (`Toast` / `Alert`):** hiển thị thông báo tiếng Việt rõ ràng (FR-25), không chỉ đổi màu, không treo trạng thái loading/khóa bàn cờ.
   - **Khả năng đi tiếp:** sau khi rollback (trừ `GAME_FINISHED`), người chơi vẫn chọn quân và gửi nước mới bình thường.

## Nhóm tình huống kiểm thử

| Nhóm                        | Mã ca                             | Mục tiêu                                                                                                                                                                |
| --------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MOVE_ILLEGAL`              | `REJ-ILL-01` đến `REJ-ILL-03`     | Nước bị server từ chối do sai luật: hoàn nguyên quân, giữ lượt & lịch sử, hiện toast tiếng Việt, không khóa bàn.                                                        |
| `NOT_YOUR_TURN`             | `REJ-TURN-01` đến `REJ-TURN-02`   | Gửi nước khi không phải lượt của mình: hoàn nguyên về snapshot, giữ đúng lượt đối thủ, hiện toast tiếng Việt.                                                           |
| `STALE_STATE`               | `REJ-STALE-01` đến `REJ-STALE-03` | Version client lệch server (ví dụ đối thủ vừa đi hoặc tab khác đã đi): thay thế toàn bộ board/lượt/đồng hồ theo `details.snapshot`, lịch sử không chứa nước bị từ chối. |
| `GAME_FINISHED`             | `REJ-FIN-01` đến `REJ-FIN-02`     | Ván đã kết thúc (hết giờ/đầu hàng/chiếu bí) trước khi nước tới server: đồng bộ kết quả từ `snapshot`, khóa thao tác đi quân tiếp.                                       |
| `NETWORK_ERROR` / `TIMEOUT` | `REJ-NET-01` đến `REJ-NET-03`     | Mất kết nối, timeout ACK, hoặc bấm gửi liên tiếp (double-submit): hoàn nguyên trạng thái lạc quan (nếu có), báo lỗi tiếng Việt, không tạo nước trùng.                   |
| `UI_ACCESSIBILITY`          | `REJ-A11Y-01` đến `REJ-A11Y-02`   | Kiểm tra hiển thị toast/rollback trên cả Desktop và Mobile (`360px`), thông báo lỗi có `role="alert"` / đọc được bằng văn bản tiếng Việt.                               |
