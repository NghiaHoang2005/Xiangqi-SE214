import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  HISTORY_MODE_FILTERS,
  type AiDifficulty,
  type GameMode,
  type HistoryItem,
  type HistoryModeFilter,
  type HistoryOutcome,
  type HistoryOutcomeFilter,
  type HistoryRangeDays,
  type HistorySummary,
} from '@xiangqi/shared';
import { useOptionalToast } from '../../components/ui';
import { errorView, type ErrorView } from '../../lib/errorMessages';
import { paths } from '../../routes';
import { loadHistoryService } from '../../services/history';
import { withSession } from '../../session/bootstrap';
import { useConnectionStore } from '../../stores/connection';
import { useAccountStore } from '../../stores/account';
import { useSessionStore } from '../../stores/session';
import {
  IconArrow,
  IconBack,
  IconCalendar,
  IconCheck,
  IconChevron,
  IconClock,
  IconClose,
  IconDonut,
  IconDownload,
  IconEqual,
  IconFlag,
  IconGroup,
  IconHistory,
  IconInfo,
  IconInsights,
  IconMedal,
  IconRobot,
  IconScroll,
  IconSearch,
  IconStar,
  IconSwords,
  IconTrend,
  IconTrophy,
} from './icons';
import './HistoryPage.css';

/** Rows per page; the mobile list loads the same pages one after another. */
export const HISTORY_PAGE_SIZE = 10;
/** Wait for the player to stop typing before searching, not one request per key. */
const SEARCH_DEBOUNCE_MS = 350;

const MODE_TAB: Record<HistoryModeFilter, string> = {
  ALL: 'Tất cả chế độ',
  PVP_RANKED: 'Đấu xếp hạng',
  PVP: 'Chơi với bạn',
  PVE: 'Chơi với máy',
};
const MODE_LABEL: Record<GameMode, string> = {
  PVP_RANKED: 'Đấu xếp hạng',
  PVP: 'Chơi với bạn',
  PVE: 'Chơi với máy',
};
const OUTCOME_OPTIONS: { value: HistoryOutcomeFilter; label: string }[] = [
  { value: 'ALL', label: 'Tất cả kết quả' },
  { value: 'WIN', label: 'Thắng' },
  { value: 'DRAW', label: 'Hòa' },
  { value: 'LOSS', label: 'Thua' },
];
const RANGE_OPTIONS: { value: HistoryRangeDays; label: string }[] = [
  { value: 30, label: '30 ngày gần đây' },
  { value: 7, label: '7 ngày gần đây' },
];
const AI_LEVEL: Record<AiDifficulty, { index: number; name: string }> = {
  EASY: { index: 1, name: 'Dễ (Easy)' },
  MEDIUM: { index: 2, name: 'Vừa (Medium)' },
  HARD: { index: 3, name: 'Khó (Hard)' },
};
const AI_LEVEL_SHORT: Record<AiDifficulty, string> = { EASY: 'Dễ', MEDIUM: 'Vừa', HARD: 'Khó' };
const OPPONENT_NOTE: Record<GameMode, string> = {
  PVP_RANKED: 'Đối thủ ghép ngẫu nhiên',
  PVP: 'Lời mời thách đấu',
  PVE: 'Luyện tập với máy',
};
const OUTCOME_TEXT: Record<HistoryOutcome, string> = { WIN: 'Thắng', DRAW: 'Hòa', LOSS: 'Thua' };

const pad = (n: number) => String(n).padStart(2, '0');
const nf = new Intl.NumberFormat('en-US');

function formatDate(iso: string, withYear: boolean): string {
  const d = new Date(iso);
  const day = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}${withYear ? `/${d.getFullYear()}` : ''}`;
  return `${day} • ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}

const percent = (rate: number) => `${(rate * 100).toFixed(1)}%`;
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));

function initials(name: string): string {
  const caps = name.replace(/[^A-ZĐ]/g, '');
  return (caps.length >= 2 ? caps.slice(0, 2) : name.slice(0, 2)).toUpperCase();
}

