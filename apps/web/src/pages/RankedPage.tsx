import {
  eloWindowAt,
  ErrorCode,
  MATCHMAKING_WINDOW,
  RANKED_TIME_CONTROL,
  type MatchFoundPayload,
  type RankedTicketView,
} from '@xiangqi/shared';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Badge, Button } from '../components/ui';
import { errorCodeOf, errorView } from '../lib/errorMessages';
import { rankedEntryState } from '../match/rankedEntry';
import { paths } from '../routes';
import { getServices } from '../services';
import { withSession } from '../session/bootstrap';
import { useAccountStore } from '../stores/account';
import { useConnectionStore } from '../stores/connection';
import { useSessionStore } from '../stores/session';

type QueuePhase = 'idle' | 'joining' | 'searching' | 'cancelling' | 'matched';

function formatElapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function queueErrorMessage(err: unknown): string {
  return errorView(
    err,
    { message: 'Không thể tham gia hàng đợi xếp hạng. Vui lòng thử lại.', action: 'retry' },
    {
      [ErrorCode.ACCESS_DENIED]: {
        message: 'Bạn cần đăng nhập để đấu xếp hạng.',
        action: 'home',
      },
    },
  ).message;
}

/** US-41 / UC-18 (SCRUM-210): Ranked lobby, Elo window progression, search & cancel. */
export function RankedPage() {
  const navigate = useNavigate();
  const account = useAccountStore((s) => s.account);
  const sessionReady = useSessionStore((s) => s.status === 'ready');
  const connected = useConnectionStore((s) => s.status === 'connected');

  const [phase, setPhase] = useState<QueuePhase>('idle');
  const [ticket, setTicket] = useState<RankedTicketView | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [error, setError] = useState('');
  const [alreadyActive, setAlreadyActive] = useState(false);

  const ticketRef = useRef<RankedTicketView | null>(null);
  const matchedRef = useRef(false);

  const setActiveTicket = (next: RankedTicketView | null) => {
    ticketRef.current = next;
    setTicket(next);
  };

  // The match page orients the board from MatchFound until its JoinMatch Ack arrives.
  useEffect(() => {
    const off = getServices().ranked.onMatchFound((found: MatchFoundPayload) => {
      if (!found.matchId || matchedRef.current) return;
      matchedRef.current = true;
      setActiveTicket(null);
      setPhase('matched');
      navigate(paths.match(found.matchId), { state: rankedEntryState(found) });
    });
    return off;
  }, [navigate]);

  // Cancel any active queue ticket if the user leaves the lobby before matching.
  useEffect(() => {
    return () => {
      const current = ticketRef.current;
      if (current && !matchedRef.current) {
        void getServices()
          .ranked.cancelQueue(current.ticketId)
          .catch(() => {});
      }
    };
  }, []);

  // Tick elapsed wait seconds every second while searching (drives ±200..±400 Elo display).
  useEffect(() => {
    if (phase !== 'searching' || !ticket) return;
    const startedMs = Date.now();
    const update = () => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedMs) / 1000)));
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [phase, ticket]);

  const canJoin = Boolean(account) && sessionReady && connected && phase === 'idle';
  const currentRadius = ticket
    ? Math.max(ticket.windowRadius, eloWindowAt(elapsedSeconds))
    : MATCHMAKING_WINDOW.initial;
  const displayElo = ticket?.elo ?? account?.elo ?? 0;

  async function handleJoinQueue() {
    if (!canJoin) return;
    setError('');
    setAlreadyActive(false);
    setPhase('joining');
    try {
      const joined = await withSession(() => getServices().ranked.joinQueue());
      if (matchedRef.current) return;
      if (joined.status === 'MATCHED') {
        setPhase('matched');
        return;
      }
      setElapsedSeconds(0);
      setActiveTicket(joined);
      setPhase('searching');
    } catch (err) {
      const code = errorCodeOf(err);
      setAlreadyActive(code === ErrorCode.QUEUE_ALREADY_ACTIVE);
      setError(queueErrorMessage(err));
      setPhase('idle');
    }
  }

  async function handleCancelQueue() {
    if (phase !== 'searching' && !alreadyActive) return;
    const targetId = ticketRef.current?.ticketId;
    setError('');
    setPhase('cancelling');
    try {
      await withSession(() => getServices().ranked.cancelQueue(targetId));
      setActiveTicket(null);
      setAlreadyActive(false);
      setElapsedSeconds(0);
      setPhase('idle');
    } catch (err) {
      setError(queueErrorMessage(err));
      setPhase(ticketRef.current ? 'searching' : 'idle');
    }
  }

  return (
    <section className="create-room ranked-lobby">
      <button type="button" className="create-room-back" onClick={() => navigate(paths.home)}>
        <img src="/assets/icon-arrow-left.svg" alt="" aria-hidden="true" width="10" height="10" />
        Về trang chủ
      </button>

      <header className="create-room-header">
        <h1 className="create-room-title">Đấu xếp hạng</h1>
        <p className="create-room-lead">
          Ghép trận tự động theo Elo với đồng hồ chuẩn {RANKED_TIME_CONTROL.initialMinutes} phút +{' '}
          {RANKED_TIME_CONTROL.incrementSeconds} giây mỗi nước.
        </p>
      </header>

      {!account ? (
        <div className="create-room-card ranked-gate-card">
          <h2 className="ranked-card-heading">Cần đăng nhập để đấu xếp hạng</h2>
          <p className="muted ranked-card-desc">
            Chế độ đấu xếp hạng chỉ dành cho tài khoản đã đăng nhập để tính và lưu điểm Elo.
          </p>
          <div className="ranked-gate-actions">
            <Button variant="primary" size="lg" onClick={() => navigate(paths.login)}>
              Đăng nhập
            </Button>
            <Button variant="secondary" size="lg" onClick={() => navigate(paths.home)}>
              Về trang chủ
            </Button>
          </div>
        </div>
      ) : (
        <div className="create-room-grid ranked-grid">
          <section className="create-room-card" aria-label="Thông tin xếp hạng của bạn">
            <h2 className="ranked-card-heading">Hồ sơ xếp hạng</h2>
            <dl className="ranked-specs">
              <div className="ranked-spec-row">
                <dt>Tài khoản</dt>
                <dd>{account.email}</dd>
              </div>
              <div className="ranked-spec-row">
                <dt>Elo hiện tại</dt>
                <dd className="ranked-elo-value">{displayElo} Elo</dd>
              </div>
              <div className="ranked-spec-row">
                <dt>Đồng hồ</dt>
                <dd>
                  {RANKED_TIME_CONTROL.initialMinutes} phút + {RANKED_TIME_CONTROL.incrementSeconds}
                  s
                </dd>
              </div>
              <div className="ranked-spec-row">
                <dt>Phạm vi ghép</dt>
                <dd>
                  ±{MATCHMAKING_WINDOW.initial} Elo (tối đa ±{MATCHMAKING_WINDOW.max} Elo)
                </dd>
              </div>
            </dl>
            <p className="create-room-note">
              <img src="/assets/icon-info.svg" alt="" aria-hidden="true" width="17" height="17" />
              Hệ thống tự động nới +{MATCHMAKING_WINDOW.stepEvery10s} Elo mỗi 10 giây nếu chưa có
              đối thủ phù hợp.
            </p>
          </section>

          <section className="create-room-card ranked-queue-card" aria-label="Trạng thái hàng đợi">
            <h2 className="ranked-card-heading">Hàng đợi ghép trận</h2>

            {phase === 'searching' || phase === 'cancelling' ? (
              <div className="ranked-searching" role="status" aria-live="polite">
                <div className="ranked-searching-head">
                  <Badge variant="warning" icon="⏳">
                    Đang tìm đối thủ…
                  </Badge>
                  <span className="ranked-timer" aria-label="Thời gian đã chờ">
                    {formatElapsed(elapsedSeconds)}
                  </span>
                </div>
                <p className="ranked-window-text">
                  Phạm vi tìm kiếm: <strong>±{currentRadius} Elo</strong> (
                  {Math.max(0, displayElo - currentRadius)} – {displayElo + currentRadius})
                </p>
                <p className="muted ranked-card-desc">
                  Hủy tìm trận sẽ dừng vé chờ ngay và không tạo ván đấu.
                </p>
                <Button
                  type="button"
                  variant="danger"
                  size="lg"
                  loading={phase === 'cancelling'}
                  disabled={phase === 'cancelling'}
                  onClick={handleCancelQueue}
                >
                  Hủy tìm trận
                </Button>
              </div>
            ) : phase === 'matched' ? (
              <div className="ranked-searching" role="status" aria-live="polite">
                <Badge variant="success" icon="✓">
                  Đã tìm thấy đối thủ! Đang vào bàn đấu…
                </Badge>
              </div>
            ) : (
              <div className="ranked-idle">
                <p className="muted ranked-card-desc">
                  Sẵn sàng ghép trận 10+5 với kỳ thủ có mức Elo tương đương.
                </p>
                <div className="ranked-feedback" aria-live="polite">
                  {error && (
                    <p className="create-room-error" role="alert">
                      {error}
                    </p>
                  )}
                  {!error && !(sessionReady && connected) && (
                    <p className="muted">Đang kết nối đến máy chủ…</p>
                  )}
                </div>
                <div className="ranked-idle-actions">
                  <Button
                    type="button"
                    variant="primary"
                    size="lg"
                    loading={phase === 'joining'}
                    disabled={!canJoin}
                    onClick={handleJoinQueue}
                  >
                    Tìm trận
                  </Button>
                  {alreadyActive && (
                    <Button type="button" variant="secondary" size="lg" onClick={handleCancelQueue}>
                      Hủy vé đang chờ
                    </Button>
                  )}
                </div>
              </div>
            )}

            {(phase === 'searching' || phase === 'cancelling') && error && (
              <p className="create-room-error" role="alert">
                {error}
              </p>
            )}
          </section>
        </div>
      )}
    </section>
  );
}
