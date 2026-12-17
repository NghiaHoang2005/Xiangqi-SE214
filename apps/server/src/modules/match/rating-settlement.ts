import type { Match, Prisma, RatingSettlement, Side } from '@prisma/client';
import { calculateEloSettlement, type RatingUpdatedPayload } from '@xiangqi/shared';
import { StructuredLogger } from '../../common/structured-logger';

const logger = new StructuredLogger('RatingSettlement');

/**
 * Settlement runs inside the transaction that ends the match, so throwing here would roll
 * the ending back and leave the match IN_PROGRESS forever. An unrateable match (an account
 * was deleted and its id set to NULL) still ends; only the Elo update is skipped.
 */
function skipSettlement(matchId: string): undefined {
  logger.warn('RATING_SETTLEMENT_SKIPPED', {
    matchId,
    reasonCode: 'RATING_SETTLEMENT_SKIPPED',
  });
  return undefined;
}

export function ratingPayload(row: RatingSettlement): RatingUpdatedPayload {
  return {
    matchId: row.matchId,
    settledAt: row.settledAt.toISOString(),
    players: {
      RED: {
        accountId: row.redAccountId,
        ratingBefore: row.redBefore,
        ratingAfter: row.redAfter,
        delta: row.redAfter - row.redBefore,
      },
      BLACK: {
        accountId: row.blackAccountId,
        ratingBefore: row.blackBefore,
        ratingAfter: row.blackAfter,
        delta: row.blackAfter - row.blackBefore,
      },
    },
  };
}

/** Called inside finalization with the match row already locked. */
export async function settleRankedMatch(
  tx: Prisma.TransactionClient,
  match: Match,
  winner: Side | null,
  settledAt: Date,
): Promise<RatingUpdatedPayload | undefined> {
  if (match.mode !== 'PVP_RANKED') return undefined;
  const { matchId, redAccountId, blackAccountId } = match;
  if (!redAccountId || !blackAccountId || redAccountId === blackAccountId) {
    return skipSettlement(matchId);
  }
  const existing = await tx.ratingSettlement.findUnique({ where: { matchId } });
  if (existing) return undefined;

  // The same account may finish two matches concurrently. Lock both accounts in UUID order.
  const accounts = await tx.$queryRaw<Array<{ accountId: string; elo: number }>>`
    SELECT account_id AS "accountId", elo FROM account
    WHERE account_id IN (${redAccountId}::uuid, ${blackAccountId}::uuid)
    ORDER BY account_id FOR UPDATE
  `;
  const red = accounts.find((account) => account.accountId === redAccountId);
  const black = accounts.find((account) => account.accountId === blackAccountId);
  if (!red || !black) return skipSettlement(matchId);
  const changes = calculateEloSettlement(red.elo, black.elo, winner);
  const settlement = await tx.ratingSettlement.create({
    data: {
      matchId,
      redAccountId,
      blackAccountId,
      winner,
      settledAt,
      redBefore: red.elo,
      redAfter: changes.RED.ratingAfter,
      blackBefore: black.elo,
      blackAfter: changes.BLACK.ratingAfter,
    },
  });
  for (const side of ['RED', 'BLACK'] as const) {
    const accountId = side === 'RED' ? redAccountId : blackAccountId;
    const { ratingAfter, delta } = changes[side];
    const counter =
      winner === null ? 'rankedDraws' : winner === side ? 'rankedWins' : 'rankedLosses';
    const resultCounter =
      counter === 'rankedDraws'
        ? { rankedDraws: { increment: 1 } }
        : counter === 'rankedWins'
          ? { rankedWins: { increment: 1 } }
          : { rankedLosses: { increment: 1 } };
    await tx.account.update({
      where: { accountId },
      data: { elo: ratingAfter, ...(delta ? { eloAchievedAt: settledAt } : {}), ...resultCounter },
    });
  }
  return ratingPayload(settlement);
}
