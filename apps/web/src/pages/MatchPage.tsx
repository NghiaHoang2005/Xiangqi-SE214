import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ErrorCode,
  isMoveRejection,
  squareToIndex,
  type DrawAnswer,
  type DrawOfferPayload,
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
import { otherSide, tryLocalMove, type LocalMove } from '../match/clientRules';
import { useLiveClocks } from '../match/liveClock';
import {
  applyGameEnded,
  applyMoveAccepted,
  missingPieces,
  shouldReplaceWith,
  sideOf,
  stateFromSnapshot,
  type MatchState,
} from '../match/matchState';
import { Button, Dialog, useOptionalToast, type ToastItem } from '../components/ui';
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
    case ErrorCode.RECONNECT_DENIED:
      return {
        message: 'Đã quá thời gian kết nối lại, bạn không thể quay lại ván đấu này.',
        retryable: false,
      };
    case 'NETWORK_ERROR':
    case 'TIMEOUT':
      return { message: 'Không kết nối được máy chủ. Vui lòng thử lại.', retryable: true };
    default:
      return { message: 'Không tải được ván đấu. Vui lòng thử lại.', retryable: true };
  }
}

const MOVE_REJECTED_MESSAGE: Partial<Record<string, string>> = {
  [ErrorCode.MOVE_ILLEGAL]: 'Nước đi không hợp lệ. Quân cờ đã được đưa về vị trí cũ.',
  [ErrorCode.NOT_YOUR_TURN]: 'Chưa đến lượt bạn. Quân cờ đã được đưa về vị trí cũ.',
  [ErrorCode.STALE_STATE]:
    'Bàn cờ đã thay đổi trước khi nước đi tới máy chủ. Đã cập nhật trạng thái mới nhất.',
  [ErrorCode.GAME_FINISHED]: 'Ván đấu đã kết thúc.',
};

const MOVE_NOT_RECORDED = 'Nước đi không được ghi nhận';

function moveFailureToast(err: unknown): Omit<ToastItem, 'id'> {
  const code = err instanceof ApiRequestError ? err.error.code : null;
  const rejected = code && MOVE_REJECTED_MESSAGE[code];
  if (rejected) return { title: MOVE_NOT_RECORDED, message: rejected, variant: 'error' };
  // The move was sent but not answered, so the server may have committed it.
  if (code === null || code === 'TIMEOUT') {
    return {
      title: 'Mất kết nối, đang kiểm tra lại…',
      message: 'Máy chủ chưa phản hồi. Bàn cờ sẽ hiện đúng trạng thái sau khi đồng bộ lại.',
      variant: 'warning',
    };
  }
  return {
    title: MOVE_NOT_RECORDED,
    message: 'Không gửi được nước đi. Đang đồng bộ lại bàn cờ với máy chủ.',
    variant: 'error',
  };
}

function drawFailureToast(err: unknown): Omit<ToastItem, 'id'> {
  const code = err instanceof ApiRequestError ? err.error.code : null;
  const message =
    code === ErrorCode.DRAW_OFFER_PENDING
      ? 'Đang có một lời mời hòa chờ trả lời.'
      : code === ErrorCode.GAME_FINISHED
        ? 'Ván đấu đã kết thúc.'
        : code === ErrorCode.NOT_FOUND
          ? 'Lời mời hòa không còn hiệu lực.'
          : 'Không gửi được. Vui lòng kiểm tra kết nối rồi thử lại.';
  return { title: 'Cầu hòa chưa thực hiện được', message, variant: 'error' };
}

function resignFailureToast(err: unknown): Omit<ToastItem, 'id'> {
  const code = err instanceof ApiRequestError ? err.error.code : null;
  return code === ErrorCode.GAME_FINISHED
    ? { title: 'Không thể đầu hàng', message: 'Ván đấu đã kết thúc trước đó.', variant: 'error' }
    : {
        title: 'Chưa gửi được yêu cầu đầu hàng',
        message: 'Vui lòng kiểm tra kết nối rồi thử lại.',
        variant: 'error',
      };
}
const NO_CLOCKS = { redMs: 0, blackMs: 0 };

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
 * Match screen. Own moves are drawn as pending until the server answers: a MoveAccepted
 * (Ack or broadcast) replaces them, a rejection drops them and restores the server snapshot
 * (US-21, US-22).
 */
