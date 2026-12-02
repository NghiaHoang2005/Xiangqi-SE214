import { Module } from '@nestjs/common';
import { MatchRepository } from './match.repository';
import { MatchService } from './match.service';

/** Match lifecycle: SubmitMove validation and commit, sync, result (US-20..US-22, US-25). */
@Module({ providers: [MatchRepository, MatchService], exports: [MatchRepository, MatchService] })
export class MatchModule {}
