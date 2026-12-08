import { ErrorCode } from '@xiangqi/shared';
import { ApiRequestError, type ClientError } from './errors';

/** What the player can do next (FR-25: every error names the next step). */
export type ErrorAction = 'retry' | 'reenter' | 'newRoom' | 'home' | 'wait';

export interface ErrorView {
  message: string;
  action: ErrorAction;
}

export type ErrorKey = ClientError['code'];

/** Button text per action; `wait` needs no button, the screen recovers by itself. */
export const ACTION_LABEL: Record<ErrorAction, string | null> = {
  retry: 'Thử lại',
  reenter: 'Nhập mã khác',
  newRoom: 'Tạo phòng khác',
  home: 'Về trang chủ',
  wait: null,
};

/** One Vietnamese message per error code, SRS 9.4 first (US-30). */
export const ERROR_VIEWS: Record<ErrorKey, ErrorView> = {
  [ErrorCode.ROOM_NOT_FOUND]: {
    message: 'Không tìm thấy phòng. Hãy kiểm tra lại mã hoặc liên kết.',
    action: 'reenter',
  },
  [ErrorCode.ROOM_EXPIRED]: {
    message: 'Phòng đã hết hạn hoặc đã bị chủ phòng đóng.',
    action: 'newRoom',
  },
  [ErrorCode.ROOM_FULL]: { message: 'Phòng đã đủ hai người chơi.', action: 'newRoom' },
  [ErrorCode.NOT_YOUR_TURN]: {
    message: 'Chưa đến lượt bạn. Quân cờ đã được đưa về vị trí cũ.',
    action: 'wait',
  },
  [ErrorCode.MOVE_ILLEGAL]: {
    message: 'Nước đi không hợp lệ. Quân cờ đã được đưa về vị trí cũ.',
    action: 'wait',
  },
  [ErrorCode.STALE_STATE]: {
    message: 'Bàn cờ đã thay đổi trước khi nước đi tới máy chủ. Đã cập nhật trạng thái mới nhất.',
    action: 'wait',
  },
  [ErrorCode.GAME_FINISHED]: { message: 'Ván đấu đã kết thúc.', action: 'home' },
  [ErrorCode.RECONNECT_DENIED]: {
    message: 'Không khôi phục được ghế trong ván này. Hãy về trang chủ để bắt đầu ván mới.',
    action: 'home',
  },
  [ErrorCode.AI_UNAVAILABLE]: {
    message: 'Máy tạm thời chưa sẵn sàng. Bàn cờ được giữ nguyên.',
    action: 'retry',
  },
  [ErrorCode.ACCESS_DENIED]: { message: 'Bạn không có quyền xem nội dung này.', action: 'home' },
  [ErrorCode.QUEUE_ALREADY_ACTIVE]: {
    message: 'Bạn đang ở trong hàng đợi xếp hạng.',
    action: 'wait',
  },
  [ErrorCode.DRAW_OFFER_PENDING]: {
    message: 'Đang có một lời mời hòa chờ trả lời.',
    action: 'wait',
  },
  [ErrorCode.VALIDATION_FAILED]: {
    message: 'Thông tin chưa hợp lệ. Vui lòng kiểm tra lại.',
    action: 'reenter',
  },
  [ErrorCode.NOT_FOUND]: { message: 'Không tìm thấy dữ liệu.', action: 'home' },
  [ErrorCode.RATE_LIMITED]: {
    message: 'Bạn thao tác quá nhanh. Vui lòng chờ một chút rồi thử lại.',
    action: 'retry',
  },
  [ErrorCode.INTERNAL_ERROR]: {
    message: 'Máy chủ đang gặp sự cố. Vui lòng thử lại sau ít phút.',
    action: 'retry',
  },
  NETWORK_ERROR: { message: 'Không kết nối được máy chủ. Vui lòng thử lại.', action: 'retry' },
  TIMEOUT: { message: 'Không kết nối được máy chủ. Vui lòng thử lại.', action: 'retry' },
};

export function errorCodeOf(err: unknown): ErrorKey | null {
  return err instanceof ApiRequestError ? err.error.code : null;
}

/**
 * The message for an error on one screen: that screen's own wording first, then the table,
 * then the screen's fallback for an error without a known code.
 */
export function errorView(
  err: unknown,
  fallback: ErrorView,
  overrides: Partial<Record<ErrorKey, ErrorView>> = {},
): ErrorView {
  const code = errorCodeOf(err);
  if (!code) return fallback;
  return overrides[code] ?? ERROR_VIEWS[code] ?? fallback;
}
