import { Module } from '@nestjs/common';
import { AiService } from './ai.service';

/** AI engine: Easy/Medium/Hard search and the AI turn (US-31..US-34). */
@Module({ providers: [AiService], exports: [AiService] })
export class AiModule {}
