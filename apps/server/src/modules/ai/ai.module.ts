import { Module } from '@nestjs/common';
import { AiService } from './ai.service';
import { AiWorkerService } from './ai-worker.service';

/** AI engine: Easy/Medium/Hard search and the AI turn (US-31..US-34). */
@Module({ providers: [AiService, AiWorkerService], exports: [AiService, AiWorkerService] })
export class AiModule {}
