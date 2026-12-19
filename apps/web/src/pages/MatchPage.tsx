import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  ErrorCode,
  isMoveRejection,
  MOVE_REJECTION_CODES,
  squareToIndex,
  type AIErrorPayload,
  type AIThinkingPayload,
  type ConnectionStatePayload,
  type DrawAnswer,
  type DrawOfferPayload,
  type GameEndedPayload,
  type GameMode,
  type JoinMatchResult,
  type MatchFoundPayload,
  type MatchSnapshot,
  type MoveAcceptedPayload,
  type PlayerRatingChange,
  type RatingUpdatedPayload,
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
  applySnapshot,
  isAiTurn,
  missingPieces,
  sideOf,
  type MatchState,
} from '../match/matchState';
import { Button, Dialog, useOptionalToast, type ToastItem } from '../components/ui';
import { AiErrorCard } from '../components/match/AiErrorCard';
import { ConnectionBanner } from '../components/match/ConnectionBanner';
import { PlayerPanel, type CapturedPiece } from '../components/match/PlayerPanel';
import { ResultDialog } from '../components/match/ResultDialog';
import { describeResult } from '../match/matchResult';
import { rankedEntryOf, type SeatHint } from '../match/rankedEntry';
import { TurnStatusBar } from '../components/match/TurnStatusBar';
import { ApiRequestError } from '../lib/errors';
import { paths } from '../routes';
import { ErrorNotice } from '../components/ui/ErrorNotice';
import { ERROR_VIEWS, errorCodeOf, errorView, type ErrorView } from '../lib/errorMessages';
import { getServices } from '../services';
import { retryConnection, withSession } from '../session/bootstrap';
import { useAccountStore } from '../stores/account';
import { useConnectionStore } from '../stores/connection';
import { useSessionStore } from '../stores/session';

type MatchFailure = ErrorView;

const unreadableState = (): MatchFailure => ({
  message: 'Không đọc được trạng thái ván đấu. Vui lòng thử lại.',
  action: 'retry',
});

const RESYNC_RETRY_MS = 3_000;

function matchFailure(err: unknown): MatchFailure {
  return errorView(
    err,
    { message: 'Không tải được ván đấu. Vui lòng thử lại.', action: 'retry' },
    {
      [ErrorCode.NOT_FOUND]: { message: 'Không tìm thấy ván đấu.', action: 'home' },
      [ErrorCode.ACCESS_DENIED]: {
        message: 'Bạn không phải người chơi của ván đấu này.',
        action: 'home',
      },
      [ErrorCode.RECONNECT_DENIED]: {
        message: 'Đã quá thời gian kết nối lại, bạn không thể quay lại ván đấu này.',
        action: 'home',
      },
    },
  );
}

const MOVE_NOT_RECORDED = 'Nước đi không được ghi nhận';

function moveFailureToast(err: unknown): Omit<ToastItem, 'id'> {
  const code = errorCodeOf(err);
  const rejected =
    code && (MOVE_REJECTION_CODES as readonly string[]).includes(code) && ERROR_VIEWS[code].message;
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
  const code = errorCodeOf(err);
  const message =
    code === ErrorCode.DRAW_OFFER_PENDING || code === ErrorCode.GAME_FINISHED
      ? ERROR_VIEWS[code].message
      : code === ErrorCode.STALE_STATE
        ? 'Bàn cờ vừa có nước đi mới. Hãy mời hòa lại nếu bạn vẫn muốn.'
        : code === ErrorCode.NOT_FOUND
          ? 'Lời mời hòa không còn hiệu lực.'
          : 'Không gửi được. Vui lòng kiểm tra kết nối rồi thử lại.';
  return { title: 'Cầu hòa chưa thực hiện được', message, variant: 'error' };
}

