import {
  ClientEvent,
  normalizeJoinCode,
  ServerEvent,
  type ClientEventContracts,
  type CreateGuestSessionRequest,
  type GuestSessionView,
  type ServerEventPayloads,
  type UpdateNicknameRequest,
} from '@xiangqi/shared';
import { apiRequest } from '../../lib/api';
import { ApiRequestError } from '../../lib/errors';
import { connectSocket, emitWithAck, getSocket } from '../../lib/socket';
import type {
  GuestSession,
  MatchService,
  RankedService,
  RoomService,
  Services,
  SessionService,
} from '../types';

type ContractEvent = keyof ClientEventContracts;

// Plain Omit would merge JoinRoomRequest's { roomId } | { joinCode } union.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

async function request<E extends ContractEvent>(
  event: E,
  payload: DistributiveOmit<ClientEventContracts[E]['request'], 'requestId'>,
): Promise<ClientEventContracts[E]['ack']> {
  const ack = await emitWithAck<ClientEventContracts[E]['ack']>(event, { ...payload });
  if (ack.ok) return ack.data;
  throw new ApiRequestError(ack.error);
}

type ScopeKey = 'roomId' | 'matchId';

type EventScopedBy<K extends ScopeKey> = {
  [E in keyof ServerEventPayloads]: ServerEventPayloads[E] extends Record<K, string> ? E : never;
}[keyof ServerEventPayloads];

function onScopedEvent<K extends ScopeKey, E extends EventScopedBy<K>>(
  key: K,
  event: E,
  id: string,
  listener: (payload: ServerEventPayloads[E]) => void,
): () => void {
  const socket = getSocket();
  const handler = (payload: ServerEventPayloads[E]) => {
    if ((payload as Record<K, string>)[key] === id) listener(payload);
  };
  socket.on(event as string, handler);
  return () => {
    socket.off(event as string, handler);
  };
}

async function sessionCall(path: string, method: string, body: unknown): Promise<GuestSession> {
  const { status, data } = await apiRequest<GuestSessionView>(path, {
    method,
    body: JSON.stringify(body),
  });
  return { ...data, isNew: status === 201 };
}

const session: SessionService = {
  bootstrap: () => sessionCall('/guest-session', 'POST', {} satisfies CreateGuestSessionRequest),
  async setNickname(nickname) {
    const body: UpdateNicknameRequest = { nickname };
    return { ...(await sessionCall('/guest-session/me', 'PATCH', body)), isNew: false };
  },
};

const room: RoomService = {
  createRoom: (input) => request(ClientEvent.CreateRoom, input),
  joinRoom: (target) =>
    request(
      ClientEvent.JoinRoom,
      'joinCode' in target ? { joinCode: normalizeJoinCode(target.joinCode) } : target,
    ),
  closeRoom: (roomId) => request(ClientEvent.CloseRoom, { roomId }),
  onRoomUpdated: (roomId, listener) =>
    onScopedEvent('roomId', ServerEvent.RoomUpdated, roomId, listener),
  onMatchStarted: (roomId, listener) =>
    onScopedEvent('roomId', ServerEvent.MatchStarted, roomId, listener),
};

const match: MatchService = {
  createAIMatch: (input) => request(ClientEvent.CreateAIMatch, input),
  joinMatch: (matchId, afterPly) =>
    request(ClientEvent.JoinMatch, afterPly === undefined ? { matchId } : { matchId, afterPly }),
  submitMove: (input) => request(ClientEvent.SubmitMove, input),
  offerDraw: (matchId, version) => request(ClientEvent.DrawOffer, { matchId, version }),
  answerDraw: (matchId, offerId, action) =>
    request(ClientEvent.DrawResponse, { matchId, offerId, action }),
  onDrawOffer: (matchId, listener) =>
    onScopedEvent('matchId', ServerEvent.DrawOffer, matchId, listener),
  resign: (input) => request(ClientEvent.Resign, input),
  onMoveAccepted: (matchId, listener) =>
    onScopedEvent('matchId', ServerEvent.MoveAccepted, matchId, listener),
  onGameEnded: (matchId, listener) =>
    onScopedEvent('matchId', ServerEvent.GameEnded, matchId, listener),
  onConnectionState: (matchId, listener) =>
    onScopedEvent('matchId', ServerEvent.ConnectionState, matchId, listener),
  onAIThinking: (matchId, listener) =>
    onScopedEvent('matchId', ServerEvent.AIThinking, matchId, listener),
  onAIError: (matchId, listener) =>
    onScopedEvent('matchId', ServerEvent.AIError, matchId, listener),
  onRatingUpdated: (matchId, listener) =>
    onScopedEvent('matchId', ServerEvent.RatingUpdated, matchId, listener),
};

let rankedConnection: Promise<boolean> | undefined;
function reconnectRanked(): Promise<boolean> {
  if (!rankedConnection) {
    rankedConnection = connectSocket().finally(() => {
      rankedConnection = undefined;
    });
  }
  return rankedConnection;
}

const ranked: RankedService = {
  // Login/refresh may have replaced the access cookie since the guest handshake.
  joinQueue: async () => {
    await reconnectRanked();
    return request(ClientEvent.JoinRankedQueue, {});
  },
  cancelQueue: async (ticketId) => {
    await reconnectRanked();
    return request(ClientEvent.CancelRankedQueue, ticketId ? { ticketId } : {});
  },
  onMatchFound: (listener) => {
    const socket = getSocket();
    socket.on(ServerEvent.MatchFound, listener);
    return () => {
      socket.off(ServerEvent.MatchFound, listener);
    };
  },
};

export function createRealServices(): Services {
  return { kind: 'real', session, room, match, ranked, connect: connectSocket };
}
