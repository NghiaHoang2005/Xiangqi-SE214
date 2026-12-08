/** Minimum error codes from SRS section 9.4, plus codes referenced in the use cases. */
export const ErrorCode = {
  ROOM_NOT_FOUND: 'ROOM_NOT_FOUND',
  ROOM_EXPIRED: 'ROOM_EXPIRED',
  ROOM_FULL: 'ROOM_FULL',
  NOT_YOUR_TURN: 'NOT_YOUR_TURN',
  MOVE_ILLEGAL: 'MOVE_ILLEGAL',
  STALE_STATE: 'STALE_STATE',
  GAME_FINISHED: 'GAME_FINISHED',
  RECONNECT_DENIED: 'RECONNECT_DENIED',
  AI_UNAVAILABLE: 'AI_UNAVAILABLE',
  ACCESS_DENIED: 'ACCESS_DENIED',
  QUEUE_ALREADY_ACTIVE: 'QUEUE_ALREADY_ACTIVE',
  /** UC-09 E1: another draw offer is still open. */
  DRAW_OFFER_PENDING: 'DRAW_OFFER_PENDING',
  /** UC-09 E1: another draw offer is still open. */
  DRAW_OFFER_PENDING: 'DRAW_OFFER_PENDING',
  // Generic codes for failures that are not tied to one use case.
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  NOT_FOUND: 'NOT_FOUND',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface ApiError {
  code: ErrorCode;
  message: string;
  requestId?: string;
  /** Machine-readable context, e.g. the allowed values for VALIDATION_FAILED (UC-03 E1). */
  details?: ApiErrorDetails;
}

export interface ApiErrorDetails {
  /** Request field that failed validation. */
  field?: string;
  /** Values that would have been accepted for that field. */
  allowed?: readonly unknown[];
  [key: string]: unknown;
}