function resignFailureToast(err: unknown): Omit<ToastItem, 'id'> {
  const code = errorCodeOf(err);
  if (code === ErrorCode.GAME_FINISHED) {
    return {
      title: 'Không thể đầu hàng',
      message: 'Ván đấu đã kết thúc trước đó.',
      variant: 'error',
    };
  }
  if (code === ErrorCode.STALE_STATE) {
    return {
      title: 'Bàn cờ vừa thay đổi',
      message: 'Đối thủ vừa đi một nước. Bấm Đầu hàng lần nữa nếu bạn vẫn muốn đầu hàng.',
      variant: 'warning',
    };
  }
  return {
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

function matchFoundMessage({ mySide, opponent }: MatchFoundPayload): string {
  const seat = mySide ? `Bạn chơi ${SIDE_NAME[mySide]}. ` : '';
  const rival = opponent
    ? `Đối thủ: ${opponent.nickname ?? 'Kỳ thủ ẩn danh'} (${opponent.elo} Elo).`
    : 'Ván đấu bắt đầu.';
  return seat + rival;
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
  const matchFound = rankedEntryOf(useLocation().state, matchId);
  const [joinedSeat, setJoinedSeat] = useState<SeatHint | null>(null);
  const seatHint = joinedSeat?.matchId === matchId ? joinedSeat.side : matchFound?.mySide;
  const ownSide = useCallback(
    (state: MatchState) => (seatHint === undefined ? sideOf(state, guestId) : seatHint),
    [seatHint, guestId],
  );
  const connectionStatus = useConnectionStore((s) => s.status);
  const connected = connectionStatus === 'connected';

  const [match, setMatch] = useState<MatchState | null>(null);
  const matchRef = useRef<MatchState | null>(null);
  // Events that beat the first JoinMatch Ack; applied on top of the snapshot.
  const earlyMovesRef = useRef<MoveAcceptedPayload[]>([]);
  const earlyEndRef = useRef<GameEndedPayload | null>(null);
  const [failure, setFailure] = useState<MatchFailure | null>(null);
  const [syncRound, setSyncRound] = useState(0);
  // Shown only while the server is still at `version`; any newer state supersedes it.
  const [pending, setPending] = useState<{ move: LocalMove; version: number } | null>(null);
  const [flipped, setFlipped] = useState(false);
  const [resultOpen, setResultOpen] = useState(true);
  const [selectedSquare, setSelectedSquare] = useState<Square | null>(null);
  const [reconnectDeadlines, setReconnectDeadlines] = useState<Partial<Record<Side, string>>>({});
  // The open draw offer of this match (UC-09); null when none is open.
  const [drawOffer, setDrawOffer] = useState<DrawOfferPayload | null>(null);
  const [drawBusy, setDrawBusy] = useState(false);
  const [confirmResign, setConfirmResign] = useState(false);
  const [resigning, setResigning] = useState(false);
  // UC-07: each is shown only while the match is still at its `version`.
  const [aiThinking, setAiThinking] = useState<AIThinkingPayload | null>(null);
  const [aiError, setAiError] = useState<AIErrorPayload | null>(null);
  // `${kind}:${version}` of the AI error card the player closed.
  const [dismissedAiError, setDismissedAiError] = useState<string | null>(null);
  // Ranked only (UC-19, SCRUM-215): settled Elo changes per side.
  const [ratingChanges, setRatingChanges] = useState<Record<Side, PlayerRatingChange> | null>(null);
  const eloUpdatedRef = useRef(false);

  const commit = useCallback((next: MatchState) => {
    matchRef.current = next;
    setMatch(next);
  }, []);

  const resync = useCallback(() => setSyncRound((n) => n + 1), []);

  const acceptMove = useCallback(
    (move: MoveAcceptedPayload) => {
      const current = matchRef.current;
      if (!current || current.matchId !== move.matchId) {
        earlyMovesRef.current.push(move);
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
      const mine = matchRef.current && ownSide(matchRef.current) === offer.offeredBy;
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
    [ownSide, toast],
  );

  const acceptSnapshot = useCallback(
    (snapshot: MatchSnapshot | JoinMatchResult) => {
      const update = applySnapshot(matchRef.current, snapshot);
      if (update.kind === 'unreadable') {
        setFailure(unreadableState());
        return;
      }
      commit(update.state);
      setFailure(null);
      if (update.kind === 'kept') return;
      setDrawOffer(snapshot.drawOffer?.status === 'OPEN' ? snapshot.drawOffer : null);
      // applyMoveAccepted drops those at or below the snapshot version.
      const earlyMoves = earlyMovesRef.current.sort((a, b) => a.version - b.version);
      const earlyEnd = earlyEndRef.current;
      earlyMovesRef.current = [];
      earlyEndRef.current = null;
      earlyMoves.forEach(acceptMove);
      if (earlyEnd) acceptGameEnded(earlyEnd);
    },
    [commit, acceptMove, acceptGameEnded],
  );

  const acceptConnectionState = useCallback(
    (state: ConnectionStatePayload) => {
      const { side, policyDeadline } = state;
      setReconnectDeadlines((prev) => {
        const next = { ...prev };
        if (policyDeadline) next[side] = policyDeadline;
        else delete next[side];
        return next;
      });
      const current = matchRef.current;
      const seat = current ? ownSide(current) : null;
      // The server sends CONNECTED only on a real transition.
      if (state.connectionState === 'CONNECTED' && seat && side === otherSide(seat)) {
        toast?.show({
          title: 'Đối thủ đã kết nối lại',
          message: 'Ván đấu tiếp tục.',
          variant: 'success',
        });
      }
    },
    [toast, ownSide],
  );

  const acceptAiThinking = useCallback((event: AIThinkingPayload) => {
    setAiThinking(event);
    setAiError(null);
  }, []);

  const acceptAiError = useCallback(
    (event: AIErrorPayload) => {
      setAiError(event);
      setAiThinking(null);
      // Not retryable: the server keeps `ai.stopped` from now on; mirror it so the card and the
      // seat stay in the stopped state until the next snapshot carries it.
      const current = matchRef.current;
      if (!event.retryable && current?.ai && event.version >= current.version) {
        commit({ ...current, ai: { ...current.ai, stopped: true } });
      }
    },
    [commit],
  );

  const acceptRatingUpdated = useCallback(
    (event: RatingUpdatedPayload) => {
      if (event.matchId !== matchId) return;
      setRatingChanges(event.players);
      if (eloUpdatedRef.current) return;
      const current = matchRef.current;
      const seat = current ? ownSide(current) : null;
      const account = useAccountStore.getState().account;
      if (seat && account) {
        eloUpdatedRef.current = true;
        useAccountStore.getState().setAccount({ ...account, elo: event.players[seat].ratingAfter });
      }
    },
    [matchId, ownSide],
  );

  // ConnectionState events missed while offline are not replayed, so a deadline kept from
  // before could outlive the opponent's return. Cleared on the own loss, not on every
  // JoinMatch: a resync while still connected (NFR-06) misses no event.
  useEffect(() => {
    if (!connected) setReconnectDeadlines({});
  }, [connected]);

  // Subscribed before JoinMatch is sent so no move between the two is lost.
  useEffect(() => {
    if (!sessionReady || !connected) return;
    const service = getServices().match;
    const offMove = service.onMoveAccepted(matchId, acceptMove);
    const offEnd = service.onGameEnded(matchId, acceptGameEnded);
    const offConnection = service.onConnectionState(matchId, acceptConnectionState);
    const offDraw = service.onDrawOffer(matchId, acceptDrawOffer);
    const offAiThinking = service.onAIThinking(matchId, acceptAiThinking);
    const offAiError = service.onAIError(matchId, acceptAiError);
    const offRating = service.onRatingUpdated(matchId, acceptRatingUpdated);
    return () => {
      offMove();
      offEnd();
      offConnection();
      offDraw();
      offAiThinking();
      offAiError();
      offRating();
    };
  }, [
    matchId,
    sessionReady,
    connected,
    acceptMove,
    acceptGameEnded,
    acceptConnectionState,
    acceptDrawOffer,
    acceptAiThinking,
    acceptAiError,
    acceptRatingUpdated,
  ]);

  // Socket.IO forgets room membership on reconnect, so JoinMatch is re-sent each time
  // `connected` turns true (docs/api-contract.md §6), and after a hash mismatch (NFR-06).
  useEffect(() => {
    if (!sessionReady || !connected) return;
    let active = true;
    const current = matchRef.current;
    // Catch-up history starts after the moves held locally (US-29); a first load asks for all.
    const afterPly = current?.matchId === matchId ? current.history.length : undefined;
    withSession(() => getServices().match.joinMatch(matchId, afterPly))
      .then((result) => {
        if (!active) return;
        if (result.mode === 'PVP_RANKED') setJoinedSeat({ matchId, side: result.mySide ?? null });
        acceptSnapshot(result);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setFailure(matchFailure(err));
      });
    return () => {
      active = false;
    };
  }, [matchId, sessionReady, connected, syncRound, acceptSnapshot]);

  const hasMatch = match !== null;
  // Until JoinMatch succeeds the socket is not back in the match room, so no live move arrives.
  useEffect(() => {
    if (!hasMatch || !connected || failure?.action !== 'retry') return;
    const timer = setTimeout(resync, RESYNC_RETRY_MS);
    return () => clearTimeout(timer);
  }, [hasMatch, connected, failure, resync]);

  const announcedMatchRef = useRef<string | null>(null);
  useEffect(() => {
    if (!matchFound || announcedMatchRef.current === matchFound.matchId) return;
    announcedMatchRef.current = matchFound.matchId;
    toast?.show({
      title: 'Đã tìm thấy đối thủ',
      message: matchFoundMessage(matchFound),
      variant: 'success',
    });
  }, [matchFound, toast]);

  const mySide = match ? ownSide(match) : null;
  const viewSide = mySide ?? 'RED';
  const bottomSide = flipped ? otherSide(viewSide) : viewSide;
  const submitting = pending !== null;
  const pendingMove = pending && pending.version === match?.version ? pending.move : null;
  const position = pendingMove?.position ?? match?.position;
  const board = position?.board;
  const turn = position?.turn ?? 'RED';
  const seatLost = failure !== null && failure.action !== 'retry';
  // Moves sent offline or on an unsynced board would only fail; wait for the next snapshot.
  const canMove =
    match !== null &&
    match.status === 'IN_PROGRESS' &&
    connected &&
    failure === null &&
    !submitting &&
    mySide === turn;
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
      // The offer was for an older position; load the new one before the player tries again.
      if (errorCodeOf(err) === ErrorCode.STALE_STATE) resync();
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
      setConfirmResign(false);
    } catch (err: unknown) {
      toast?.show(resignFailureToast(err));
      resync();
      // UC-10: a STALE_STATE resigned nothing; the dialog stays so the player confirms again on
      // the new board. It still closes by itself if the resync shows the match has ended.
      if (errorCodeOf(err) !== ErrorCode.STALE_STATE) setConfirmResign(false);
    } finally {
      setResigning(false);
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

  // The server starts a new search when JoinMatch finds the AI to move (contract, AI turn).
  const retryAi = () => {
    setAiError(null);
    resync();
  };

  if (!match || seatLost) {
    return (
      <section className="page room-join" aria-busy={failure ? undefined : 'true'}>
        <h1>Bàn đấu</h1>
        {failure ? (
          <>
            <ErrorNotice
              error={failure}
              onAction={(action) => {
                if (action === 'newRoom') return navigate(paths.createRoom);
                if (action !== 'retry') return navigate(paths.home);
                setFailure(null);
                resync();
              }}
            />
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

  // Server turn governs banners, clocks, and check state until MoveAccepted updates them.
  const serverTurn = match.position.turn;
  const isLive = match.status === 'IN_PROGRESS';
  const inCheck = match.checkState === 'CHECK' || match.checkState === 'CHECKMATE';
  const aiTurn = isAiTurn(match);
  // Stopped comes from the snapshot too, so a reload after a fatal AIError still shows it.
  const aiStopped = aiTurn && match.ai?.stopped === true;
  const aiFailed = aiTurn && aiError?.version === match.version;
  const aiErrorKind = aiStopped ? 'stopped' : aiFailed ? 'retry' : null;
  const aiErrorKey = aiErrorKind && `${aiErrorKind}:${match.version}`;
  const aiRetrying = aiThinking?.version === match.version && aiThinking.attempt === 2;
  const aiBusy = aiTurn && !aiErrorKind;
  const aiStatusText = aiStopped
    ? 'Máy đã ngừng'
    : aiFailed
      ? 'Máy chưa trả lời'
      : aiRetrying
        ? 'Máy đang thử lại…'
        : 'Máy đang nghĩ…';

  const renderSeat = (side: Side) => {
    const isSelf = side === mySide;
    const captured: CapturedPiece[] = missingPieces(shownBoard, otherSide(side)).map((piece) => ({
      label: PIECE_CHARACTERS[piece.side][piece.type],
      side: piece.side,
    }));
    return (
      <PlayerPanel
        name={
          match.players[side].nickname ??
          (isSelf ? 'Bạn' : match.ai?.side === side ? 'Máy' : SEAT_FALLBACK_NAME[side])
        }
        side={side}
        isSelf={isSelf}
        // The server turn, like the running clock: a pending move has not passed the turn yet.
        isCurrentTurn={isLive && serverTurn === side}
        turnLabel={aiTurn && match.ai?.side === side ? aiStatusText : undefined}
        clockText={formatClock(clocks[side === 'RED' ? 'redMs' : 'blackMs'])}
        inCheck={inCheck && serverTurn === side}
        capturedPieces={captured}
      />
    );
  };

  const finished = match.status === 'FINISHED';
  const resultView = finished && match.result ? describeResult(match.result, mySide) : null;
  const myRatingChange =
    match.mode === 'PVP_RANKED' && mySide
      ? (ratingChanges?.[mySide] ?? match.ratingChanges?.[mySide] ?? null)
      : null;

  const opponentDeadline =
    isLive && mySide ? (reconnectDeadlines[otherSide(mySide)] ?? null) : null;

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
        currentTurn={serverTurn}
        isLive={isLive}
        isSelfTurn={mySide !== null ? serverTurn === mySide : undefined}
        checkState={match.checkState}
        onFlipBoard={flipBoard}
      />

      <ConnectionBanner
        status={connectionStatus}
        opponentDeadline={opponentDeadline}
        onReconnect={retryConnection}
      />

      {failure && (
        <p className="match-sync-alert" role="alert">
          Chưa đồng bộ được ván đấu với máy chủ. Đang thử lại…
        </p>
      )}

      {aiErrorKey && dismissedAiError !== aiErrorKey && (
        <AiErrorCard
          retryable={aiErrorKind === 'retry'}
          retryDisabled={!connected}
          onRetry={retryAi}
          onClose={() => setDismissedAiError(aiErrorKey)}
        />
      )}

      <div className="match-layout">
        <div
          className={`match-board-card ${finished ? 'is-locked' : ''} ${aiBusy ? 'is-ai-turn' : ''}`.trim()}
          data-locked={finished ? 'true' : undefined}
          aria-busy={aiBusy ? 'true' : undefined}
        >
          {renderSeat(otherSide(bottomSide))}
          <XiangqiBoard
            board={shownBoard}
            orientation={bottomSide}
            turn={pendingMove ? turn : serverTurn}
            inCheck={inCheck && !pendingMove}
            selectedSquare={effectiveSelectedSquare}
            legalMoves={legalMoves}
            lastMove={shownLastMove}
            animateLastMove={pendingMove !== null || match.lastMoveIsLive}
            // A finished match locks the board: pieces stop being buttons (FR-19, UC-13).
            onSquareClick={finished ? undefined : handleSquareClick}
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
                Lượt hiện tại: <strong>{SIDE_NAME[serverTurn]}</strong>
              </span>
              <span role="status" aria-live="polite">
                {match.status === 'FINISHED' ? (
                  <strong>Ván đấu đã kết thúc</strong>
                ) : submitting ? (
                  'Đang gửi nước đi…'
                ) : aiBusy ? (
                  <strong>{aiStatusText}</strong>
                ) : (
                  inCheck && <strong>{SIDE_NAME[serverTurn]} đang bị chiếu</strong>
                )}
              </span>
            </div>
            <p className="sr-only" aria-live="polite">
              {lastMoveAnnouncement(match)}
            </p>
          </section>

          {resultView && (
            <section className="match-side-card match-result-card" aria-label="Kết quả ván đấu">
              <h2 className="match-side-title">{resultView.title}</h2>
              <p className="match-side-desc">{resultView.reason}</p>
              {myRatingChange && (
                <p className="result-side-elo">
                  Elo mới: <strong>{myRatingChange.ratingAfter}</strong> (
                  {myRatingChange.delta > 0 ? `+${myRatingChange.delta}` : myRatingChange.delta}{' '}
                  Elo)
                </p>
              )}
              <p className="muted match-side-empty">Bàn cờ đã khóa.</p>
              <Button
                variant="secondary"
                size="md"
                className="match-action-btn"
                onClick={() => setResultOpen(true)}
              >
                Xem kết quả
              </Button>
            </section>
          )}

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
        {resultView && (
          <button type="button" className="match-mob-btn" onClick={() => setResultOpen(true)}>
            Xem kết quả
          </button>
        )}
      </div>

      {finished && match.result && (
        <ResultDialog
          open={resultOpen}
          result={match.result}
          mySide={mySide}
          ratingChange={myRatingChange}
          onClose={() => setResultOpen(false)}
          onHome={() => navigate(paths.home)}
        />
      )}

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
