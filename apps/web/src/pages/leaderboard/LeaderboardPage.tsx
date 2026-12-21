import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  LEADERBOARD_PAGE_SIZE_DEFAULT,
  LEADERBOARD_TIER_FILTERS,
  type LeaderboardEntry,
  type LeaderboardFormOutcome,
  type LeaderboardPageResponse,
  type LeaderboardTier,
  type LeaderboardTierFilter,
} from '@xiangqi/shared';
import { Button } from '../../components/ui';
import { errorView, type ErrorView } from '../../lib/errorMessages';
import { features } from '../../features';
import { paths } from '../../routes';
import { loadLeaderboardService } from '../../services/leaderboard';
import { useAccountStore } from '../../stores/account';
import {
  IconChevron,
  IconClose,
  IconCrown,
  IconMedal,
  IconSearch,
  IconTrophy,
  IconUser,
} from './icons';
import './LeaderboardPage.css';

const SEARCH_DEBOUNCE_MS = 350;

const TIER_LABEL: Record<LeaderboardTier, string> = {
  GRANDMASTER: 'Đặc Cấp Đại Sư',
  MASTER: 'Đại Sư',
  EXPERT: 'Danh Thủ',
  INTERMEDIATE: 'Kỳ Thủ',
  NOVICE: 'Tân Thủ',
};

const TIER_FILTER_LABEL: Record<LeaderboardTierFilter, string> = {
  ALL: 'Tất cả đẳng cấp',
  ...TIER_LABEL,
};

const OUTCOME_VN: Record<LeaderboardFormOutcome, string> = {
  WIN: 'Thắng',
  DRAW: 'Hòa',
  LOSS: 'Thua',
};

const OUTCOME_SYMBOL: Record<LeaderboardFormOutcome, string> = {
  WIN: '✓',
  DRAW: '=',
  LOSS: '✕',
};

const nf = new Intl.NumberFormat('en-US');
const percent = (rate: number) => `${(rate * 100).toFixed(1)}%`;

function initials(name: string): string {
  const caps = name.replace(/[^A-ZĐ]/g, '');
  return (caps.length >= 2 ? caps.slice(0, 2) : name.slice(0, 2)).toUpperCase();
}

function formSummary(form: LeaderboardFormOutcome[]): string {
  if (form.length === 0) return 'Chưa có trận gần đây';
  const wins = form.filter((x) => x === 'WIN').length;
  const draws = form.filter((x) => x === 'DRAW').length;
  const losses = form.filter((x) => x === 'LOSS').length;
  return `Phong độ ${form.length} ván gần nhất: ${wins} thắng, ${draws} hòa, ${losses} thua`;
}

function formatUpdatedAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())} • ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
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

function PodiumCard({ entry }: { entry: LeaderboardEntry }) {
  const medalText =
    entry.rank === 1
      ? 'Hạng 1 • Quán Quân'
      : entry.rank === 2
        ? 'Hạng 2 • Á Quân'
        : 'Hạng 3 • Quý Quân';

  return (
    <article
      className={`lb-podium-card is-rank-${entry.rank}`}
      aria-label={`Hạng ${entry.rank}: ${entry.nickname}`}
    >
      {entry.rank === 1 && (
        <span className="lb-podium-ribbon">
          <IconCrown size={14} /> Hạng 1 • Đương Kim Quán Quân
        </span>
      )}
      {entry.rank !== 1 && (
        <span className="lb-podium-rank-tag">
          <IconMedal size={13} /> {medalText}
        </span>
      )}
      <div className="lb-seal" aria-hidden="true">
        {entry.rank === 1 ? '帥' : '將'}
        <span className="lb-seal-badge">{entry.rank}</span>
      </div>
      <h2 className="lb-podium-name">{entry.nickname}</h2>
      <span className="lb-podium-tier">{TIER_LABEL[entry.tier]}</span>
      <div className="lb-podium-metrics">
        <div className="lb-podium-metric">
          <span>Hệ số Elo</span>
          <strong className="is-elo">{nf.format(entry.elo)}</strong>
        </div>
        <div className="lb-podium-metric">
          <span>Số trận</span>
          <strong>{nf.format(entry.matchesPlayed)}</strong>
        </div>
        <div className="lb-podium-metric">
          <span>Tỉ lệ thắng</span>
          <strong className="is-rate">{percent(entry.winRate)}</strong>
        </div>
      </div>
    </article>
  );
}

