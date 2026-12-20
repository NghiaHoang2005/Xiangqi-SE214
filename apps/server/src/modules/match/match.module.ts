import { Module } from '@nestjs/common';
import { LeaderboardController } from './leaderboard.controller';
import { LeaderboardRepository } from './leaderboard.repository';
import { LeaderboardService } from './leaderboard.service';
import { MatchRepository } from './match.repository';
import { MatchService } from './match.service';
import { ClockModule } from '../clock/clock.module';
import { AuthModule } from '../auth/auth.module';
import { HistoryController } from './history.controller';
import { ReplayController } from './replay.controller';
import { AiModule } from '../ai/ai.module';

/** Match lifecycle: SubmitMove validation and commit, sync, result (US-20..US-22, US-25). */
@Module({
  imports: [ClockModule, AuthModule, AiModule],
  controllers: [LeaderboardController, HistoryController, ReplayController],
  providers: [MatchRepository, MatchService, LeaderboardRepository, LeaderboardService],
  exports: [MatchRepository, MatchService],
})
export class MatchModule {}
