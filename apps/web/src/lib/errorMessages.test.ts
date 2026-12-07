import { ErrorCode } from '@xiangqi/shared';
import { describe, expect, it } from 'vitest';
import { ACTION_LABEL, ERROR_VIEWS, errorView } from './errorMessages';
import { ApiRequestError } from './errors';

const SRS_9_4 = [
  'ROOM_NOT_FOUND',
  'ROOM_EXPIRED',
  'ROOM_FULL',
  'NOT_YOUR_TURN',
  'MOVE_ILLEGAL',
  'STALE_STATE',
  'GAME_FINISHED',
  'RECONNECT_DENIED',
  'AI_UNAVAILABLE',
] as const;

const fallback = { message: 'Không tải được.', action: 'retry' } as const;
const apiError = (code: string) =>
  new ApiRequestError({ code: code as ErrorCode, message: 'server text' });

describe('error messages (US-30, FR-25)', () => {
  it('has a Vietnamese message and a next step for every SRS 9.4 code and every other code', () => {
    for (const code of [...SRS_9_4, ...Object.values(ErrorCode), 'NETWORK_ERROR', 'TIMEOUT']) {
      const view = ERROR_VIEWS[code as keyof typeof ERROR_VIEWS];
      expect(view, code).toBeDefined();
      expect(view.message.length, code).toBeGreaterThan(10);
      expect(view.action in ACTION_LABEL, code).toBe(true);
    }
  });

  it('never shows the raw server text', () => {
    expect(errorView(apiError('ROOM_FULL'), fallback).message).toBe('Phòng đã đủ hai người chơi.');
  });

  it('uses the screen wording first, then the table, then the screen fallback', () => {
    const override = { message: 'Không tìm thấy ván đấu.', action: 'home' } as const;
    expect(errorView(apiError('NOT_FOUND'), fallback, { NOT_FOUND: override })).toBe(override);
    expect(errorView(apiError('ROOM_EXPIRED'), fallback)).toBe(ERROR_VIEWS.ROOM_EXPIRED);
    expect(errorView(apiError('SOMETHING_NEW'), fallback)).toBe(fallback);
    expect(errorView(new Error('boom'), fallback)).toBe(fallback);
  });
});