/**
 * Public Elo leaderboard (US-44 / SCRUM-218, UC-20, FR-38, BR-33, AC-28).
 */
export function LeaderboardPage() {
  const accountKey = useAccountStore((s) => s.account?.accountId ?? null);
  const [tier, setTier] = useState<LeaderboardTierFilter>('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [page, setPage] = useState(1);

  const [data, setData] = useState<LeaderboardPageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ErrorView | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);

  const cacheRef = useRef(new Map<string, LeaderboardPageResponse>());
  const latestRequestRef = useRef(0);
  const debouncedQueryRef = useRef(debouncedQuery);
  const prevAccountKeyRef = useRef(accountKey);

  useEffect(() => {
    const timer = setTimeout(() => {
      const next = searchInput.trim();
      if (debouncedQueryRef.current !== next) {
        debouncedQueryRef.current = next;
        setDebouncedQuery(next);
        setPage(1);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const selectTier = useCallback((next: LeaderboardTierFilter) => {
    setTier(next);
    setPage(1);
  }, []);

  const clearFilters = useCallback(() => {
    debouncedQueryRef.current = '';
    setTier('ALL');
    setSearchInput('');
    setDebouncedQuery('');
    setPage(1);
  }, []);

  useEffect(() => {
    if (prevAccountKeyRef.current !== accountKey) {
      prevAccountKeyRef.current = accountKey;
      cacheRef.current.clear();
    }
    const cacheKey = `${accountKey ?? 'guest'}|${tier}|${debouncedQuery}|${page}`;
    const cached = cacheRef.current.get(cacheKey);
    if (cached) {
      latestRequestRef.current += 1;
      setData(cached);
      setLoading(false);
      setError(null);
      return;
    }

    const reqId = ++latestRequestRef.current;
    let active = true;
    setLoading(true);
    setError(null);

    loadLeaderboardService()
      .then((svc) =>
        svc.list({
          page,
          pageSize: LEADERBOARD_PAGE_SIZE_DEFAULT,
          tier,
          q: debouncedQuery || undefined,
        }),
      )
      .then((res) => {
        if (!active || reqId !== latestRequestRef.current) return;
        const maxPages = Math.max(1, Math.ceil(res.total / res.pageSize));
        if (res.total > 0 && page > maxPages) {
          setPage(maxPages);
          return;
        }
        cacheRef.current.set(cacheKey, res);
        setData(res);
      })
      .catch((err) => {
        if (!active || reqId !== latestRequestRef.current) return;
        setError(
          errorView(err, {
            message: 'Không tải được bảng xếp hạng. Vui lòng thử lại.',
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
  }, [accountKey, tier, debouncedQuery, page, reloadSeq]);

  const retry = () => {
    cacheRef.current.clear();
    setReloadSeq((n) => n + 1);
  };

  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const displayedPage = data?.page ?? page;
  const pageSize = data?.pageSize ?? LEADERBOARD_PAGE_SIZE_DEFAULT;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const hasFilters = tier !== 'ALL' || debouncedQuery.length > 0;

  // Arrange top 3 visually as: Rank 2 (left), Rank 1 (center), Rank 3 (right).
  const podiumEntries = data?.podium ?? [];
  const podiumVisual =
    podiumEntries.length === 3
      ? [podiumEntries[1]!, podiumEntries[0]!, podiumEntries[2]!]
      : podiumEntries;

  const firstItem = total === 0 ? 0 : (displayedPage - 1) * pageSize + 1;
  const lastItem = Math.min(total, displayedPage * pageSize);

  return (
    <div className="lb-page">
      <header className="lb-head">
        <div className="lb-head-copy">
          <span className="lb-eyebrow">
            <IconTrophy size={14} /> Bảng vàng Elo công khai
          </span>
          <h1 className="lb-title">Bảng xếp hạng kỳ thủ</h1>
          <p className="lb-lead">
            Xếp hạng theo hệ số Elo, số trận thắng và thời điểm đạt hạng. Chỉ hiển thị dữ liệu công
            khai.
          </p>
          {data?.updatedAt && (
            <span className="lb-updated">Cập nhật: {formatUpdatedAt(data.updatedAt)}</span>
          )}
        </div>

        {features.eloHistory && (
          <nav className="lb-view-tabs" aria-label="Chuyển giữa bảng xếp hạng và hồ sơ Elo">
            <span className="lb-view-tab is-active" aria-current="page">
              <IconTrophy size={16} /> Bảng xếp hạng toàn quốc
            </span>
            <Link to={paths.profile} className="lb-view-tab">
              <IconUser size={16} /> Hồ sơ cá nhân &amp; Lịch sử Elo
            </Link>
          </nav>
        )}
      </header>

      {error && data && (
        <div className="lb-inline-error" role="alert">
          <span>{error.message}</span>
          <Button variant="secondary" size="sm" onClick={retry}>
            Thử lại
          </Button>
        </div>
      )}

      {!hasFilters && displayedPage === 1 && podiumVisual.length > 0 && (
        <section className="lb-podium" aria-label="Top 3 kỳ thủ dẫn đầu">
          {podiumVisual.map((entry) => (
            <PodiumCard key={`${entry.rank}-${entry.nickname}`} entry={entry} />
          ))}
        </section>
      )}

      {data?.me ? (
        <section className="lb-me-banner" aria-label="Vị trí của bạn">
          <div className="lb-me-identity">
            <span className="lb-me-pill">VỊ TRÍ CỦA BẠN</span>
            <span className="lb-me-avatar" aria-hidden="true">
              {initials(data.me.nickname)}
            </span>
            <div>
              <div className="lb-me-name">{data.me.nickname}</div>
              <div className="lb-me-sub">{TIER_LABEL[data.me.tier]}</div>
            </div>
          </div>
          <div className="lb-me-stats">
            <div className="lb-me-stat">
              <span>Xếp hạng</span>
              <strong className="is-rank">#{data.me.rank}</strong>
            </div>
            <div className="lb-me-stat">
              <span>Elo</span>
              <strong>{nf.format(data.me.elo)}</strong>
            </div>
            <div className="lb-me-stat">
              <span>Số ván / Thắng</span>
              <strong>
                {nf.format(data.me.matchesPlayed)} ván ({percent(data.me.winRate)})
              </strong>
            </div>
            {features.eloHistory && (
              <Link to={paths.profile} className="lb-me-link">
                Xem chi tiết
              </Link>
            )}
          </div>
        </section>
      ) : (
        data && (
          <div className="lb-guest-note">
            <span>
              Đăng nhập tài khoản để tham gia đấu xếp hạng, ghi nhận thứ hạng và xem lịch sử Elo cá
              nhân.
            </span>
            <Link to={paths.login} className="lb-guest-link">
              Đăng nhập ngay →
            </Link>
          </div>
        )
      )}

      <section className="lb-card" aria-label="Danh sách bảng xếp hạng" aria-busy={loading}>
        <div className="lb-controls">
          <div className="lb-controls-left">
            <div className="lb-search">
              <span className="lb-search-icon" aria-hidden="true">
                <IconSearch size={16} />
              </span>
              <input
                type="search"
                aria-label="Tìm kỳ thủ theo nickname"
                placeholder="Tìm kỳ thủ theo nickname…"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
              />
              {searchInput && (
                <button
                  type="button"
                  className="lb-search-clear"
                  aria-label="Xóa từ khóa tìm kiếm"
                  onClick={() => setSearchInput('')}
                >
                  <IconClose size={14} />
                </button>
              )}
            </div>

            <label className="lb-select-wrap">
              <select
                aria-label="Lọc theo đẳng cấp"
                value={tier}
                onChange={(e) => selectTier(e.target.value as LeaderboardTierFilter)}
              >
                {LEADERBOARD_TIER_FILTERS.map((t) => (
                  <option key={t} value={t}>
                    {TIER_FILTER_LABEL[t]}
                  </option>
                ))}
              </select>
              <span className="lb-select-chevron" aria-hidden="true">
                <IconChevron size={16} />
              </span>
            </label>

            <div className="lb-chips" role="group" aria-label="Lọc nhanh đẳng cấp">
              {LEADERBOARD_TIER_FILTERS.map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`lb-chip ${tier === t ? 'is-active' : ''}`}
                  aria-pressed={tier === t}
                  onClick={() => selectTier(t)}
                >
                  {TIER_FILTER_LABEL[t]}
                </button>
              ))}
            </div>
          </div>

          <span className="lb-live-note">
            <span className="lb-live-dot" aria-hidden="true" /> Dữ liệu công khai (không
            email/token)
          </span>
        </div>

        {loading && !data ? (
          <div className="lb-skeleton" role="status" aria-label="Đang tải bảng xếp hạng">
            <span />
            <span />
            <span />
            <span />
            <span />
          </div>
        ) : error && !data ? (
          <div className="lb-state" role="alert">
            <p className="lb-state-title">Không tải được bảng xếp hạng</p>
            <p className="lb-state-text">{error.message}</p>
            <Button onClick={retry}>Thử lại</Button>
          </div>
        ) : items.length === 0 ? (
          <div className="lb-state" role="status">
            <p className="lb-state-title">
              {hasFilters
                ? 'Không tìm thấy kỳ thủ phù hợp'
                : 'Chưa có kỳ thủ nào trên bảng xếp hạng'}
            </p>
            <p className="lb-state-text">
              {hasFilters
                ? 'Hãy thử đổi từ khóa nickname hoặc chọn lại tất cả đẳng cấp.'
                : 'Hoàn tất các ván đấu xếp hạng để góp mặt trên bảng vàng Elo.'}
            </p>
            {hasFilters ? (
              <Button variant="secondary" onClick={clearFilters}>
                Xóa bộ lọc
              </Button>
            ) : (
              <Link to={paths.ranked} className="btn btn-primary btn-md">
                Vào đấu xếp hạng
              </Link>
            )}
          </div>
        ) : (
          <>
            <div className="lb-table-wrap">
              <table className="lb-table">
                <thead>
                  <tr>
                    <th scope="col">Hạng</th>
                    <th scope="col">Kỳ thủ</th>
                    <th scope="col">Hệ số Elo</th>
                    <th scope="col">Đẳng cấp</th>
                    <th scope="col">Số ván</th>
                    <th scope="col">Tỉ lệ thắng</th>
                    <th scope="col">Phong độ (5 ván)</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((entry) => {
                    const isMe =
                      data?.me !== null &&
                      data?.me !== undefined &&
                      data.me.rank === entry.rank &&
                      data.me.nickname === entry.nickname;
                    return (
                      <tr key={`${entry.rank}-${entry.nickname}`} className={isMe ? 'is-me' : ''}>
                        <td className={`lb-rank-cell ${entry.rank <= 3 ? 'is-top' : ''}`}>
                          #{entry.rank}
                        </td>
                        <td>
                          <div className="lb-player-cell">
                            <span className="lb-mini-avatar" aria-hidden="true">
                              {initials(entry.nickname)}
                            </span>
                            <div>
                              <span className="lb-player-name">{entry.nickname}</span>
                              {isMe && features.eloHistory && (
                                <>
                                  {' '}
                                  <Link to={paths.profile} className="lb-row-action">
                                    (Hồ sơ của bạn)
                                  </Link>
                                </>
                              )}
                            </div>
                          </div>
                        </td>
                        <td>
                          <strong>{nf.format(entry.elo)}</strong>
                        </td>
                        <td>
                          <span className={`lb-tier-badge is-${entry.tier.toLowerCase()}`}>
                            {TIER_LABEL[entry.tier]}
                          </span>
                        </td>
                        <td>
                          {nf.format(entry.matchesPlayed)} ván ({nf.format(entry.wins)} thắng)
                        </td>
                        <td>{percent(entry.winRate)}</td>
                        <td>
                          <span
                            className="lb-form"
                            role="img"
                            aria-label={formSummary(entry.recentForm)}
                            title={formSummary(entry.recentForm)}
                          >
                            {entry.recentForm.map((res, idx) => (
                              <span
                                key={`${entry.nickname}-f-${idx}`}
                                className={`lb-form-dot is-${res.toLowerCase()}`}
                                title={OUTCOME_VN[res]}
                                aria-hidden="true"
                              >
                                {OUTCOME_SYMBOL[res]}
                              </span>
                            ))}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <ul className="lb-cards" aria-label="Danh sách kỳ thủ">
              {items.map((entry) => {
                const isMe =
                  data?.me !== null &&
                  data?.me !== undefined &&
                  data.me.rank === entry.rank &&
                  data.me.nickname === entry.nickname;
                return (
                  <li
                    key={`m-${entry.rank}-${entry.nickname}`}
                    className={`lb-mobile-card ${isMe ? 'is-me' : ''}`}
                  >
                    <div className="lb-mobile-card-left">
                      <span className={`lb-mobile-rank ${entry.rank <= 3 ? 'is-top' : ''}`}>
                        #{entry.rank}
                      </span>
                      <span className="lb-mini-avatar" aria-hidden="true">
                        {initials(entry.nickname)}
                      </span>
                      <div className="lb-mobile-info">
                        <div className="lb-mobile-name-row">
                          <span className="lb-mobile-name">{entry.nickname}</span>
                          <span className={`lb-tier-badge is-${entry.tier.toLowerCase()}`}>
                            {TIER_LABEL[entry.tier]}
                          </span>
                        </div>
                        <span className="lb-mobile-meta">
                          {entry.matchesPlayed} ván • {percent(entry.winRate)} thắng
                        </span>
                      </div>
                    </div>
                    <div className="lb-mobile-right">
                      <span className="lb-mobile-elo">{nf.format(entry.elo)}</span>
                      <span
                        className="lb-form"
                        role="img"
                        aria-label={formSummary(entry.recentForm)}
                        title={formSummary(entry.recentForm)}
                      >
                        {entry.recentForm.map((res, idx) => (
                          <span
                            key={`m-${entry.nickname}-f-${idx}`}
                            className={`lb-form-dot is-${res.toLowerCase()}`}
                            title={OUTCOME_VN[res]}
                            aria-hidden="true"
                          >
                            {OUTCOME_SYMBOL[res]}
                          </span>
                        ))}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>

            <div className="lb-foot">
              <span>
                Hiển thị <strong>{firstItem}</strong>–<strong>{lastItem}</strong> trên tổng số{' '}
                <strong>{nf.format(total)}</strong> kỳ thủ
              </span>
              <div className="lb-pager" role="navigation" aria-label="Phân trang bảng xếp hạng">
                <button
                  type="button"
                  disabled={displayedPage <= 1 || loading}
                  onClick={() => setPage(Math.max(1, displayedPage - 1))}
                >
                  Trước
                </button>
                {pageButtons(displayedPage, totalPages).map((item, idx) =>
                  item === '...' ? (
                    <span key={`gap-${idx}`} className="lb-pager-gap" aria-hidden="true">
                      …
                    </span>
                  ) : (
                    <button
                      key={item}
                      type="button"
                      className={item === displayedPage ? 'is-active' : ''}
                      aria-current={item === displayedPage ? 'page' : undefined}
                      disabled={loading}
                      onClick={() => setPage(item)}
                    >
                      {item}
                    </button>
                  ),
                )}
                <button
                  type="button"
                  disabled={displayedPage >= totalPages || loading}
                  onClick={() => setPage(Math.min(totalPages, displayedPage + 1))}
                >
                  Sau
                </button>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
