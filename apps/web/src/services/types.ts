import type {
  AIErrorPayload,
  AIThinkingPayload,
  CancelRankedQueueResult,
  ConnectionStatePayload,
  CreateAIMatchRequest,
  CreateAIMatchResult,
  DrawAnswer,
  DrawOfferPayload,
  CreateRoomRequest,
  GameEndedPayload,
  GuestSessionView,
  JoinMatchResult,
  MatchFoundPayload,
  MatchStartedPayload,
  MoveAcceptedPayload,
  RatingUpdatedPayload,
  RankedTicketView,
  ResignRequest,
  RoomView,
  SubmitMoveRequest,
} from '@xiangqi/shared';

// Every method rejects with ApiRequestError on failure, never a bare Error.

export interface GuestSession extends GuestSessionView {
  /** True when this call created the session (HTTP 201), false when it reused one (200). */
  isNew: boolean;
}

export interface SessionService {
  bootstrap(): Promise<GuestSession>;
  /** An empty string clears the nickname. */
  setNickname(nickname: string): Promise<GuestSession>;
}

export type CreateRoomInput = Omit<CreateRoomRequest, 'requestId'>;

export type JoinRoomTarget = { roomId: string } | { joinCode: string };

export interface RoomService {
  createRoom(input: CreateRoomInput): Promise<RoomView>;
  /** Re-joining returns the seat the guest already holds (A1). */
  joinRoom(target: JoinRoomTarget): Promise<RoomView>;
  /** Host only. Afterwards the link and code answer ROOM_EXPIRED. */
  closeRoom(roomId: string): Promise<RoomView>;
  onRoomUpdated(roomId: string, listener: (room: RoomView) => void): () => void;
  onMatchStarted(roomId: string, listener: (event: MatchStartedPayload) => void): () => void;
}

export type CreateAIMatchInput = Omit<CreateAIMatchRequest, 'requestId'>;
export type SubmitMoveInput = Omit<SubmitMoveRequest, 'requestId'>;
export type ResignInput = Omit<ResignRequest, 'requestId'>;

export interface MatchService {
  /** UC-05: creates a PVE match; if human chooses BLACK, AI RED commits its first move first. */
  createAIMatch(input: CreateAIMatchInput): Promise<CreateAIMatchResult>;
  /** afterPly: last committed ply held locally; history then holds only the later moves. */
  joinMatch(matchId: string, afterPly?: number): Promise<JoinMatchResult>;
  submitMove(input: SubmitMoveInput): Promise<MoveAcceptedPayload>;
  /** UC-09: PVP only; resolves with the open offer. */
  offerDraw(matchId: string, version: number): Promise<DrawOfferPayload>;
  answerDraw(matchId: string, offerId: string, action: DrawAnswer): Promise<DrawOfferPayload>;
  onDrawOffer(matchId: string, listener: (offer: DrawOfferPayload) => void): () => void;
  /** UC-10: call only after the player confirmed; resolves with the committed result. */
  resign(input: ResignInput): Promise<GameEndedPayload>;
  onMoveAccepted(matchId: string, listener: (move: MoveAcceptedPayload) => void): () => void;
  onGameEnded(matchId: string, listener: (end: GameEndedPayload) => void): () => void;
  onConnectionState(matchId: string, listener: (state: ConnectionStatePayload) => void): () => void;
  /** UC-07, PVE only. */
  onAIThinking(matchId: string, listener: (event: AIThinkingPayload) => void): () => void;
  onAIError(matchId: string, listener: (event: AIErrorPayload) => void): () => void;
  /** UC-19, PVP_RANKED only: emitted once when Elo settlement commits. */
  onRatingUpdated(matchId: string, listener: (event: RatingUpdatedPayload) => void): () => void;
}

export interface RankedService {
  /** UC-18: joins the 10+5 ranked queue (signed-in account required). */
  joinQueue(): Promise<RankedTicketView>;
  /** UC-18 A2: cancels the active queue ticket without creating a match. */
  cancelQueue(ticketId?: string): Promise<CancelRankedQueueResult>;
  onMatchFound(listener: (event: MatchFoundPayload) => void): () => void;
}

export interface Services {
  readonly kind: 'mock' | 'real';
  session: SessionService;
  room: RoomService;
  match: MatchService;
  ranked: RankedService;
  /**
   * Call only after the guest session exists: the socket handshake needs its cookie.
   * Resolves true once connected, false on timeout.
   */
  connect(): Promise<boolean>;
}
