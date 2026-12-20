import type { Match, RatingSettlement } from '@prisma/client';
import { ACCESS_COOKIE, accountCookie, type AccountTokens } from '../auth/account-tokens';
import { readGuestSessionToken, type GuestSessionService } from '../auth/guest-session.service';

export interface MatchViewer {
  accountId: string | null;
  guestId: string | null;
}

export async function matchViewer(
  cookies: string | undefined,
  sessions: GuestSessionService,
  tokens: AccountTokens,
): Promise<MatchViewer> {
  const accountId = tokens.verify(accountCookie(cookies, ACCESS_COOKIE));
  const token = readGuestSessionToken(cookies);
  const guest = accountId ? await sessions.authenticate(token) : await sessions.require(token);
  return { accountId, guestId: guest?.guestId ?? null };
}

export function viewerSide(
  viewer: MatchViewer,
  match: Pick<Match, 'mode' | 'redAccountId' | 'blackAccountId' | 'redGuestId' | 'blackGuestId'>,
) {
  const ranked = match.mode === 'PVP_RANKED';
  const id = ranked ? viewer.accountId : viewer.guestId;
  if (!id) return null;
  if (id === (ranked ? match.redAccountId : match.redGuestId)) return 'RED';
  if (id === (ranked ? match.blackAccountId : match.blackGuestId)) return 'BLACK';
  return null;
}

export const playerNames = {
  redGuest: { select: { nickname: true } },
  blackGuest: { select: { nickname: true } },
  redAccount: { select: { nickname: true } },
  blackAccount: { select: { nickname: true } },
} as const;

/** Use the recorded Elo at match time, including for accounts that have since played again. */
export function playerRating(settlement: RatingSettlement | null, side: 'RED' | 'BLACK') {
  if (!settlement) return { rating: null, eloDelta: null };
  const rating = side === 'RED' ? settlement.redBefore : settlement.blackBefore;
  const after = side === 'RED' ? settlement.redAfter : settlement.blackAfter;
  return { rating, eloDelta: after - rating };
}
