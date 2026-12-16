import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { RECONNECT_GRACE_MS } from '@xiangqi/shared';
import type { ConnectionStatus } from '../../stores/connection';
import { useCornerDock } from '../ui/Toast';

const GRACE_MINUTES = RECONNECT_GRACE_MS / 60_000;

export interface ConnectionBannerProps {
  status: ConnectionStatus;
  /** policyDeadline of the opponent's seat while it is RECONNECTING, else null. */
  opponentDeadline: string | null;
  onReconnect: () => void;
  now?: () => number;
}

function useTicker(active: boolean, now: () => number): number {
  const [time, setTime] = useState(now);
  useEffect(() => {
    if (!active) return;
    setTime(now());
    const id = setInterval(() => setTime(now()), 1000);
    return () => clearInterval(id);
  }, [active, now]);
  return time;
}

function formatRemaining(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

const wallClock = (iso: string) =>
  new Date(iso).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });

export interface ConnCardProps {
  title: string;
  message: string;
  onClose: () => void;
  children: ReactNode;
}

/** Figma "Desktop - 01. Home (E2: Mất kết nối)", the Aside card. */
export function ConnCard({ title, message, onClose, children }: ConnCardProps) {
  return (
    <div className="match-conn-card">
      <span className="match-conn-icon">
        <img
          src="/assets/icon-alert-circle.svg"
          alt=""
          aria-hidden="true"
          width="16.6667"
          height="16.6667"
        />
      </span>
      <div className="match-conn-body">
        <div className="match-conn-head">
          <h2 className="match-conn-title">{title}</h2>
          <button type="button" className="match-conn-close" aria-label="Đóng" onClick={onClose}>
            <img
              src="/assets/icon-close.svg"
              alt=""
              aria-hidden="true"
              width="13.3333"
              height="21.3333"
            />
          </button>
        </div>
        <p className="match-conn-text">{message}</p>
        <div className="match-conn-actions">{children}</div>
      </div>
    </div>
  );
}

export function StatusDot({ children, hidden }: { children: ReactNode; hidden?: boolean }) {
  return (
    <span className="match-conn-status" aria-hidden={hidden || undefined}>
      <span className="match-conn-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

/** Own socket state and the opponent's seat state (FR-20), as text in a live region (NFR-16). */
export function ConnectionBanner({
  status,
  opponentDeadline,
  onReconnect,
  now = Date.now,
}: ConnectionBannerProps) {
  const time = useTicker(opponentDeadline !== null, now);
  const dock = useCornerDock();
  // Closing hides a card only until its state changes.
  const [closedStatus, setClosedStatus] = useState<ConnectionStatus | null>(null);
  const [closedDeadline, setClosedDeadline] = useState<string | null>(null);

  const lost = status === 'reconnecting' || status === 'disconnected';
  // `connecting` is a loss only after one: a session renewal also reconnects from scratch.
  const [lostBefore, setLostBefore] = useState(lost);
  if (status !== 'connecting' && lostBefore !== lost) setLostBefore(lost);
  const selfLost = lost || (status === 'connecting' && lostBefore);
  const showSelf = selfLost && closedStatus !== status;
  const showOpponent = opponentDeadline !== null && closedDeadline !== opponentDeadline;
  const remaining = opponentDeadline ? Date.parse(opponentDeadline) - time : 0;
  const graceNote = `Bạn có ${GRACE_MINUTES} phút để quay lại ván đấu.`;

  const stack = (
    <div className="match-conn-stack" role="status" aria-live="polite">
      {showSelf && (
        <ConnCard
          title="Mất kết nối máy chủ"
          message={
            status === 'disconnected'
              ? `Không thể tự kết nối lại. Kiểm tra đường truyền rồi thử lại. ${graceNote}`
              : `Dịch vụ hiện không khả dụng hoặc đường truyền bị gián đoạn. Đang thử kết nối lại... ${graceNote}`
          }
          onClose={() => setClosedStatus(status)}
        >
          <button type="button" className="match-conn-retry" onClick={onReconnect}>
            Thử lại ngay
          </button>
          <StatusDot>
            {status === 'disconnected' ? 'Đã ngừng tự kết nối' : 'Đang kết nối lại'}
          </StatusDot>
        </ConnCard>
      )}
      {showOpponent && (
        <ConnCard
          title="Đối thủ mất kết nối"
          message={
            remaining > 0
              ? `Đối thủ có thể quay lại trước ${wallClock(opponentDeadline)}.`
              : 'Đối thủ đã hết thời gian kết nối lại. Đang chờ máy chủ chốt kết quả.'
          }
          onClose={() => setClosedDeadline(opponentDeadline)}
        >
          {remaining > 0 && <StatusDot hidden>Còn {formatRemaining(remaining)}</StatusDot>}
        </ConnCard>
      )}
    </div>
  );
  // In the app the cards join the toast dock so the two never overlap; alone (tests), render inline.
  return dock ? createPortal(stack, dock) : stack;
}
