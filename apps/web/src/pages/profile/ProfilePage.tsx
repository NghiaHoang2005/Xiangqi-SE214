import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ELO_HISTORY_PAGE_SIZE_DEFAULT,
  ErrorCode,
  type EloHistoryItem,
  type EloHistoryPageResponse,
  type EloOutcome,
  type EndReason,
} from '@xiangqi/shared';
import { Button } from '../../components/ui';
import { errorCodeOf, errorView, type ErrorView } from '../../lib/errorMessages';
import { paths } from '../../routes';
import { loadAccountService } from '../../services/account';
import { loadEloHistoryService } from '../../services/eloHistory';
import { useAccountStore } from '../../stores/account';
import { IconArrow, IconTrend, IconTrophy, IconUser } from './icons';
import './ProfilePage.css';

const OUTCOME_LABEL: Record<EloOutcome, string> = {
  WIN: 'Thắng',
  DRAW: 'Hòa',
  LOSS: 'Thua',
};

const OUTCOME_SYMBOL: Record<EloOutcome, string> = {
  WIN: '✓',
  DRAW: '=',
  LOSS: '✕',
};

const REASON_LABEL: Record<EndReason, string> = {
  CHECKMATE: 'Chiếu bí',
  RESIGN: 'Nhận thua',
  TIMEOUT: 'Hết giờ',
  DRAW_AGREEMENT: 'Hòa thuận',
  STALEMATE: 'Hòa cờ',
  DISCONNECT_FORFEIT: 'Mất kết nối',
};

const nf = new Intl.NumberFormat('en-US');

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} • ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDelta(delta: number): string {
  if (delta > 0) return `▲ +${delta}`;
  if (delta < 0) return `▼ ${delta}`;
  return '• 0';
}

function deltaClass(delta: number): string {
  if (delta > 0) return 'is-pos';
  if (delta < 0) return 'is-neg';
  return 'is-zero';
}

function pageButtons(current: number, totalPages: number): (number | '...')[] {
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1);
  const pages: (number | '...')[] = [1];
  if (current > 3) pages.push('...');
  for (let p = Math.max(2, current - 1); p <= Math.min(totalPages - 1, current + 1); p += 1) {
    pages.push(p);
  }
  if (current < totalPages - 2) pages.push('...');
  pages.push(totalPages);
  return pages;
}

function EloSparkline({ items, page }: { items: EloHistoryItem[]; page: number }) {
  const chart = useMemo(() => {
    if (items.length === 0) return null;
    const chrono = [...items].reverse();
    const values = [chrono[0]!.eloBefore, ...chrono.map((m) => m.eloAfter)];
    const min = Math.min(...values);
    const max = Math.max(...values);
    const flat = max === min;
    const span = max - min;
    const coords = values.map((val, idx) => {
      const x = (idx / (values.length - 1)) * 984 + 8;
      const y = flat ? 48 : 82 - ((val - min) / span) * 68;
      return { x, y };
    });
    const points = coords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const area = `8,92 ${points} 992,92`;
    return { points, area, min, max };
  }, [items]);

  if (!chart) return null;

  return (
    <div className="profile-sparkline-box">
      <svg
        className="profile-sparkline"
        viewBox="0 0 1000 96"
        preserveAspectRatio="none"
        role="img"
        aria-label={
          page > 1
            ? `Biểu đồ biến động Elo qua ${items.length} trận ở trang ${page}`
            : `Biểu đồ biến động Elo qua ${items.length} trận gần đây`
        }
      >
        <defs>
          <linearGradient id="eloAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#760009" stopOpacity="0.14" />
            <stop offset="100%" stopColor="#760009" stopOpacity="0" />
          </linearGradient>
        </defs>
        <line
          x1="8"
          y1="14"
          x2="992"
          y2="14"
          stroke="#e5ddd0"
          strokeWidth="1"
          strokeDasharray="4 4"
          vectorEffect="non-scaling-stroke"
        />
        <line
          x1="8"
          y1="48"
          x2="992"
          y2="48"
          stroke="#efe8dc"
          strokeWidth="1"
          strokeDasharray="4 4"
          vectorEffect="non-scaling-stroke"
        />
        <line
          x1="8"
          y1="82"
          x2="992"
          y2="82"
          stroke="#e5ddd0"
          strokeWidth="1"
          strokeDasharray="4 4"
          vectorEffect="non-scaling-stroke"
        />
        <polygon fill="url(#eloAreaGrad)" points={chart.area} />
        <polyline
          fill="none"
          stroke="#760009"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
          points={chart.points}
        />
      </svg>
      <div className="profile-chart-axis">
        <span>Thấp nhất đoạn: {nf.format(chart.min)} Elo</span>
        <span>Đỉnh đoạn: {nf.format(chart.max)} Elo</span>
      </div>
    </div>
  );
}

