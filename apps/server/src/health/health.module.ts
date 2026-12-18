import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { ReadyController } from './ready.controller';
import { ReadinessService } from './readiness.service';

@Module({ controllers: [HealthController, ReadyController], providers: [ReadinessService] })
export class HealthModule {}
