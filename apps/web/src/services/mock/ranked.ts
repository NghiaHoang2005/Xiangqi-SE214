import { INITIAL_FEN } from '@xiangqi/rules';
import {
  eloWindowAt,
  ErrorCode,
  RANKED_TIME_CONTROL,
  type AccountView,
  type CancelRankedQueueResult,
  type MatchFoundPayload,
  type RankedTicketView,
  type Side,
} from '@xiangqi/shared';
import { useAccountStore } from '../../stores/account';
import type { RankedService } from '../types';
import type { MockBus } from './bus';
import { storeStartedMatch } from './match';
import type { MockEvent } from './room';
import type { StoredSession } from './session';
import { delay, fail, randomBase64Url, withStoredTable, type KeyValueStorage } from './util';

export const MOCK_RANKED_QUEUE_KEY = 'xq.mock.rankedQueue';

export interface StoredRankedTicket extends RankedTicketView {
  guestId: string;
  nickname: string | null;
}

type RankedQueueTable = Record<string, StoredRankedTicket>;

export function createMockRankedService(opts: {
  storage: KeyValueStorage;
  bus: MockBus<MockEvent>;
  currentGuest: () => StoredSession | null;
  currentAccount?: () => AccountView | null;
  latencyMs: number;
  now?: () => number;
}): RankedService {
  const now = opts.now ?? Date.now;
  const accountOf = opts.currentAccount ?? (() => useAccountStore.getState().account);
  const withQueue = <T>(fn: (queue: RankedQueueTable) => T) =>
    withStoredTable<RankedQueueTable, T>(opts.storage, MOCK_RANKED_QUEUE_KEY, fn);

  function requireSignedIn(): { guest: StoredSession; account: AccountView } {
    const guest = opts.currentGuest();
    const account = accountOf();
    if (!guest || !account) {
      fail(ErrorCode.ACCESS_DENIED, 'Sign in required for ranked matchmaking');
    }
    return { guest, account };
  }

  return {
    async joinQueue() {
      await delay(opts.latencyMs);
      const { guest, account } = requireSignedIn();
      const at = now();

      const outcome = await withQueue((queue) => {
        const active = Object.values(queue).find(
          (t) => t.accountId === account.accountId && t.status === 'ACTIVE',
        );
        if (active) {
          fail(ErrorCode.QUEUE_ALREADY_ACTIVE, 'Already in ranked queue');
        }

        const ticket: StoredRankedTicket = {
          ticketId: randomBase64Url(12),
          accountId: account.accountId,
          elo: account.elo,
          status: 'ACTIVE',
          queuedAt: new Date(at).toISOString(),
          windowRadius: eloWindowAt(0),
          guestId: guest.guestId,
          nickname: guest.nickname,
        };

        // Atomic match check against any waiting opponent within Elo window (BR-30, BR-31).
        const opponent = Object.values(queue).find((candidate) => {
          if (candidate.status !== 'ACTIVE' || candidate.accountId === account.accountId) {
            return false;
          }
          const elapsed = (at - Date.parse(candidate.queuedAt)) / 1000;
          const radius = Math.max(ticket.windowRadius, eloWindowAt(elapsed));
          return Math.abs(candidate.elo - ticket.elo) <= radius;
        });

        if (!opponent) {
          queue[ticket.ticketId] = ticket;
          const view: RankedTicketView = {
            ticketId: ticket.ticketId,
            accountId: ticket.accountId,
            elo: ticket.elo,
            status: ticket.status,
            queuedAt: ticket.queuedAt,
            windowRadius: ticket.windowRadius,
          };
          return { matched: false as const, view };
        }

        opponent.status = 'MATCHED';
        ticket.status = 'MATCHED';
        queue[ticket.ticketId] = ticket;

        const matchId = randomBase64Url(16);
        const redFirst = Math.random() < 0.5;
        const red = redFirst ? ticket : opponent;
        const black = redFirst ? opponent : ticket;
        const initialMs = RANKED_TIME_CONTROL.initialMinutes * 60_000;

        return {
          matched: true as const,
          view: {
            ticketId: ticket.ticketId,
            accountId: ticket.accountId,
            elo: ticket.elo,
            status: 'MATCHED' as const,
            queuedAt: ticket.queuedAt,
            windowRadius: ticket.windowRadius,
          },
          matchId,
          startedAt: new Date(at).toISOString(),
          red,
          black,
          clocks: { redMs: initialMs, blackMs: initialMs },
        };
      });

      if (outcome.matched) {
        await storeStartedMatch(opts.storage, {
          matchId: outcome.matchId,
          mode: 'PVP_RANKED',
          version: 0,
          timeControl: { ...RANKED_TIME_CONTROL },
          turn: 'RED',
          fen: INITIAL_FEN,
          players: {
            RED: { guestId: outcome.red.guestId, nickname: outcome.red.nickname },
            BLACK: { guestId: outcome.black.guestId, nickname: outcome.black.nickname },
          },
          clocks: outcome.clocks,
          startedAt: outcome.startedAt,
        });

        const notify = (
          player: StoredRankedTicket,
          other: StoredRankedTicket,
          mySide: Side,
        ): void => {
          const payload: MatchFoundPayload = {
            matchId: outcome.matchId,
            ticketId: player.ticketId,
            timeControl: { ...RANKED_TIME_CONTROL },
            mySide,
            opponent: { nickname: other.nickname, elo: other.elo },
          };
          opts.bus.publish({ type: 'MatchFound', accountId: player.accountId, payload });
        };

        notify(outcome.red, outcome.black, 'RED');
        notify(outcome.black, outcome.red, 'BLACK');
      }

      return outcome.view;
    },

    async cancelQueue(ticketId) {
      await delay(opts.latencyMs);
      const { account } = requireSignedIn();
      return withQueue((queue) => {
        const active = Object.values(queue).find(
          (t) =>
            t.accountId === account.accountId &&
            t.status === 'ACTIVE' &&
            (ticketId === undefined || t.ticketId === ticketId),
        );
        if (!active) {
          fail(ErrorCode.NOT_FOUND, 'No active ranked queue ticket');
        }
        active.status = 'CANCELLED';
        const result: CancelRankedQueueResult = {
          ticketId: active.ticketId,
          status: 'CANCELLED',
        };
        return result;
      });
    },

    onMatchFound(listener) {
      return opts.bus.subscribe((event) => {
        const account = accountOf();
        if (event.type === 'MatchFound' && account && event.accountId === account.accountId) {
          listener(event.payload);
        }
      });
    },
  };
}
