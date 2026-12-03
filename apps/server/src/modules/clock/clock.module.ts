import { Module } from '@nestjs/common';
import { ClockService } from './clock.service';
import { ClockScheduler } from './clock.scheduler';

/** Server-side game clock and timeouts (US-23). */
@Module({ providers: [ClockService, ClockScheduler], exports: [ClockService, ClockScheduler] })
export class ClockModule {}