export function MatchPage() {
  const { matchId = '' } = useParams();
  const navigate = useNavigate();
  const toast = useOptionalToast();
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
  // Shown only while the server is still at `version`; any newer state supersedes it.
  const [pending, setPending] = useState<{ move: LocalMove; version: number } | null>(null);
  const [flipped, setFlipped] = useState(false);
  const [selectedSquare, setSelectedSquare] = useState<Square | null>(null);
  // The open draw offer of this match (UC-09); null when none is open.
  const [drawOffer, setDrawOffer] = useState<DrawOfferPayload | null>(null);
  const [drawBusy, setDrawBusy] = useState(false);
  const [confirmResign, setConfirmResign] = useState(false);
  const [resigning, setResigning] = useState(false);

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
      setDrawOffer(null);
    },
    [commit],
  );

  const acceptDrawOffer = useCallback(
    (offer: DrawOfferPayload) => {
      if (offer.status === 'OPEN') {
        setDrawOffer(offer);
        return;
      }
      setDrawOffer((open) => (open?.offerId === offer.offerId ? null : open));
      const mine = matchRef.current && sideOf(matchRef.current, guestId) === offer.offeredBy;
      if (offer.status === 'DECLINED' && mine) {
        toast?.show({
          title: 'Đối thủ đã từ chối lời mời hòa',
          message: 'Ván đấu tiếp tục.',
          variant: 'info',
        });
      } else if (offer.status === 'EXPIRED') {
        toast?.show({
          title: 'Lời mời hòa đã hết hiệu lực',
          message: 'Một nước đi mới đã được thực hiện trước khi có câu trả lời.',
          variant: 'info',
        });
      }
    },
    [guestId, toast],
  );

  const acceptSnapshot = useCallback(
    (snapshot: MatchSnapshot) => {
      if (!shouldReplaceWith(matchRef.current, snapshot)) return;
      const next = stateFromSnapshot(snapshot);
      if (!next) {
        setFailure(UNREADABLE_STATE);
        return;
      }
      setFailure(null);
      commit(next);
      setDrawOffer(snapshot.drawOffer?.status === 'OPEN' ? snapshot.drawOffer : null);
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
    const offDraw = service.onDrawOffer(matchId, acceptDrawOffer);
    return () => {
      offMove();
      offEnd();
      offDraw();
    };
  }, [matchId, sessionReady, connected, acceptMove, acceptGameEnded, acceptDrawOffer]);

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
  const submitting = pending !== null;
  const pendingMove = pending && pending.version === match?.version ? pending.move : null;
  const position = pendingMove?.position ?? match?.position;
  const board = position?.board;
  const turn = position?.turn ?? 'RED';
  const canMove =
    match !== null && match.status === 'IN_PROGRESS' && !submitting && mySide === turn;
  const effectiveSelectedSquare = canMove ? selectedSquare : null;
  // The server turn, not the pending move: the mover clock runs until MoveAccepted arrives.
  const clocks = useLiveClocks(
    match?.clocks ?? NO_CLOCKS,
    match?.status === 'IN_PROGRESS' ? match.position.turn : null,
  );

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

  async function submit(move: LocalMove, version: number) {
    const { from, to } = move;
    // Made once, so the session-renewal retry in withSession resends the same move (UC-06 E3).
    const moveId = crypto.randomUUID();
    setPending({ move, version });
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
      toast?.show(moveFailureToast(err));
    } finally {
      setPending(null);
    }
  }

  // UC-09: sent at once, no confirmation; the opponent decides.
  async function offerDraw() {
    if (!match) return;
    setDrawBusy(true);
    try {
      const offer = await withSession(() => getServices().match.offerDraw(matchId, match.version));
      // A move committed before this Ack arrived already voided the offer (FR-17): keep it closed.
      if (offer.version >= (matchRef.current?.version ?? 0)) {
        setDrawOffer((open) => open ?? offer);
      }
      toast?.show({
        title: 'Đã gửi lời mời hòa',
        message: 'Chờ đối thủ trả lời. Lời mời hết hiệu lực khi có nước đi mới.',
        variant: 'success',
      });
    } catch (err: unknown) {
      toast?.show(drawFailureToast(err));
    } finally {
      setDrawBusy(false);
    }
  }

  async function answerDraw(offerId: string, action: DrawAnswer) {
    setDrawBusy(true);
    try {
      const answered = await withSession(() =>
        getServices().match.answerDraw(matchId, offerId, action),
      );
      acceptDrawOffer(answered);
    } catch (err: unknown) {
      setDrawOffer(null);
      toast?.show(drawFailureToast(err));
      resync();
    } finally {
      setDrawBusy(false);
    }
  }

  // UC-10: Resign is sent only from the dialog's confirm button, never from the first click.
  async function resign() {
    if (!match) return;
    setResigning(true);
    try {
      acceptGameEnded(
        await withSession(() => getServices().match.resign({ matchId, version: match.version })),
      );
    } catch (err: unknown) {
      toast?.show(resignFailureToast(err));
      resync();
    } finally {
      setResigning(false);
      setConfirmResign(false);
    }
  }

  const handleSquareClick = (sq: Square) => {
    if (!match || !mySide || !canMove) return;
    const move = effectiveSelectedSquare
      ? tryLocalMove(match.position, mySide, effectiveSelectedSquare, sq)
      : null;
    if (move) {
      void submit(move, match.version);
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

  const shownBoard = pendingMove?.position.board ?? match.position.board;
  const shownLastMove = pendingMove ?? match.lastMove;

  const inCheck = match.checkState === 'CHECK' || match.checkState === 'CHECKMATE';

  const renderSeat = (side: Side) => {
    const isSelf = side === mySide;
    const captured: CapturedPiece[] = missingPieces(shownBoard, otherSide(side)).map((piece) => ({
      label: PIECE_CHARACTERS[piece.side][piece.type],
      side: piece.side,
    }));
    return (
      <PlayerPanel
        name={match.players[side].nickname ?? (isSelf ? 'Bạn' : SEAT_FALLBACK_NAME[side])}
        side={side}
        isSelf={isSelf}
        isCurrentTurn={match.status === 'IN_PROGRESS' && turn === side}
        clockText={formatClock(clocks[side === 'RED' ? 'redMs' : 'blackMs'])}
        inCheck={inCheck && match.position.turn === side}
        capturedPieces={captured}
      />
    );
  };

  const live = match.status === 'IN_PROGRESS';
  // UC-09 E2 / BR-23: no draw offers against the computer; one open offer at a time (E1).
  const canOfferDraw = live && mySide !== null && match.mode !== 'PVE' && !drawOffer && !drawBusy;
  const myOfferOpen = live && drawOffer !== null && drawOffer.offeredBy === mySide;
  const incomingOffer =
    live && mySide !== null && drawOffer !== null && drawOffer.offeredBy !== mySide
      ? drawOffer
      : null;
  const drawLabel = myOfferOpen ? 'Đã mời hòa' : 'Cầu hòa';
  const canResign = match.status === 'IN_PROGRESS' && mySide !== null;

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
            board={shownBoard}
            orientation={bottomSide}
            turn={turn}
            selectedSquare={effectiveSelectedSquare}
            legalMoves={legalMoves}
            lastMove={shownLastMove}
            animateLastMove={pendingMove !== null || match.lastMoveIsLive}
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
              <span className="match-side-tag">{match.ply} nước đi</span>
            </div>
            {match.ply === 0 && <p className="muted match-side-empty">Chưa có nước đi nào.</p>}
          </section>

          <div className="match-actions-row">
            <Button
              variant="secondary"
              size="md"
              className="match-action-btn"
              disabled={!canOfferDraw}
              onClick={() => void offerDraw()}
            >
              {drawLabel}
            </Button>
            <Button
              variant="danger"
              size="md"
              className="match-action-btn"
              disabled={!canResign}
              onClick={() => setConfirmResign(true)}
            >
              Đầu hàng
            </Button>
          </div>

          <button type="button" className="match-flip-link" onClick={flipBoard}>
            ⇅ Đảo góc nhìn bàn cờ
          </button>
        </aside>
      </div>

      <div className="match-mobile-actions" role="group" aria-label="Thao tác trận đấu">
        <button
          type="button"
          className="match-mob-btn"
          disabled={!canOfferDraw}
          onClick={() => void offerDraw()}
        >
          {drawLabel}
        </button>
        <button
          type="button"
          className="match-mob-btn is-danger"
          disabled={!canResign}
          onClick={() => setConfirmResign(true)}
        >
          Xin thua
        </button>
        <button type="button" className="match-mob-btn" onClick={flipBoard}>
          Đảo góc nhìn
        </button>
      </div>

      <Dialog
        // Not over the resign dialog; a stray tap outside or Esc must not decline (only the buttons).
        open={incomingOffer !== null && !confirmResign}
        dismissible={false}
        onClose={() => {}}
        icon="½"
        title="Đối thủ đề nghị hòa"
        description="Nếu bạn đồng ý, ván đấu kết thúc với kết quả hòa. Từ chối thì ván đấu tiếp tục."
        footer={
          incomingOffer && (
            <>
              <Button
                type="button"
                variant="secondary"
                className="dialog-cancel-btn"
                data-autofocus
                disabled={drawBusy}
                onClick={() => void answerDraw(incomingOffer.offerId, 'DECLINE')}
              >
                Từ chối
              </Button>
              <Button
                type="button"
                variant="primary"
                loading={drawBusy}
                disabled={drawBusy}
                onClick={() => void answerDraw(incomingOffer.offerId, 'ACCEPT')}
              >
                Đồng ý hòa
              </Button>
            </>
          )
        }
      />

      <Dialog
        // Closes by itself when the match ends some other way (opponent resigned, flag fell).
        open={confirmResign && canResign}
        onClose={() => {
          if (!resigning) setConfirmResign(false);
        }}
        icon="⚠"
        title="Xác nhận đầu hàng"
        description="Bạn có chắc chắn muốn đầu hàng? Ván đấu sẽ kết thúc ngay và bạn bị tính là thua. Không thể hoàn tác quyết định này."
        footer={
          <>
            <Button
              type="button"
              variant="secondary"
              className="dialog-cancel-btn"
              data-autofocus
              disabled={resigning}
              onClick={() => setConfirmResign(false)}
            >
              Hủy
            </Button>
            <Button
              type="button"
              variant="primary"
              loading={resigning}
              disabled={resigning}
              onClick={() => void resign()}
            >
              Đầu hàng
            </Button>
          </>
        }
      />
    </div>
  );
}
