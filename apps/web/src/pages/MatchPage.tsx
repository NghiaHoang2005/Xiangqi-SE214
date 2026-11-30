import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ErrorCode,
  isMoveRejection,
  squareToIndex,
  type GameEndedPayload,
  type GameMode,
  type MatchSnapshot,
  type MoveAcceptedPayload,
  type Side,
  type Square,
  type TimeControl,
} from '@xiangqi/shared';
import {
  getLegalMovesForSelection,
  PIECE_CHARACTERS,
  PIECE_NAMES_VI,
  resolvePieceSelection,
  XiangqiBoard,
} from '../components/board';
import { otherSide, tryLocalMove } from '../match/clientRules';
import {
  applyGameEnded,
  applyMoveAccepted,
  missingPieces,
  shouldReplaceWith,
  sideOf,
  stateFromSnapshot,
  type MatchState,
} from '../match/matchState';
import { Button } from '../components/ui';
import { PlayerPanel, type CapturedPiece } from '../components/match/PlayerPanel';
import { TurnStatusBar } from '../components/match/TurnStatusBar';
import { ApiRequestError } from '../lib/errors';
import { paths } from '../routes';
import { getServices } from '../services';
import { withSession } from '../session/bootstrap';
import { useConnectionStore } from '../stores/connection';
import { useSessionStore } from '../stores/session';

interface MatchFailure {
  message: string;
  retryable: boolean;
}

const UNREADABLE_STATE: MatchFailure = {
  message: 'Không đọc được trạng thái ván đấu. Vui lòng thử lại.',
  retryable: true,
};

function matchFailure(err: unknown): MatchFailure {
  const code = err instanceof ApiRequestError ? err.error.code : null;
  switch (code) {
    case ErrorCode.NOT_FOUND:
      return { message: 'Không tìm thấy ván đấu.', retryable: false };
    case ErrorCode.ACCESS_DENIED:
      return { message: 'Bạn không phải người chơi của ván đấu này.', retryable: false };
    case 'NETWORK_ERROR':
    case 'TIMEOUT':
      return { message: 'Không kết nối được máy chủ. Vui lòng thử lại.', retryable: true };
    default:
      return { message: 'Không tải được ván đấu. Vui lòng thử lại.', retryable: true };
  }
}

const SIDE_NAME: Record<Side, string> = { RED: 'Phe Đỏ', BLACK: 'Phe Đen' };
const SEAT_FALLBACK_NAME: Record<Side, string> = { RED: 'Kỳ thủ Đỏ', BLACK: 'Kỳ thủ Đen' };

const MODE_LABEL: Record<GameMode, string> = {
  PVP: 'Phòng riêng',
  PVE: 'Chơi với máy',
  PVP_RANKED: 'Đấu xếp hạng',
};

