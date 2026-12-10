import { parseFen, toFen } from '@xiangqi/rules';
import type { GameMode, ReplayPlayer, ReplayView, Side, TimeControl } from '@xiangqi/shared';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { XiangqiBoard } from '../../components/board';
import { useOptionalToast } from '../../components/ui';
import { errorView, type ErrorView } from '../../lib/errorMessages';
import { describeResult } from '../../match/matchResult';
import { moveNotation, replayBoards } from '../../replay/notation';
import { paths } from '../../routes';
import { loadReplayService } from '../../services/replay';
import { useSessionStore } from '../../stores/session';
import {
  IconBack,
  IconCheck,
  IconChevron,
  IconClose,
  IconCopy,
  IconFirst,
  IconFlip,
  IconInfo,
  IconLast,
  IconList,
  IconNext,
  IconPause,
  IconPlay,
  IconPrev,
  IconScroll,
  IconShare,
  IconSpeed,
  IconSwap,
  IconTimer,
  IconTrophy,
} from './icons';
import './ReplayPage.css';

/** Autoplay: one move per second at 1.0×. */
const AUTOPLAY_MS = 1000;
const SPEEDS = [0.5, 1, 2] as const;
type Speed = (typeof SPEEDS)[number];

const SIDE_NAME: Record<Side, string> = { RED: 'Phe Đỏ', BLACK: 'Phe Đen' };
const SIDE_ROLE: Record<Side, string> = { RED: 'Tiên thủ', BLACK: 'Hậu thủ' };
const EMBLEM: Record<Side, string> = { RED: '帥', BLACK: '將' };
const MODE_NAME: Record<GameMode, string> = {
  PVP_RANKED: 'Đấu xếp hạng',
  PVP: 'Đấu với bạn',
  PVE: 'Chơi với máy',
};
const REASON_SHORT: Record<ReplayView['result']['endReason'], string> = {
  CHECKMATE: 'Chiếu bí',
  STALEMATE: 'Hết nước đi',
  RESIGN: 'Đầu hàng',
  TIMEOUT: 'Hết giờ',
  DRAW_AGREEMENT: 'Thỏa thuận hòa',
  DISCONNECT_FORFEIT: 'Mất kết nối',
};

const other = (side: Side): Side => (side === 'RED' ? 'BLACK' : 'RED');
const pad = (n: number) => String(n).padStart(2, '0');

function clock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}

function tcText({ initialMinutes, incrementSeconds }: TimeControl): string {
  return `${initialMinutes}p + ${incrementSeconds}s`;
}

