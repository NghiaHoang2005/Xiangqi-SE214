import { Link } from 'react-router-dom';
import type { CheckState, Side } from '@xiangqi/shared';
import { paths } from '../../routes';
import { useConnectionStore, type ConnectionStatus } from '../../stores/connection';

const CONNECTION_TEXT: Record<ConnectionStatus, string> = {
  idle: 'Chưa kết nối',
  connecting: 'Đang kết nối',
  connected: 'Đã kết nối',
  reconnecting: 'Đang kết nối lại',
  disconnected: 'Mất kết nối',
};

export interface TurnStatusBarProps {
  matchCode: string;
  modeLabel?: string;
  currentTurn: Side;
  isLive?: boolean;
  /** Whether the side to move is the viewer own seat; omitted for spectators or previews. */
  isSelfTurn?: boolean;
  /** Server check status for the current position (FR-14, NFR-16). */
  checkState?: CheckState;
  onFlipBoard?: () => void;
}

/**
 * Match sub-header & turn/check banner (Desktop white card and compact Mobile bar)
 * matching Figma "04. Match" & "Mobile - 04. Match" (v3).
 */
export function TurnStatusBar({
  matchCode,
  modeLabel = 'Phòng riêng',
  currentTurn,
  isLive = true,
  isSelfTurn,
  checkState = 'NONE',
  onFlipBoard,
}: TurnStatusBarProps) {
  const turnLabel = currentTurn === 'RED' ? 'Phe Đỏ' : 'Phe Đen';
  const selfSuffix = isSelfTurn === undefined ? '' : isSelfTurn ? ' (Bạn)' : ' (Đối thủ)';
  const isCheckmate = checkState === 'CHECKMATE';
  const isCheck = !isCheckmate && isLive && checkState === 'CHECK';
  const isAlert = isCheck || isCheckmate;
  const connection = useConnectionStore((s) => s.status);

  const pillClass = [
    'turn-status-pill',
    `is-${currentTurn.toLowerCase()}`,
    isCheck && 'is-check',
    !isLive && !isCheck && 'is-finished',
    isCheckmate && 'is-checkmate',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={`turn-bar ${isAlert ? 'is-check' : ''}`.trim()}>
      <div className="turn-bar-left">
        <Link to={paths.home} className="turn-back-btn" aria-label="Quay lại">
          ←
        </Link>
        <span className="turn-mode-title">
          <span className="turn-mode-dot" aria-hidden="true" />
          {modeLabel}
        </span>
        <span className="turn-bar-sep" aria-hidden="true">
          •
        </span>
        <span className="turn-room-pill">
          <span className="turn-room-prefix">Trận </span>#{matchCode}
        </span>
      </div>

      <div className="turn-bar-center">
        <span
          className={pillClass}
          role="status"
          aria-live="polite"
          data-check={isCheck ? 'check' : isCheckmate ? 'checkmate' : 'none'}
        >
          {isCheckmate ? (
            <>
              <span className="turn-check-tag">
                <span className="turn-check-icon" aria-hidden="true">
                  !
                </span>
                <strong>Chiếu bí!</strong>
              </span>
              <span className="turn-desktop-label">
                <span aria-hidden="true"> • </span>
                Đã kết thúc
              </span>
            </>
          ) : !isLive ? (
            <>
              <span className="turn-status-dot" aria-hidden="true" />
              <span>Đã kết thúc</span>
            </>
          ) : (
            <>
              {isCheck ? (
                <span className="turn-check-tag">
                  <span className="turn-check-icon" aria-hidden="true">
                    !
                  </span>
                  <strong>Chiếu!</strong>
                  <span aria-hidden="true">•</span>
                </span>
              ) : (
                <>
                  <span className="turn-status-dot" aria-hidden="true" />
                  <span className="turn-live-prefix">Đang diễn ra • </span>
                </>
              )}
              <span className="turn-desktop-label">
                Lượt đi: <strong>{turnLabel}</strong>
                {selfSuffix}
              </span>
              <span className="turn-mobile-label">
                {!isCheck && 'Lượt: '}
                <strong>{turnLabel}</strong>
              </span>
            </>
          )}
        </span>
      </div>

      <div className="turn-bar-right">
        {onFlipBoard && (
          <button
            type="button"
            className="turn-flip-btn"
            onClick={onFlipBoard}
            title="Đảo góc nhìn bàn cờ"
            aria-label="Đảo góc nhìn bàn cờ"
          >
            ⇅
          </button>
        )}
        <span
          className={`turn-mob-conn-dot is-${connection}`}
          role="img"
          aria-label={CONNECTION_TEXT[connection]}
          title={CONNECTION_TEXT[connection]}
        />
      </div>
    </div>
  );
}
