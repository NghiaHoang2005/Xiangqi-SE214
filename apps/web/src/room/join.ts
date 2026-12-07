import { ErrorCode, type RoomView } from '@xiangqi/shared';
import { errorView, type ErrorView } from '../lib/errorMessages';
import { paths } from '../routes';

export type JoinFailure = ErrorView;

const JOIN_FALLBACK: ErrorView = {
  message: 'Không vào được phòng. Vui lòng thử lại.',
  action: 'retry',
};

export function joinFailure(err: unknown): JoinFailure {
  return errorView(err, JOIN_FALLBACK, {
    // The guest session may simply need renewing, so trying again can help.
    [ErrorCode.ACCESS_DENIED]: JOIN_FALLBACK,
    [ErrorCode.VALIDATION_FAILED]: {
      message: 'Mã phòng hoặc liên kết không hợp lệ.',
      action: 'reenter',
    },
  });
}

/** The second seat starts the match at once (AC-01), so a join can land straight in it. */
export function pathAfterJoin(room: RoomView): string {
  return room.matchId ? paths.match(room.matchId) : paths.room(room.roomId);
}
