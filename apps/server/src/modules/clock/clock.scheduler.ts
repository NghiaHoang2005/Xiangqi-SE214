import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';

/** A database sweep also recovers running matches after a process restart. */
@Injectable()
export class ClockScheduler implements OnModuleDestroy {
  private readonly logger = new Logger(ClockScheduler.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;

  start(sweep: () => Promise<void>): void {
    if (this.timer || this.stopped) return;
    const run = () => {
      if (this.running || this.stopped) return;
      this.running = Promise.resolve()
        .then(sweep)
        .catch(() => {
          this.logger.warn('Clock timeout sweep failed; retrying on the next sweep');
        })
        .finally(() => {
          this.running = undefined;
        });
    };
    this.timer = setInterval(run, 250).unref();
    run();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }
}
