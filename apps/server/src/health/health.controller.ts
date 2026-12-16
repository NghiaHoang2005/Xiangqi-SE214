import { Controller, Get } from '@nestjs/common';

/** /api/health reports process liveness without querying dependencies. */
@Controller('health')
export class HealthController {
  @Get()
  health() {
    return { status: 'ok', uptimeSeconds: Math.round(process.uptime()) };
  }
}