function formatClock(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function timeControlText({ initialMinutes, incrementSeconds }: TimeControl): string {
  return incrementSeconds > 0
    ? `${initialMinutes} phút + ${incrementSeconds} giây mỗi nước`
    : `${initialMinutes} phút, không cộng giờ`;
}

const squareText = (sq: Square) => `cột ${sq.file + 1}, hàng ${sq.rank + 1}`;

function lastMoveAnnouncement(match: MatchState): string {
  if (!match.lastMove || !match.lastMoveIsLive) return '';
  const { from, to } = match.lastMove;
  const piece = match.position.board[squareToIndex(to)];
  if (!piece) return '';
  return `${PIECE_NAMES_VI[piece.side][piece.type]} đi từ ${squareText(from)} đến ${squareText(to)}.`;
}

/**
 * Match screen. The board shown is always the server's: a move is drawn only once its
 * MoveAccepted (Ack or broadcast) arrives, so both clients converge on the same version (US-21).
 */
export function MatchPage() {
  const { matchId = '' } = useParams();
  const navigate = useNavigate();
  const sessionReady = useSessionStore((s) => s.status === 'ready');
  const guestId = useSessionStore((s) => s.session?.guestId);
  const connected = useConnectionStore((s) => s.status === 'connected');

  const [match, setMatch] = useState<MatchState | null>(null);
  const matchRef = useRef<MatchState | null>(null);
  // Events that beat the JoinMatch Ack; applied on top of the snapshot.
  const earlyMoveRef = useRef<MoveAcceptedPayload | null>(null);
  const earlyEndRef = useRef<GameEndedPayload | null>(null);
  const [failure, setFailure] = useState<MatchFailure | null>(null);
  const [syncRound, setSyncRound] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [flipped, setFlipped] = useState(false);
  const [selectedSquare, setSelectedSquare] = useState<Square | null>(null);

  const commit = useCallback((next: MatchState) => {
    matchRef.current = next;
    setMatch(next);
  }, []);

  const resync = useCallback(() => setSyncRound((n) => n + 1), []);

  const acceptMove = useCallback(
    (move: MoveAcceptedPayload) => {
      const current = matchRef.current;
      if (!current || current.matchId !== move.matchId) {
        if (move.version > (earlyMoveRef.current?.version ?? -1)) earlyMoveRef.current = move;
        return;
      }
      const update = applyMoveAccepted(current, move);
      if (update.kind === 'applied') commit(update.state);
      else if (update.kind === 'resync') resync();
    },
    [commit, resync],
  );

  const acceptGameEnded = useCallback(
    (end: GameEndedPayload) => {
      const current = matchRef.current;
      if (!current || current.matchId !== end.matchId) {
        earlyEndRef.current = end;
        return;
      }
      commit(applyGameEnded(current, end));
    },
    [commit],
  );

  const acceptSnapshot = useCallback(
    (snapshot: MatchSnapshot) => {
      if (!shouldReplaceWith(matchRef.current, snapshot)) return;
      const next = stateFromSnapshot(snapshot, matchRef.current);
      if (!next) {
        setFailure(UNREADABLE_STATE);
        return;
      }
      setFailure(null);
      commit(next);
      const earlyMove = earlyMoveRef.current;
      const earlyEnd = earlyEndRef.current;
      earlyMoveRef.current = null;
      earlyEndRef.current = null;
      if (earlyMove) acceptMove(earlyMove);
      if (earlyEnd) acceptGameEnded(earlyEnd);
    },
    [commit, acceptMove, acceptGameEnded],
  );

  // Subscribed before JoinMatch is sent so no move between the two is lost.
  useEffect(() => {
    if (!sessionReady || !connected) return;
    const service = getServices().match;
    const offMove = service.onMoveAccepted(matchId, acceptMove);
    const offEnd = service.onGameEnded(matchId, acceptGameEnded);
    return () => {
      offMove();
      offEnd();
    };
  }, [matchId, sessionReady, connected, acceptMove, acceptGameEnded]);

  // Socket.IO forgets room membership on reconnect, so JoinMatch is re-sent each time
  // `connected` turns true (docs/api-contract.md §6), and after a hash mismatch (NFR-06).
  useEffect(() => {
    if (!sessionReady || !connected) return;
    let active = true;
    withSession(() => getServices().match.joinMatch(matchId))
      .then((snapshot) => {
        if (active) acceptSnapshot(snapshot);
      })
      .catch((err: unknown) => {
        // A failed resync keeps the board already on screen.
        if (active && matchRef.current?.matchId !== matchId) setFailure(matchFailure(err));
      });
    return () => {
      active = false;
    };
  }, [matchId, sessionReady, connected, syncRound, acceptSnapshot]);

  const mySide = match ? sideOf(match, guestId) : null;
  const viewSide = mySide ?? 'RED';
  const bottomSide = flipped ? otherSide(viewSide) : viewSide;
  const board = match?.position.board;
  const turn = match?.position.turn ?? 'RED';
  const canMove =
    match !== null && match.status === 'IN_PROGRESS' && !submitting && mySide === turn;
  const effectiveSelectedSquare = canMove ? selectedSquare : null;

  const legalMoves = useMemo(
    () =>
      board && mySide
        ? getLegalMovesForSelection({
            board,
            turn,
            mySide,
            selectedSquare: effectiveSelectedSquare,
          })
        : [],
    [board, turn, mySide, effectiveSelectedSquare],
  );

  async function submit(from: Square, to: Square, version: number) {
    // Made once, so the session-renewal retry in withSession resends the same move (UC-06 E3).
    const moveId = crypto.randomUUID();
    setSubmitting(true);
    setSelectedSquare(null);
    try {
      acceptMove(
        await withSession(() =>
          getServices().match.submitMove({ matchId, moveId, version, from, to }),
        ),
      );
    } catch (err: unknown) {
      if (err instanceof ApiRequestError && isMoveRejection(err.error)) {
        acceptSnapshot(err.error.details.snapshot);
      } else {
        resync();
      }
    } finally {
      setSubmitting(false);
    }
  }

  const handleSquareClick = (sq: Square) => {
    if (!match || !mySide || !canMove) return;
    const move = effectiveSelectedSquare
      ? tryLocalMove(match.position, mySide, effectiveSelectedSquare, sq)
      : null;
    if (move) {
      void submit(move.from, move.to, match.version);
      return;
    }
    setSelectedSquare((prev) =>
      resolvePieceSelection({
        board: match.position.board,
        turn,
        mySide,
        selectedSquare: prev,
        clickedSquare: sq,
      }),
    );
  };

  const flipBoard = () => setFlipped((f) => !f);

  if (!match) {
    return (
      <section className="page room-join" aria-busy={failure ? undefined : 'true'}>
        <h1>Bàn đấu</h1>
        {failure ? (
          <>
            <p role="alert">{failure.message}</p>
            <div className="room-join-actions">
              {failure.retryable && (
                <Button
                  onClick={() => {
                    setFailure(null);
                    resync();
                  }}
                >
                  Thử lại
                </Button>
              )}
              <Button variant="secondary" onClick={() => navigate(paths.home)}>
                Về trang chủ
              </Button>
            </div>
          </>
        ) : (
          <p className="muted">
            {sessionReady && connected ? 'Đang tải ván đấu…' : 'Đang kết nối đến máy chủ…'}
          </p>
        )}
      </section>
    );
  }

  const renderSeat = (side: Side) => {
    const isSelf = side === mySide;
    const captured: CapturedPiece[] = missingPieces(match.position.board, otherSide(side)).map(
      (piece) => ({ label: PIECE_CHARACTERS[piece.side][piece.type], side: piece.side }),
    );
    return (
      <PlayerPanel
        name={match.players[side].nickname ?? (isSelf ? 'Bạn' : SEAT_FALLBACK_NAME[side])}
        side={side}
        isSelf={isSelf}
        isCurrentTurn={match.status === 'IN_PROGRESS' && turn === side}
        clockText={formatClock(match.clocks[side === 'RED' ? 'redMs' : 'blackMs'])}
        capturedPieces={captured}
      />
    );
  };

  const inCheck = match.checkState === 'CHECK' || match.checkState === 'CHECKMATE';

  return (
    <div className="match-page">
      <h1 className="sr-only">Bàn đấu</h1>

      <TurnStatusBar
        matchCode={matchId.slice(0, 8)}
        modeLabel={MODE_LABEL[match.mode]}
        currentTurn={turn}
        isLive={match.status === 'IN_PROGRESS'}
        onFlipBoard={flipBoard}
      />

      <div className="match-layout">
        <div className="match-board-card">
          {renderSeat(otherSide(bottomSide))}
          <XiangqiBoard
            board={match.position.board}
            orientation={bottomSide}
            turn={turn}
            selectedSquare={effectiveSelectedSquare}
            legalMoves={legalMoves}
            lastMove={match.lastMove}
            animateLastMove={match.lastMoveIsLive}
            onSquareClick={handleSquareClick}
          />
          {renderSeat(bottomSide)}
        </div>

        <aside className="match-sidebar" aria-label="Thông tin ván đấu">
          <section className="match-side-card">
            <div className="match-side-head">
              <span className="match-side-kicker">THÔNG SỐ TRẬN ĐẤU</span>
              <span className="match-side-tag">Bàn cờ 9 × 10</span>
            </div>
            <p className="match-side-desc">Đồng hồ: {timeControlText(match.timeControl)}</p>
            <div className="match-side-meta">
              <span>
                Lượt hiện tại: <strong>{SIDE_NAME[turn]}</strong>
              </span>
              <span role="status" aria-live="polite">
                {match.status === 'FINISHED' ? (
                  <strong>Ván đấu đã kết thúc</strong>
                ) : submitting ? (
                  'Đang gửi nước đi…'
                ) : (
                  inCheck && <strong>{SIDE_NAME[turn]} đang bị chiếu</strong>
                )}
              </span>
            </div>
            <p className="sr-only" aria-live="polite">
              {lastMoveAnnouncement(match)}
            </p>
          </section>

          <section className="match-side-card">
            <div className="match-side-head">
              <h2 className="match-side-title">Biên Bản Ván Đấu</h2>
              {match.ply !== null && <span className="match-side-tag">{match.ply} nước đi</span>}
            </div>
            {match.ply === 0 && <p className="muted match-side-empty">Chưa có nước đi nào.</p>}
          </section>

          {/* Draw offer and resign are later stories; disabled until then. */}
          <div className="match-actions-row">
            <Button variant="secondary" size="md" className="match-action-btn" disabled>
              Cầu hòa
            </Button>
            <Button variant="danger" size="md" className="match-action-btn" disabled>
              Đầu hàng
            </Button>
          </div>

          <button type="button" className="match-flip-link" onClick={flipBoard}>
            ⇅ Đảo góc nhìn bàn cờ
          </button>
        </aside>
      </div>

      <div className="match-mobile-actions" role="group" aria-label="Thao tác trận đấu">
        <button type="button" className="match-mob-btn" disabled>
          Cầu hòa
        </button>
        <button type="button" className="match-mob-btn is-danger" disabled>
          Đầu hàng
        </button>
        <button type="button" className="match-mob-btn" onClick={flipBoard}>
          Đảo góc nhìn
        </button>
      </div>
    </div>
  );
}