function outcomeLabel(item: HistoryItem): string {
  // FR-40: only ranked games change Elo, so only they show the delta.
  return item.eloDelta === null
    ? OUTCOME_TEXT[item.outcome]
    : `${OUTCOME_TEXT[item.outcome]} (${signed(item.eloDelta)} Elo)`;
}

function OutcomeBadge({ item }: { item: HistoryItem }) {
  const Icon = item.outcome === 'WIN' ? IconCheck : item.outcome === 'LOSS' ? IconClose : IconEqual;
  return (
    <span className={`history-outcome is-${item.outcome.toLowerCase()}`}>
      <Icon size={14} />
      {outcomeLabel(item)}
    </span>
  );
}

function OpponentAvatar({ item }: { item: HistoryItem }) {
  return item.opponent.kind === 'AI' ? (
    <span className="history-avatar is-ai" aria-hidden="true">
      <IconRobot size={18} />
    </span>
  ) : (
    <span className="history-avatar" aria-hidden="true">
      {initials(item.opponent.name)}
    </span>
  );
}

function opponentSub(item: HistoryItem): string | null {
  const { opponent } = item;
  if (opponent.kind === 'AI' && opponent.aiDifficulty) {
    return `Mức độ ${AI_LEVEL[opponent.aiDifficulty].index} / Elo ~${opponent.aiApproxRating}`;
  }
  return opponent.rating === null ? null : `${opponent.rating} Elo`;
}

function ModeLine({ item }: { item: HistoryItem }) {
  const { timeControl, opponent } = item;
  return (
    <span className="history-cell-sub">
      {item.mode === 'PVE' && opponent.aiDifficulty ? (
        <>
          <IconRobot size={12} /> Cấp {AI_LEVEL[opponent.aiDifficulty].name}
        </>
      ) : (
        <>
          <IconClock size={12} /> {timeControl.initialMinutes} phút + {timeControl.incrementSeconds}
          s
        </>
      )}
    </span>
  );
}

function SideCell({ item }: { item: HistoryItem }) {
  const red = item.mySide === 'RED';
  return (
    <span className={`history-side ${red ? 'is-red' : 'is-black'}`}>
      <span className="history-side-glyph" aria-hidden="true">
        {red ? '帥' : '將'}
      </span>
      {red ? 'Phe Đỏ (Đi trước)' : 'Phe Đen (Đi sau)'}
    </span>
  );
}

function pageButtons(page: number, last: number): (number | '…')[] {
  if (last <= 6) return Array.from({ length: last }, (_, i) => i + 1);
  const around = [page - 1, page, page + 1].filter((p) => p > 1 && p < last);
  const out: (number | '…')[] = [1];
  if (around[0]! > 2) out.push('…');
  out.push(...around);
  if (around[around.length - 1]! < last - 1) out.push('…');
  out.push(last);
  // Figma shows the first pages when on page 1: 1 2 3 … last.
  if (page === 1) return [1, 2, 3, '…', last];
  return out;
}

function downloadText(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/x-chess-pgn' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  // Revoking in the same tick can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const LIST_FALLBACK: ErrorView = {
  message: 'Không tải được lịch sử ván đấu. Vui lòng thử lại.',
  action: 'retry',
};

