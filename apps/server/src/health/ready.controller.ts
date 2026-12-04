import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ReadinessService } from './readiness.service';

/** Public operational probe; errors use the existing global ApiError filter. */
@Controller('ready')
export class ReadyController {
  constructor(private readonly readiness: ReadinessService) {}

  @Get()
  async ready() {
    if (!(await this.readiness.check())) {
      throw new ServiceUnavailableException('Service not ready');
    }
    return { status: 'ready' };
  }
}