/**
 * Personal ranked profile and Elo history (US-45 / SCRUM-220, UC-20 step 5 & A2, FR-39).
 */
export function ProfilePage() {
  const navigate = useNavigate();
  const account = useAccountStore((s) => s.account);
  const accountKey = account?.accountId ?? null;

  const [page, setPage] = useState(1);
  const [data, setData] = useState<EloHistoryPageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ErrorView | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);

  const cacheRef = useRef(new Map<string, EloHistoryPageResponse>());
  const latestRequestRef = useRef(0);
  const prevAccountKeyRef = useRef(accountKey);

  useEffect(() => {
    if (prevAccountKeyRef.current !== accountKey) {
      prevAccountKeyRef.current = accountKey;
      cacheRef.current.clear();
      setData(null);
      if (page !== 1) {
        setPage(1);
        return;
      }
    }

    const reqId = ++latestRequestRef.current;
    let active = true;
    setError(null);

    if (accountKey === null) {
      setLoading(true);
      loadAccountService()
        .then((svc) => svc.me())
        .then((me) => {
          if (!active || reqId !== latestRequestRef.current) return;
          if (!me) {
            navigate(paths.login, { replace: true, state: { from: paths.profile } });
            return;
          }
          useAccountStore.getState().setAccount(me);
        })
        .catch((err) => {
          if (!active || reqId !== latestRequestRef.current) return;
          if (errorCodeOf(err) === ErrorCode.ACCESS_DENIED) {
            navigate(paths.login, { replace: true, state: { from: paths.profile } });
            return;
          }
          setError(
            errorView(err, {
              message: 'Không kiểm tra được phiên đăng nhập. Vui lòng thử lại.',
              action: 'retry',
            }),
          );
          setLoading(false);
        });
      return () => {
        active = false;
      };
    }

    const cacheKey = `${accountKey}|${page}`;
    const cached = cacheRef.current.get(cacheKey);
    if (cached) {
      setData(cached);
      setLoading(false);
      return () => {
        active = false;
      };
    }

    setLoading(true);
    loadEloHistoryService()
      .then((svc) => svc.list({ page, pageSize: ELO_HISTORY_PAGE_SIZE_DEFAULT }))
      .then((res) => {
        if (!active || reqId !== latestRequestRef.current) return;
        const maxPages = Math.max(1, Math.ceil(res.total / res.pageSize));
        if (page > maxPages) {
          setPage(maxPages);
          return;
        }
        cacheRef.current.set(cacheKey, res);
        setData(res);
      })
      .catch((err) => {
        if (!active || reqId !== latestRequestRef.current) return;
        if (errorCodeOf(err) === ErrorCode.ACCESS_DENIED) {
          useAccountStore.getState().setAccount(null);
          navigate(paths.login, { replace: true, state: { from: paths.profile } });
          return;
        }
        setError(
          errorView(err, {
            message: 'Không tải được lịch sử Elo. Vui lòng thử lại.',
            action: 'retry',
          }),
        );
      })
      .finally(() => {
        if (active && reqId === latestRequestRef.current) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [accountKey, page, reloadSeq, navigate]);

  const retry = () => {
    if (accountKey !== null) cacheRef.current.delete(`${accountKey}|${page}`);
    setReloadSeq((n) => n + 1);
  };

  const goToPage = (targetPage: number) => {
    if (targetPage === page && error) {
      retry();
      return;
    }
    setPage(targetPage);
  };

  const summary = data?.summary ?? null;
  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const displayedPage = data?.page ?? page;
  const pageSize = data?.pageSize ?? ELO_HISTORY_PAGE_SIZE_DEFAULT;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const firstItem = total === 0 ? 0 : (displayedPage - 1) * pageSize + 1;
  const lastItem = Math.min(total, displayedPage * pageSize);

  return (
    <div className="profile-page">
      <header className="profile-head">
        <div className="profile-head-copy">
          <span className="profile-eyebrow">
            <IconTrend size={14} /> Theo dõi biến động Elo xếp hạng
          </span>
          <h1 className="profile-title">Hồ sơ kỳ thủ &amp; Lịch sử Elo</h1>
          <p className="profile-lead">
            Tổng hợp điểm Elo hiện tại, đỉnh xếp hạng và biến động sau từng trận đấu xếp hạng.
          </p>
        </div>

        <nav className="profile-tabs" aria-label="Chuyển giữa bảng xếp hạng và hồ sơ Elo">
          <Link to={paths.leaderboard} className="profile-tab">
            <IconTrophy size={16} /> Bảng xếp hạng toàn quốc
          </Link>
          <span className="profile-tab is-active" aria-current="page">
            <IconUser size={16} /> Hồ sơ cá nhân &amp; Lịch sử Elo
          </span>
        </nav>
      </header>

      {error && data && (
        <div className="profile-inline-error" role="alert">
          <span>{error.message}</span>
          <Button variant="secondary" size="sm" onClick={retry}>
            Thử lại
          </Button>
        </div>
      )}

      {loading && !data ? (
        <section className="profile-card" aria-busy="true">
          <div
            className="profile-skeleton"
            role="status"
            aria-label="Đang tải hồ sơ và lịch sử Elo"
          >
            <span />
            <span />
            <span />
            <span />
          </div>
        </section>
      ) : error && !data ? (
        <div className="profile-state" role="alert">
          <p className="profile-state-title">Không tải được lịch sử Elo</p>
          <p className="profile-state-text">{error.message}</p>
          <Button onClick={retry}>Thử lại</Button>
        </div>
      ) : (
        summary && (
          <>
            <section className="profile-stats" aria-label="Tổng quan Elo cá nhân">
              <article className="profile-stat">
                <span className="profile-stat-label">Elo hiện tại</span>
                <strong className="profile-stat-value is-accent">{nf.format(summary.elo)}</strong>
                <span className="profile-stat-foot">Kỳ thủ: {summary.nickname}</span>
              </article>

              <article className="profile-stat">
                <span className="profile-stat-label">Đỉnh Elo / Thấp nhất</span>
                <strong className="profile-stat-value">{nf.format(summary.peakElo)}</strong>
                <span className="profile-stat-foot">Thấp nhất: {nf.format(summary.lowestElo)}</span>
              </article>

              <article className="profile-stat">
                <span className="profile-stat-label">Trận xếp hạng</span>
                <strong className="profile-stat-value">{nf.format(summary.totalRanked)}</strong>
                <span className="profile-stat-foot">
                  {summary.wins} thắng • {summary.draws} hòa • {summary.losses} thua
                </span>
              </article>

              <article className="profile-stat">
                <span className="profile-stat-label">Biến động ròng</span>
                <strong
                  className={`profile-stat-value ${summary.netDelta >= 0 ? 'is-ok' : 'is-loss'}`}
                >
                  {summary.netDelta >= 0 ? `+${summary.netDelta}` : summary.netDelta}
                </strong>
                <span className="profile-stat-foot">
                  Tỉ lệ thắng: {(summary.winRate * 100).toFixed(1)}%
                </span>
              </article>
            </section>

            {items.length > 0 && (
              <section
                className="profile-chart-card"
                aria-label={
                  displayedPage > 1 ? `Xu hướng Elo trang ${displayedPage}` : 'Xu hướng Elo gần đây'
                }
              >
                <div className="profile-chart-head">
                  <h2>
                    {displayedPage > 1
                      ? `Biến động Elo các trận trang ${displayedPage}`
                      : 'Biến động Elo các trận gần đây'}
                  </h2>
                  <span className="profile-chart-range">
                    Hiển thị {items.length} trận ở trang {displayedPage}
                  </span>
                </div>
                <EloSparkline items={items} page={displayedPage} />
              </section>
            )}

            <section
              className="profile-card"
              aria-label="Lịch sử biến động Elo"
              aria-busy={loading}
            >
              <div className="profile-card-head">
                <h2>Chi tiết biến động Elo từng trận</h2>
                <span className="profile-card-sub">
                  Chỉ tính các trận Đấu xếp hạng (PVP-RANKED)
                </span>
              </div>

              {items.length === 0 ? (
                <div className="profile-state" role="status">
                  <p className="profile-state-title">Chưa có trận đấu xếp hạng nào</p>
                  <p className="profile-state-text">
                    Tham gia hàng đợi Đấu xếp hạng để ghi nhận biến động Elo đầu tiên của bạn.
                  </p>
                  <Link to={paths.ranked} className="btn btn-primary btn-md">
                    Vào đấu xếp hạng
                  </Link>
                </div>
              ) : (
                <>
                  <div className="profile-table-wrap">
                    <table className="profile-table">
                      <thead>
                        <tr>
                          <th scope="col">Thời gian &amp; Mã ván</th>
                          <th scope="col">Đối thủ</th>
                          <th scope="col">Kết quả</th>
                          <th scope="col">Elo trước</th>
                          <th scope="col">Elo sau</th>
                          <th scope="col">Delta</th>
                          <th scope="col">Kỳ phổ</th>
                        </tr>
                      </thead>
                      <tbody>
                        {items.map((item) => (
                          <tr key={item.matchId}>
                            <td>
                              {formatDate(item.endedAt)}
                              <span className="profile-match-code">#{item.code}</span>
                            </td>
                            <td>
                              <span className="profile-opp-name">{item.opponentName}</span>
                              <span className="profile-opp-elo">
                                {nf.format(item.opponentElo)} Elo • Bạn đi{' '}
                                {item.mySide === 'RED' ? 'Đỏ' : 'Đen'}
                              </span>
                            </td>
                            <td>
                              <span className={`profile-outcome is-${item.outcome.toLowerCase()}`}>
                                <span aria-hidden="true">{OUTCOME_SYMBOL[item.outcome]}</span>
                                {OUTCOME_LABEL[item.outcome]} ({REASON_LABEL[item.endReason]})
                              </span>
                            </td>
                            <td>{nf.format(item.eloBefore)}</td>
                            <td>
                              <strong>{nf.format(item.eloAfter)}</strong>
                            </td>
                            <td>
                              <span className={`profile-delta ${deltaClass(item.eloDelta)}`}>
                                {formatDelta(item.eloDelta)}
                              </span>
                            </td>
                            <td>
                              <Link
                                to={paths.replay(item.matchId)}
                                className="profile-replay-link"
                                aria-label={`Xem lại ván ${item.code} gặp ${item.opponentName}`}
                              >
                                Xem lại <IconArrow size={14} />
                              </Link>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <ul className="profile-cards" aria-label="Danh sách biến động Elo">
                    {items.map((item) => (
                      <li key={`m-${item.matchId}`} className="profile-mobile-card">
                        <div className="profile-mobile-top">
                          <span className="profile-mobile-date">
                            #{item.code} • {formatDate(item.endedAt)}
                          </span>
                          <span className={`profile-outcome is-${item.outcome.toLowerCase()}`}>
                            <span aria-hidden="true">{OUTCOME_SYMBOL[item.outcome]}</span>
                            {OUTCOME_LABEL[item.outcome]}
                          </span>
                        </div>
                        <div className="profile-mobile-mid">
                          <div>
                            <div className="profile-opp-name">{item.opponentName}</div>
                            <span className="profile-opp-elo">
                              {nf.format(item.opponentElo)} Elo • Đi{' '}
                              {item.mySide === 'RED' ? 'Đỏ' : 'Đen'}
                            </span>
                          </div>
                          <Link
                            to={paths.replay(item.matchId)}
                            className="profile-replay-link"
                            aria-label={`Xem lại ván ${item.code} gặp ${item.opponentName}`}
                          >
                            Xem lại <IconArrow size={14} />
                          </Link>
                        </div>
                        <div className="profile-mobile-elo">
                          <span>
                            Elo: {nf.format(item.eloBefore)} →{' '}
                            <strong>{nf.format(item.eloAfter)}</strong>
                          </span>
                          <span className={`profile-delta ${deltaClass(item.eloDelta)}`}>
                            {formatDelta(item.eloDelta)}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>

                  <div className="profile-foot">
                    <span>
                      Hiển thị <strong>{firstItem}</strong>–<strong>{lastItem}</strong> trên tổng số{' '}
                      <strong>{nf.format(total)}</strong> trận ranked
                    </span>
                    <nav className="profile-pager" aria-label="Phân trang lịch sử Elo">
                      <button
                        type="button"
                        disabled={displayedPage <= 1 || loading}
                        onClick={() => goToPage(Math.max(1, displayedPage - 1))}
                      >
                        Trước
                      </button>
                      {pageButtons(displayedPage, totalPages).map((num, idx) =>
                        num === '...' ? (
                          <span key={`gap-${idx}`} className="profile-pager-gap" aria-hidden="true">
                            …
                          </span>
                        ) : (
                          <button
                            key={num}
                            type="button"
                            className={num === displayedPage ? 'is-active' : ''}
                            aria-current={num === displayedPage ? 'page' : undefined}
                            disabled={loading}
                            onClick={() => goToPage(num)}
                          >
                            {num}
                          </button>
                        ),
                      )}
                      <button
                        type="button"
                        disabled={displayedPage >= totalPages || loading}
                        onClick={() => goToPage(Math.min(totalPages, displayedPage + 1))}
                      >
                        Sau
                      </button>
                    </nav>
                  </div>
                </>
              )}
            </section>
          </>
        )
      )}
    </div>
  );
}