/** US-35 / UC-11 (FR-23): the guest's finished matches of the last 7 or 30 days. */
export function HistoryPage() {
  const navigate = useNavigate();
  const accountElo = useAccountStore((s) => s.account?.elo);
  const sessionReady = useSessionStore((s) => s.status === 'ready');
  const connected = useConnectionStore((s) => s.status === 'connected');

  const [rangeDays, setRangeDays] = useState<HistoryRangeDays>(30);
  const [mode, setMode] = useState<HistoryModeFilter>('ALL');
  const [outcome, setOutcome] = useState<HistoryOutcomeFilter>('ALL');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [mobilePages, setMobilePages] = useState(1);

  const [summary, setSummary] = useState<HistorySummary | null>(null);
  const currentElo = accountElo ?? summary?.rating?.elo;
  // Pages already fetched for the current filters, so going back is free.
  const [pages, setPages] = useState<Record<number, HistoryItem[]>>({});
  const [total, setTotal] = useState<number | null>(null);
  const [listError, setListError] = useState<ErrorView | null>(null);
  const [exporting, setExporting] = useState(false);
  const [retry, setRetry] = useState(0);

  const filterKey = `${rangeDays}|${mode}|${outcome}|${q}`;
  const keyRef = useRef(filterKey);

  useEffect(() => {
    const id = setTimeout(() => setQ(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [search]);

  // New filters: forget the fetched pages and start from page 1.
  useEffect(() => {
    if (keyRef.current === filterKey) return; // first render: nothing to reset
    keyRef.current = filterKey;
    setPages({});
    setTotal(null);
    setPage(1);
    setMobilePages(1);
  }, [filterKey]);

  // The summary only depends on the range, not on the page or the other filters.
  useEffect(() => {
    if (!sessionReady) return;
    let active = true;
    setSummary(null);
    loadHistoryService()
      .then((s) => withSession(() => s.summary(rangeDays)))
      .then((data) => {
        if (active) setSummary(data);
      })
      .catch(() => {
        // The list shows the error and the retry; the cards keep their placeholders.
      });
    return () => {
      active = false;
    };
  }, [rangeDays, sessionReady, retry]);

  const wanted = useMemo(() => {
    const need = new Set<number>([page]);
    for (let p = 1; p <= mobilePages; p++) need.add(p);
    return [...need].filter((p) => !(p in pages)).sort((a, b) => a - b);
  }, [page, mobilePages, pages]);

  useEffect(() => {
    if (!sessionReady || wanted.length === 0) return;
    const key = filterKey;
    const pageToLoad = wanted[0]!;
    let active = true;
    setListError(null);
    loadHistoryService()
      .then((s) =>
        withSession(() =>
          s.list({ page: pageToLoad, pageSize: HISTORY_PAGE_SIZE, mode, outcome, rangeDays, q }),
        ),
      )
      .then((data) => {
        if (!active || keyRef.current !== key) return;
        setPages((prev) => ({ ...prev, [pageToLoad]: data.items }));
        setTotal(data.total);
      })
      .catch((err: unknown) => {
        if (active) setListError(errorView(err, LIST_FALLBACK));
      });
    return () => {
      active = false;
    };
    // `wanted` changes when a page lands; filterKey covers the filters themselves.
  }, [wanted, filterKey, sessionReady, retry, mode, outcome, rangeDays, q]);

  const toast = useOptionalToast();
  const exportPgn = useCallback(async () => {
    setExporting(true);
    try {
      const service = await loadHistoryService();
      const file = await withSession(() => service.exportPgn({ mode, outcome, rangeDays, q }));
      downloadText(file.filename, file.pgn);
    } catch {
      // A toast, not the list error: the list itself is fine.
      toast?.show({ variant: 'error', message: 'Không xuất được dữ liệu PGN. Vui lòng thử lại.' });
    } finally {
      setExporting(false);
    }
  }, [mode, outcome, rangeDays, q, toast]);

  // Derived, not stored: a page is loading while one the screen needs is not here yet.
  const loading = sessionReady && wanted.length > 0 && !listError;
  const lastPage = total === null ? 1 : Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE));
  const rows = pages[page];
  const mobileRows = Array.from({ length: mobilePages }, (_, i) => pages[i + 1] ?? []).flat();
  const mobileHasMore = total !== null && mobileRows.length < total;
  const firstShown = total === 0 ? 0 : (page - 1) * HISTORY_PAGE_SIZE + 1;
  const lastShown = Math.min(page * HISTORY_PAGE_SIZE, total ?? 0);
  const periodWord = rangeDays === 30 ? 'tháng trước' : 'tuần trước';
  const empty = total === 0 && !listError;
  const latestWin =
    mobileRows.find((i) => i.outcome === 'WIN') ?? rows?.find((i) => i.outcome === 'WIN');

  const retryAll = () => {
    setListError(null);
    setRetry((n) => n + 1);
  };

  const recentWins = summary?.recentForm.filter((o) => o === 'WIN').length ?? 0;

  return (
    <div className="history-page">
      <header className="history-mobile-bar">
        <Link to={paths.home} className="history-mobile-back" aria-label="Quay lại trang chủ">
          <IconBack size={22} />
        </Link>
        <span className="history-mobile-title">Lịch Sử Ván Đấu</span>
        <span className={`history-mobile-conn ${connected ? 'is-on' : ''}`}>
          <span aria-hidden="true" className="history-dot" />
          {connected ? 'Đã kết nối' : 'Chưa kết nối'}
        </span>
      </header>

      <div className="history-topline">
        <Link to={paths.home} className="history-back">
          <IconBack size={18} /> Quay lại trang chủ
        </Link>
        <button
          type="button"
          className="history-export"
          onClick={() => void exportPgn()}
          disabled={exporting || !total}
        >
          <IconDownload size={18} />
          {exporting ? 'Đang xuất…' : 'Xuất dữ liệu PGN'}
        </button>
      </div>

      <h1 className="history-title">Lịch sử ván đấu</h1>
      <p className="history-lead">
        Xem lại và phân tích các ván cờ đã chơi trong vòng 30 ngày gần nhất (CFG-07).
      </p>

      <div className="history-mobile-section">
        <span className="history-mobile-section-title">
          <IconScroll size={18} /> Biên bản kỳ phổ
        </span>
        <span className="history-chip-muted">30 ngày gần nhất</span>
      </div>

      <section className="history-stats" aria-label="Thống kê">
        <article className="history-stat">
          <div className="history-stat-body">
            <span className="history-stat-label">
              <span className="is-desktop">Tổng số ván đã chơi</span>
              <span className="is-mobile">Tổng ván</span>
            </span>
            <span className="history-stat-value">
              {summary ? summary.total : '—'}
              <span className="history-stat-unit"> ván</span>
            </span>
            <span className="history-stat-icon is-red" aria-hidden="true">
              <span className="is-desktop">帥</span>
              <span className="is-mobile">
                <IconFlag size={16} />
              </span>
            </span>
            <span className="history-bar is-mobile" aria-hidden="true">
              <span style={{ width: `${Math.min(1, (summary?.total ?? 0) / 60) * 100}%` }} />
            </span>
          </div>
          <div className="history-stat-foot">
            <span>
              <IconHistory size={14} /> Trong {rangeDays} ngày qua
            </span>
            <strong>{summary && summary.total > 0 ? '100% hoàn thành' : '—'}</strong>
          </div>
        </article>

        <article className="history-stat">
          <div className="history-stat-body">
            <span className="history-stat-label">Tỉ lệ thắng</span>
            <span className="history-stat-value is-ok">
              {summary ? percent(summary.winRate) : '—'}
            </span>
            <span className="history-stat-icon is-ok" aria-hidden="true">
              <span className="is-desktop">
                <IconTrophy size={18} />
              </span>
            </span>
            {summary?.winRateDelta != null && (
              <span className="history-delta-pill is-mobile">
                {summary.winRateDelta >= 0 ? '+' : ''}
                {(summary.winRateDelta * 100).toFixed(1)}%
              </span>
            )}
            <span className="history-bar is-ok is-mobile" aria-hidden="true">
              <span style={{ width: `${(summary?.winRate ?? 0) * 100}%` }} />
            </span>
          </div>
          <div className="history-stat-foot">
            <span className="is-ok">
              {summary?.winRateDelta != null ? (
                <>
                  <IconTrend size={14} /> {summary.winRateDelta >= 0 ? '+' : ''}
                  {(summary.winRateDelta * 100).toFixed(1)}% so với {periodWord}
                </>
              ) : (
                'Chưa có dữ liệu kỳ trước'
              )}
            </span>
            <span>{summary ? `${summary.wins} ván thắng` : ''}</span>
          </div>
        </article>

        <article className="history-stat">
          <div className="history-stat-body">
            <span className="history-stat-label">
              <span className="is-desktop">Thắng - Hòa - Thua</span>
              <span className="is-mobile">Thắng • Hòa • Thua</span>
            </span>
            <span className="history-stat-value is-desktop">
              {summary ? `${summary.wins} - ${summary.draws} - ${summary.losses}` : '—'}
            </span>
            <span className="history-wdl is-mobile">
              <span className="history-dot is-ok" /> {summary?.wins ?? '—'}
              <span className="history-dot is-draw" /> {summary?.draws ?? '—'}
              <span className="history-dot is-loss" /> {summary?.losses ?? '—'}
            </span>
            <span className="history-stat-icon is-grey" aria-hidden="true">
              <span className="is-desktop">
                <IconDonut size={18} />
              </span>
            </span>
            <span className="history-stat-note is-mobile">
              Phong độ {summary?.recentForm.length ?? 0} ván: thắng {recentWins} ván
            </span>
          </div>
          <div className="history-stat-foot is-desktop-flex">
            <span className="history-legend">
              <span className="history-dot is-ok" /> {summary?.wins ?? 0} Thắng
              <span className="history-dot is-draw" /> {summary?.draws ?? 0} Hòa
              <span className="history-dot is-loss" /> {summary?.losses ?? 0} Thua
            </span>
          </div>
        </article>

        <article className="history-stat">
          <div className="history-stat-body">
            <span className="history-stat-label">
              <span className="is-desktop">Elo xếp hạng hiện tại</span>
              <span className="is-mobile">Hệ số Elo</span>
            </span>
            <span className="history-stat-value is-accent">
              {currentElo !== undefined ? nf.format(currentElo) : '—'}
            </span>
            <span className="history-stat-icon is-gold" aria-hidden="true">
              <span className="is-desktop">
                <IconMedal size={18} />
              </span>
            </span>
            {summary?.rating && (
              <span className="history-tier-pill is-mobile">
                {summary.rating.tier.replace('Hạng ', '')}
              </span>
            )}
            <span className="history-stat-note is-mobile">
              {summary?.rating ? (
                <>
                  Cao nhất: <strong>{nf.format(summary.rating.peak)}</strong>
                </>
              ) : accountElo === undefined ? (
                'Chưa có Elo'
              ) : null}
            </span>
          </div>
          <div className="history-stat-foot">
            {summary?.rating ? (
              <>
                <span className="history-tier-pill">
                  <IconStar size={12} /> {summary.rating.tier} • Cấp {summary.rating.level}
                </span>
                <span>{signed(summary.rating.weeklyDelta)} Elo tuần này</span>
              </>
            ) : accountElo !== undefined ? (
              <span>Điểm xếp hạng của bạn</span>
            ) : (
              <>
                <span>Chỉ tài khoản có Elo</span>
                <Link to={paths.login} className="history-inline-link">
                  Đăng nhập
                </Link>
              </>
            )}
          </div>
        </article>
      </section>

      <section className="history-filters" aria-label="Bộ lọc">
        <div className="history-tabs" role="group" aria-label="Chế độ">
          {HISTORY_MODE_FILTERS.map((m) => (
            <button
              key={m}
              type="button"
              className={`history-tab ${mode === m ? 'is-active' : ''}`}
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
            >
              <span className="is-desktop">{MODE_TAB[m]}</span>
              <span className="is-mobile">{m === 'ALL' ? 'Tất cả' : MODE_TAB[m]}</span>
            </button>
          ))}
        </div>
        <label className="history-select">
          <span>Kết quả:</span>
          <select
            value={outcome}
            onChange={(e) => setOutcome(e.target.value as HistoryOutcomeFilter)}
          >
            {OUTCOME_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <IconChevron size={16} />
        </label>
        <label className="history-select">
          <IconCalendar size={16} />
          <select
            aria-label="Khoảng thời gian"
            value={rangeDays}
            onChange={(e) => setRangeDays(Number(e.target.value) as HistoryRangeDays)}
          >
            {RANGE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <IconChevron size={16} />
        </label>
        <label className="history-search">
          <IconSearch size={18} />
          <input
            type="search"
            placeholder="Tìm theo tên đối thủ, mã ván..."
            aria-label="Tìm theo tên đối thủ hoặc mã ván"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
      </section>

      {listError ? (
        <section className="history-state" role="alert">
          <p>{listError.message}</p>
          <button type="button" className="history-btn" onClick={retryAll}>
            Thử lại
          </button>
        </section>
      ) : empty ? (
        <section className="history-state">
          <p className="history-state-title">Chưa có ván nào trong {rangeDays} ngày qua.</p>
          <p className="muted">
            {mode === 'ALL' && outcome === 'ALL' && !q
              ? 'Hãy bắt đầu một ván mới để lưu lại biên bản.'
              : 'Không có ván nào khớp bộ lọc. Thử đổi chế độ, kết quả hoặc từ khóa.'}
          </p>
          <div className="history-state-actions">
            <button
              type="button"
              className="history-btn is-primary"
              onClick={() => navigate(paths.createRoom)}
            >
              Chơi với bạn
            </button>
            <button type="button" className="history-btn" onClick={() => navigate(paths.aiSetup)}>
              Chơi với máy
            </button>
          </div>
        </section>
      ) : (
        <>
          <section className="history-table" aria-label="Danh sách ván đấu" aria-busy={loading}>
            <table>
              <thead>
                <tr>
                  <th scope="col">Thời gian &amp; mã ván</th>
                  <th scope="col">Chế độ</th>
                  <th scope="col">Phe đi</th>
                  <th scope="col">Đối thủ</th>
                  <th scope="col">Kết quả &amp; Elo</th>
                  <th scope="col">Số nước &amp; thời lượng</th>
                  <th scope="col" className="is-right">
                    Hành động
                  </th>
                </tr>
              </thead>
              <tbody>
                {(rows ?? []).map((item) => (
                  <tr key={item.matchId}>
                    <td>
                      <span className="history-cell-main">{formatDate(item.endedAt, true)}</span>
                      <span className="history-code">#{item.code}</span>
                    </td>
                    <td>
                      <span className="history-cell-main is-regular">{MODE_LABEL[item.mode]}</span>
                      <ModeLine item={item} />
                    </td>
                    <td>
                      <SideCell item={item} />
                    </td>
                    <td>
                      <span className="history-opponent">
                        <OpponentAvatar item={item} />
                        <span>
                          <span className="history-cell-main">{item.opponent.name}</span>
                          {opponentSub(item) && (
                            <span className="history-cell-sub">{opponentSub(item)}</span>
                          )}
                        </span>
                      </span>
                    </td>
                    <td>
                      <OutcomeBadge item={item} />
                    </td>
                    <td>
                      <span className="history-cell-main is-regular">{item.plies} nước</span>
                      <span className="history-cell-sub">
                        <IconClock size={12} /> {formatDuration(item.durationMs)}
                      </span>
                    </td>
                    <td className="is-right">
                      <Link className="history-btn is-small" to={paths.replay(item.matchId)}>
                        Xem lại <IconArrow size={14} />
                      </Link>
                    </td>
                  </tr>
                ))}
                {!rows &&
                  Array.from({ length: 4 }, (_, i) => (
                    <tr key={`s${i}`} className="history-skeleton" aria-hidden="true">
                      <td colSpan={7}>
                        <span />
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
            <footer className="history-table-foot">
              <span>
                Hiển thị{' '}
                <strong>
                  {firstShown} – {lastShown}
                </strong>{' '}
                trên tổng số <strong>{total ?? '…'}</strong> ván cờ
              </span>
              <nav className="history-pager" aria-label="Phân trang">
                <button type="button" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                  Trước
                </button>
                {pageButtons(page, lastPage).map((p, i) =>
                  p === '…' ? (
                    <span key={`e${i}`} className="history-pager-gap">
                      …
                    </span>
                  ) : (
                    <button
                      key={p}
                      type="button"
                      className={p === page ? 'is-active' : ''}
                      aria-current={p === page ? 'page' : undefined}
                      onClick={() => setPage(p)}
                    >
                      {p}
                    </button>
                  ),
                )}
                <button
                  type="button"
                  disabled={page >= lastPage}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Sau
                </button>
              </nav>
            </footer>
          </section>

          <ul className="history-cards" aria-label="Danh sách ván đấu">
            {mobileRows.map((item) => (
              <li key={item.matchId} className={`history-card is-${item.outcome.toLowerCase()}`}>
                <div className="history-card-head">
                  <span className="history-card-date">{formatDate(item.endedAt, false)}</span>
                  <span className={`history-mode-chip is-${item.mode.toLowerCase()}`}>
                    {item.mode === 'PVP_RANKED' ? (
                      <IconSwords size={14} />
                    ) : item.mode === 'PVP' ? (
                      <IconGroup size={14} />
                    ) : (
                      <IconRobot size={14} />
                    )}
                    {MODE_LABEL[item.mode]}
                  </span>
                  <OutcomeBadge item={item} />
                </div>
                <div className="history-card-opponent">
                  <OpponentAvatar item={item} />
                  <span className="history-card-who">
                    <span>
                      <strong>{item.opponent.name}</strong>{' '}
                      {item.opponent.kind === 'AI' && item.opponent.aiDifficulty ? (
                        <span className="history-chip-muted">
                          Cấp độ {AI_LEVEL_SHORT[item.opponent.aiDifficulty]}
                        </span>
                      ) : (
                        item.opponent.rating !== null && (
                          <span className="muted">({item.opponent.rating})</span>
                        )
                      )}
                    </span>
                    <span className="history-cell-sub">{OPPONENT_NOTE[item.mode]}</span>
                  </span>
                  <span
                    className={`history-side-pill ${item.mySide === 'RED' ? 'is-red' : 'is-black'}`}
                  >
                    <span className="history-dot" /> Bạn đi {item.mySide === 'RED' ? 'Đỏ' : 'Đen'}
                  </span>
                </div>
                <div className="history-card-foot">
                  <span>
                    <IconTrend size={14} /> {item.plies} nước
                    <span className="history-sep" aria-hidden="true" />
                    <IconClock size={14} /> {formatDuration(item.durationMs)}
                  </span>
                  <Link className="history-btn is-small" to={paths.replay(item.matchId)}>
                    Kỳ phổ <IconArrow size={14} />
                  </Link>
                </div>
              </li>
            ))}
          </ul>
          {mobileHasMore && (
            <button
              type="button"
              className="history-load-more"
              disabled={loading}
              onClick={() => setMobilePages((n) => n + 1)}
            >
              <IconHistory size={18} /> {loading ? 'Đang tải…' : 'Tải thêm ván cờ cũ hơn'}
            </button>
          )}
        </>
      )}

      {summary?.report && (
        <section className="history-report">
          <span className="history-report-icon" aria-hidden="true">
            <IconInsights size={22} />
          </span>
          <div>
            <h2>Báo cáo hiệu suất chiến thuật tháng {summary.report.month}</h2>
            <p>
              Bạn có tỉ lệ thắng{' '}
              <strong className="is-ok">{percent(summary.report.winRate)}</strong> khi cầm{' '}
              <strong className="is-accent">
                {summary.report.side === 'RED' ? 'Phe Đỏ' : 'Phe Đen'}
              </strong>{' '}
              (khai cuộc {summary.report.opening})
              {summary.report.accuracy !== null && (
                <>
                  {' '}
                  và đạt độ chính xác nước đi trung bình{' '}
                  <strong>{percent(summary.report.accuracy)}</strong>.
                </>
              )}
            </p>
          </div>
          {latestWin && (
            <Link className="history-btn" to={paths.replay(latestWin.matchId)}>
              Xem phân tích chuyên sâu
            </Link>
          )}
        </section>
      )}

      <p className="history-retention is-mobile-flex">
        <IconInfo size={14} /> Lưu giữ tối đa 30 ngày theo quy định (SRS CFG-07).
      </p>
    </div>
  );
}
