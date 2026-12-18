import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { RankedGateway } from './ranked.gateway';
import { RankedScheduler } from './ranked.scheduler';
import { ClockModule } from '../clock/clock.module';
import { RankedMatch } from './ranked.match';
import { RANKED_MATCH_CONSUMER, RankedService } from './ranked.service';

@Module({
  imports: [AuthModule, ClockModule],
  providers: [
    RankedMatch,
    { provide: RANKED_MATCH_CONSUMER, useExisting: RankedMatch },
    RankedService,
    RankedGateway,
    RankedScheduler,
  ],
  exports: [RankedService],
})
export class RankedModule {}
