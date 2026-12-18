import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { StructuredLogger } from '../../common/structured-logger';
import { RankedService } from './ranked.service';

@Injectable()
export class RankedScheduler implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;
  constructor(private readonly ranked: RankedService) {}
  onModuleInit(): void {
    const run = () => {
      if (this.stopped || this.running) return;
      this.running = this.ranked
        .sweep()
        .catch(() => {
          new StructuredLogger('Ranked').warn('RANKED_SWEEP_FAILED', {
            reasonCode: 'RANKED_SWEEP_FAILED',
          });
        })
        .finally(() => {
          this.running = undefined;
        });
    };
    this.timer = setInterval(run, 1000).unref();
    run();
  }
  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.running;
  }
}