function dateText(iso: string): string {
  const d = new Date(iso);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} • ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function signed(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

const square = (s: { file: number; rank: number }) => `${'abcdefghi'[s.file]}${s.rank}`;

function toPgn(view: ReplayView, names: Record<Side, string>): string {
  const { winner } = view.result;
  const result = winner === null ? '1/2-1/2' : winner === 'RED' ? '1-0' : '0-1';
  const body = view.moves
    .map((m, i) => `${i % 2 === 0 ? `${i / 2 + 1}. ` : ''}${square(m.from)}${square(m.to)}`)
    .join(' ');
  const tag = (v: string) => v.replace(/[\\"]/g, (c) => `\\${c}`);
  return [
    '[Game "Chinese Chess"]',
    `[Event "${view.code}"]`,
    `[Date "${view.endedAt.slice(0, 10).replace(/-/g, '.')}"]`,
    `[Red "${tag(names.RED)}"]`,
    `[Black "${tag(names.BLACK)}"]`,
    `[Result "${result}"]`,
    '[Format "ICCS"]',
    '',
    `${body} ${result}`,
  ].join('\n');
}

const LOAD_FALLBACK: ErrorView = {
  message: 'Không tải được ván đấu. Vui lòng thử lại.',
  action: 'retry',
};

/** Replay of a finished match (US-36, UC-12): one request, then all stepping on the client. */
export function ReplayPage() {
  const { matchId = '' } = useParams();
  const sessionReady = useSessionStore((s) => s.status === 'ready');
  const toast = useOptionalToast();

  const [view, setView] = useState<ReplayView | null>(null);
  const [error, setError] = useState<ErrorView | null>(null);
  const [retry, setRetry] = useState(0);
  const [ply, setPly] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<Speed>(1);
  const [flipped, setFlipped] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);

  useEffect(() => {
    if (!sessionReady) return;
    let active = true;
    setView(null);
    setPly(0);
    setError(null);
    loadReplayService()
      // Not withSession: ACCESS_DENIED here means "not your match" (AC-20), and a renewed
      // (new) guest would not be a player either; renewing would only drop this guest.
      .then((s) => s.get(matchId))
      .then((data) => {
        if (!active) return;
        setView(data);
        setPly(data.moves.length); // open on the final position, like the score sheet
      })
      .catch((err: unknown) => {
        if (active) setError(errorView(err, LOAD_FALLBACK));
      });
    return () => {
      active = false;
    };
  }, [matchId, sessionReady, retry]);

  const boards = useMemo(() => (view ? replayBoards(view.initialFen, view.moves) : []), [view]);
  const notes = useMemo(
    () => (view ? view.moves.map((m, i) => moveNotation(boards[i]!, m)) : []),
    [view, boards],
  );

  const total = view?.moves.length ?? 0;
  const go = useCallback((next: number) => setPly(Math.max(0, Math.min(total, next))), [total]);

  // Autoplay: step until the last move, then stop.
  useEffect(() => {
    if (!playing) return;
    if (ply >= total) {
      setPlaying(false);
      return;
    }
    const id = setTimeout(() => setPly((p) => p + 1), AUTOPLAY_MS / speed);
    return () => clearTimeout(id);
  }, [playing, ply, total, speed]);

  // Arrow keys / Home / End step through the match (the board itself is read-only).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Inputs (the slider) handle their own keys.
      if (e.target instanceof HTMLInputElement || e.altKey || e.ctrlKey || e.metaKey) return;
      const step: Record<string, number> = {
        ArrowLeft: ply - 1,
        ArrowRight: ply + 1,
        Home: 0,
        End: total,
      };
      if (!(e.key in step)) return;
      e.preventDefault();
      setPlaying(false);
      go(step[e.key]!);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ply, total, go]);

  if (error) {
    return (
      <div className="replay-page">
        <h1 className="replay-title is-state">Xem lại ván đấu</h1>
        <div className="replay-error" role="alert">
          <p>{error.message}</p>
          <div className="replay-error-actions">
            {error.action === 'retry' && (
              <button type="button" className="replay-btn" onClick={() => setRetry((n) => n + 1)}>
                Thử lại
              </button>
            )}
            <Link to={paths.history} className="replay-btn">
              Quay lại Lịch sử
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (!view) {
    return (
      <div className="replay-page">
        <h1 className="replay-title is-state">Xem lại ván đấu</h1>
        <p className="replay-loading" role="status">
          Đang tải ván đấu…
        </p>
      </div>
    );
  }

  const me = view.mySide;
  const bottom: Side = flipped ? other(me) : me;
  const top = other(bottom);
  const nameOf = (side: Side, p: ReplayPlayer) =>
    side === me ? 'Bạn' : (p.name ?? (p.kind === 'AI' ? 'Máy' : 'Khách'));
  const names = {
    RED: nameOf('RED', view.players.RED),
    BLACK: nameOf('BLACK', view.players.BLACK),
  };
  const result = describeResult(view.result, me);
  const { winner, endReason } = view.result;
  const ranked = view.mode === 'PVP_RANKED';

  const move = ply > 0 ? view.moves[ply - 1]! : null;
  const startMs = view.timeControl.initialMinutes * 60_000;
  const clocks = move?.clocks ?? { redMs: startMs, blackMs: startMs };
  const durationMs = Date.parse(view.endedAt) - Date.parse(view.startedAt);
  const firstTurn = parseFen(view.initialFen).turn;
  const turn: Side = ply % 2 === 0 ? firstTurn : other(firstTurn);
  const fen = toFen({ board: boards[ply]!, turn });

  const headline =
    winner === null
      ? `Hòa (${REASON_SHORT[endReason]})`
      : `Kỳ thủ ${winner === 'RED' ? 'Đỏ' : 'Đen'} Thắng (${REASON_SHORT[endReason]}${
          endReason === 'CHECKMATE' ? ` ở nước ${total}` : ''
        })`;
  const resultText =
    winner === null
      ? `Hòa (${REASON_SHORT[endReason]})`
      : `${SIDE_NAME[winner]} thắng (${REASON_SHORT[endReason]})`;

  const copy = async (text: string, ok: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast?.show({ variant: 'success', message: ok });
    } catch {
      toast?.show({ variant: 'error', message: 'Không sao chép được. Vui lòng thử lại.' });
    }
  };
  const share = () => copy(window.location.href, 'Đã sao chép link xem lại ván đấu.');
  const copyNotation = () =>
    copy(`${toPgn(view, names)}\n\nFEN: ${fen}`, 'Đã sao chép ký hiệu cờ (PGN / FEN).');

  const outcomeBadge = (side: Side) => {
    const p = view.players[side];
    if (winner === null) return <span className="replay-badge is-draw">Hòa</span>;
    const won = winner === side;
    const delta = ranked && p.eloDelta !== null ? ` (${signed(p.eloDelta)} Elo)` : '';
    return (
      <span className={`replay-badge ${won ? 'is-win' : 'is-loss'}`}>
        <span className="is-mobile-inline" aria-hidden="true">
          {won ? <IconCheck size={12} /> : <IconClose size={12} />}
        </span>
        {won ? 'Thắng' : 'Thua'}
        {delta}
      </span>
    );
  };

  const seat = (side: Side) => {
    const p = view.players[side];
    const toMove = move ? move.side !== side : side === firstTurn;
    return (
      <section
        className={`replay-seat ${side === bottom ? 'is-bottom' : 'is-top'} ${
          toMove && ply < total ? 'is-turn' : ''
        }`}
        aria-label={`${SIDE_NAME[side]}: ${nameOf(side, p)}`}
      >
        <span className={`replay-emblem is-${side.toLowerCase()}`} aria-hidden="true">
          {EMBLEM[side]}
          <span className={`replay-emblem-dot ${side === me ? 'is-on' : ''}`} />
        </span>
        <div className="replay-seat-text">
          <div className="replay-seat-line">
            <strong className="replay-seat-name">{nameOf(side, p)}</strong>
            {p.rating !== null && <span className="replay-seat-elo">({p.rating} Elo)</span>}
            <span className="is-desktop-inline">{outcomeBadge(side)}</span>
          </div>
          <span className="replay-seat-side is-desktop-block">
            {SIDE_NAME[side]} ({SIDE_ROLE[side]})
          </span>
          {p.rating !== null && (
            <span className="replay-seat-side is-mobile-block">{p.rating} Elo</span>
          )}
        </div>
        <span className="is-mobile-inline">{outcomeBadge(side)}</span>
        <span className="replay-clock" aria-label={`Đồng hồ ${SIDE_NAME[side]}`}>
          <IconTimer size={18} />
          {clock(side === 'RED' ? clocks.redMs : clocks.blackMs)}
        </span>
      </section>
    );
  };

  const rows = Array.from({ length: Math.ceil(total / 2) }, (_, i) => i);
  const sheet = (
    <ol className="replay-sheet" aria-label="Biên bản ván đấu">
      {rows.map((i) => (
        <li key={i} className="replay-sheet-row">
          <span className="replay-sheet-no">{pad(i + 1)}</span>
          {[2 * i + 1, 2 * i + 2].map((n) =>
            n <= total ? (
              <button
                key={n}
                type="button"
                className={`replay-sheet-move ${n === ply ? 'is-current' : ''}`}
                aria-current={n === ply ? 'step' : undefined}
                onClick={() => {
                  setPlaying(false);
                  go(n);
                }}
              >
                {notes[n - 1]!.short} ({notes[n - 1]!.long})
              </button>
            ) : (
              <span key={n} />
            ),
          )}
        </li>
      ))}
    </ol>
  );

  return (
    <div className="replay-page">
      <header className="replay-mobile-bar">
        <Link to={paths.history} className="replay-icon-btn" aria-label="Quay lại Lịch sử">
          <IconBack size={22} />
        </Link>
        <span className="replay-mobile-title">Xem Lại #{view.code}</span>
        <span
          className={`replay-badge is-tiny ${result.outcome === 'WIN' ? 'is-win' : result.outcome === 'LOSS' ? 'is-loss' : 'is-draw'}`}
        >
          {result.outcome === 'WIN' ? 'THẮNG' : result.outcome === 'LOSS' ? 'THUA' : 'HÒA'}
        </span>
        <button
          type="button"
          className="replay-icon-btn"
          aria-label="Xoay bàn cờ"
          onClick={() => setFlipped((f) => !f)}
        >
          <IconSwap size={22} />
        </button>
        <button
          type="button"
          className="replay-icon-btn"
          aria-label="Chia sẻ ván đấu"
          onClick={share}
        >
          <IconShare size={20} />
        </button>
      </header>

      <div className="replay-topbar">
        <Link to={paths.history} className="replay-btn is-ghost">
          <IconBack size={16} /> Quay lại Lịch sử
        </Link>
        <div className="replay-heading">
          <h1 className="replay-title">Xem lại ván đấu: #{view.code}</h1>
          <span className="replay-headline">
            <IconTrophy size={14} /> {headline}
          </span>
        </div>
        <div className="replay-top-actions">
          <button type="button" className="replay-btn" onClick={() => setFlipped((f) => !f)}>
            <IconFlip size={16} /> Xoay bàn cờ
          </button>
          <button type="button" className="replay-btn" onClick={share}>
            <IconShare size={16} /> Chia sẻ ván đấu
          </button>
        </div>
      </div>

      <div className="replay-layout">
        <div className="replay-main">
          {seat(top)}
          <div className="replay-board">
            <XiangqiBoard
              board={boards[ply]}
              orientation={bottom}
              turn={turn}
              lastMove={move ? { from: move.from, to: move.to } : null}
              animateLastMove={playing}
            />
          </div>
          {seat(bottom)}

          <section className="replay-controls" aria-label="Điều khiển xem lại">
            <div className="replay-step">
              <span className="replay-step-text" aria-live="polite">
                <span className="replay-step-dot" aria-hidden="true" />
                <strong className="replay-step-count">
                  Nước {ply} / {total}
                </strong>
                {move && (
                  <>
                    <span className="replay-step-move is-desktop-inline">
                      ({SIDE_NAME[move.side]}: {notes[ply - 1]!.long})
                    </span>
                    <span className="replay-step-move is-mobile-inline">
                      <b>
                        {notes[ply - 1]!.long} ({notes[ply - 1]!.short})
                      </b>
                    </span>
                  </>
                )}
              </span>
              <span className="replay-step-time is-desktop-inline">
                Thời điểm: {clock(move?.atMs ?? 0)} / {clock(durationMs)}
              </span>
              <span className="replay-step-time is-mobile-inline">
                {ply < total ? `${turn === 'RED' ? 'Đỏ' : 'Đen'} đi` : 'Kết thúc'}
              </span>
            </div>
            <input
              type="range"
              className="replay-slider"
              min={0}
              max={total}
              value={ply}
              aria-label="Chọn nước đi"
              aria-valuetext={`Nước ${ply} trên ${total}`}
              style={{ '--fill': `${total ? (ply / total) * 100 : 0}%` } as React.CSSProperties}
              onChange={(e) => {
                setPlaying(false);
                go(Number(e.target.value));
              }}
            />
            <div className="replay-buttons">
              <button
                type="button"
                className="replay-step-btn"
                aria-label="Về nước đầu"
                disabled={ply === 0}
                onClick={() => {
                  setPlaying(false);
                  go(0);
                }}
              >
                <IconFirst size={20} />
              </button>
              <button
                type="button"
                className="replay-step-btn"
                aria-label="Nước trước"
                disabled={ply === 0}
                onClick={() => {
                  setPlaying(false);
                  go(ply - 1);
                }}
              >
                <IconPrev size={20} />
              </button>
              <button
                type="button"
                className="replay-play"
                aria-pressed={playing}
                aria-label={playing ? 'Tạm dừng' : 'Tự động phát'}
                disabled={total === 0}
                onClick={() => {
                  if (!playing && ply >= total) setPly(0); // replay from the start
                  setPlaying((p) => !p);
                }}
              >
                {playing ? <IconPause size={20} /> : <IconPlay size={20} />}
                <span className="is-desktop-inline">{playing ? 'Tạm dừng' : 'Tự động phát'}</span>
              </button>
              <button
                type="button"
                className="replay-step-btn"
                aria-label="Nước sau"
                disabled={ply === total}
                onClick={() => {
                  setPlaying(false);
                  go(ply + 1);
                }}
              >
                <IconNext size={20} />
              </button>
              <button
                type="button"
                className="replay-step-btn"
                aria-label="Đến nước cuối"
                disabled={ply === total}
                onClick={() => {
                  setPlaying(false);
                  go(total);
                }}
              >
                <IconLast size={20} />
              </button>
              <div className="replay-speed is-desktop-flex" role="group" aria-label="Tốc độ">
                <IconSpeed size={16} />
                <span>Tốc độ:</span>
                {SPEEDS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    className={s === speed ? 'is-active' : ''}
                    aria-pressed={s === speed}
                    onClick={() => setSpeed(s)}
                  >
                    {s.toFixed(1)}×
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="replay-step-btn is-speed is-mobile-flex"
                aria-label={`Tốc độ ${speed.toFixed(1)}×, bấm để đổi`}
                onClick={() => setSpeed(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]!)}
              >
                {speed.toFixed(1)}×
              </button>
            </div>
          </section>

          <section className="replay-mobile-sheet">
            <button
              type="button"
              className="replay-mobile-sheet-toggle"
              aria-expanded={sheetOpen}
              onClick={() => setSheetOpen((o) => !o)}
            >
              <IconScroll size={18} />
              <span>
                <strong>Xem toàn bộ biên bản</strong> <small>({total} nước đi)</small>
              </span>
              <span className={`replay-chevron ${sheetOpen ? '' : 'is-closed'}`}>
                <IconChevron size={20} />
              </span>
            </button>
            {sheetOpen && sheet}
          </section>
        </div>

        <aside className="replay-side">
          <section className="replay-card">
            <h2 className="replay-card-title">
              <IconInfo size={20} /> Thông tin ván đấu #{view.code}
            </h2>
            <dl className="replay-info">
              <dt>Chế độ thi đấu:</dt>
              <dd>
                {MODE_NAME[view.mode]} ({tcText(view.timeControl)})
              </dd>
              <dt>Ngày thi đấu:</dt>
              <dd>{dateText(view.startedAt)}</dd>
              <dt>Tổng số nước đi:</dt>
              <dd>
                {total} nước ({clock(durationMs)})
              </dd>
              <dt>Thế trận khai cuộc:</dt>
              <dd className="is-gold">{view.opening ?? 'Chưa xác định'}</dd>
              <dt>Kết quả ván đấu:</dt>
              <dd className="is-accent">{resultText}</dd>
              {ranked && (
                <>
                  <dt>Biến động Elo:</dt>
                  <dd>
                    {(['RED', 'BLACK'] as const).map((s, i) => {
                      const d = view.players[s].eloDelta;
                      return (
                        <span key={s}>
                          {i > 0 && ' / '}
                          <span className={d !== null && d < 0 ? 'is-loss-text' : 'is-win-text'}>
                            {d === null ? '—' : signed(d)}
                          </span>
                        </span>
                      );
                    })}
                  </dd>
                </>
              )}
            </dl>
          </section>

          <section className="replay-card is-sheet">
            <div className="replay-sheet-head">
              <div>
                <h2 className="replay-card-title is-plain">
                  <IconList size={20} /> Biên bản ván đấu
                </h2>
                <p className="replay-sheet-hint">Nhấp vào từng nước đi để duyệt lại bàn cờ</p>
              </div>
              <span className="replay-count">{total} lượt</span>
            </div>
            <div className="replay-sheet-cols" aria-hidden="true">
              <span>Nước</span>
              <span className="is-red">Phe Đỏ (Tiên)</span>
              <span>Phe Đen (Hậu)</span>
            </div>
            <div className="replay-sheet-scroll">{sheet}</div>
            <button type="button" className="replay-copy" onClick={copyNotation}>
              <IconCopy size={16} /> Sao chép ký hiệu cờ (PGN / FEN)
            </button>
          </section>
        </aside>
      </div>
    </div>
  );
}
