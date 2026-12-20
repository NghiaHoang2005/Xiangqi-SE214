import { Controller, Get, Headers, Query } from '@nestjs/common';
import type { LeaderboardPageResponse } from '@xiangqi/shared';
import { ACCESS_COOKIE, AccountTokens, accountCookie } from '../auth/account-tokens';
import { LeaderboardService, parseLeaderboardQuery } from './leaderboard.service';

/** GET /api/leaderboard: public; a valid account access cookie also fills `me`. */
@Controller('leaderboard')
export class LeaderboardController {
  constructor(
    private readonly leaderboard: LeaderboardService,
    private readonly tokens: AccountTokens,
  ) {}

  @Get()
  async list(
    @Query() query: Record<string, unknown>,
    @Headers('cookie') cookies?: string,
  ): Promise<LeaderboardPageResponse> {
    const accountId = this.tokens.verify(accountCookie(cookies, ACCESS_COOKIE));
    return this.leaderboard.page(parseLeaderboardQuery(query), accountId);
  }
}
