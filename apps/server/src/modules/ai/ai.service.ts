import { Injectable } from '@nestjs/common';
import type { Position } from '@xiangqi/rules';
import { chooseEasyMove } from './easy';
import type { AiMove } from './moves';

export type { AiMove } from './moves';

@Injectable()
export class AiService {
  /** Score the positions after one legal move for Position.turn (CFG-14). */
  chooseEasyMove(position: Position): AiMove | null {
    return chooseEasyMove(position);
  }
}
