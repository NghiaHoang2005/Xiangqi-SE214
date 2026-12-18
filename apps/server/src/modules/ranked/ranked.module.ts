import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { RankedGateway } from './ranked.gateway';
import { RankedScheduler } from './ranked.scheduler';
import { RankedService } from './ranked.service';

@Module({
  imports: [AuthModule],
  providers: [RankedService, RankedGateway, RankedScheduler],
  exports: [RankedService],
})
export class RankedModule {}
