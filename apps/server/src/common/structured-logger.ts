import { writeSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { LoggerService } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCode } from '@xiangqi/shared';

interface Correlation {
  requestId: string;
  matchId?: string;
}
export const logContext = new AsyncLocalStorage<Correlation>();
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Call only after loading a match and checking the caller's access to it. */
export function setVerifiedMatchId(matchId: string): void {
  const current = logContext.getStore();
  if (current && typeof matchId === 'string' && UUID.test(matchId)) current.matchId = matchId;
}

const messages = {
  REQUEST_FAILED: 'Request failed',
  DELIVERY_FAILED: 'Event delivery failed',
  DISCONNECT_CHECK_FAILED: 'Disconnect forfeit check failed',
  CLOCK_CHECK_FAILED: 'Clock timeout check failed',
  CLOCK_SWEEP_FAILED: 'Clock timeout sweep failed',
  RANKED_SWEEP_FAILED: 'Ranked queue sweep failed',
  CLOCK_ROW_INVALID: 'Clock timeout pre-filter skipped',
  ROOM_DISCONNECT_FAILED: 'Room disconnect update failed',
  ROOM_EXPIRY_FAILED: 'Waiting room expiry check failed',
  SOCKET_CONNECTED: 'Socket connected',
  SOCKET_DISCONNECTED: 'Socket disconnected',
  SESSION_LOOKUP_FAILED: 'Guest session lookup failed',
  SERVER_STARTED: 'Server listening',
  STARTUP_FAILED: 'Server startup failed',
  FRAMEWORK_EVENT: 'Framework event',
  RATING_SETTLEMENT_SKIPPED: 'Ranked match ended without a rating settlement',
  AI_ORCHESTRATION_FAILED: 'AI orchestration failed',
  AI_COMMIT_UNCERTAIN: 'AI commit outcome requires reconciliation',
} as const;
type Event = keyof typeof messages;
const contexts = new Set([
  'HTTP',
  'Socket',
  'GameGateway',
  'MatchService',
  'ClockScheduler',
  'RatingSettlement',
  'Ranked',
  'Bootstrap',
  'Nest',
]);
const reasons = new Set<string>([...Object.values(ErrorCode), ...Object.keys(messages)]);

/** Unknown objects/text are omitted, not traversed, coerced or serialized. */
export interface LogFields {
  requestId?: string;
  /** Must come from a verified match, never directly from a client payload. */
  matchId?: string;
  reasonCode?: string;
  diagnostic?: 'database' | 'internal';
}

// Synchronous bounded writes let the logger catch sink failures, including EPIPE.
export const logOutput = {
  write: (line: string): void => {
    writeSync(1, line);
  },
};

export class StructuredLogger {
  constructor(private readonly context: string) {}

  log(event: Event, fields?: LogFields): void {
    this.write('info', event, fields);
  }
  warn(event: Event, fields?: LogFields): void {
    this.write('warn', event, fields);
  }
  error(event: Event, fields?: LogFields): void {
    this.write('error', event, fields);
  }

  private write(level: string, event: Event, fields?: LogFields): void {
    try {
      const correlation = logContext.getStore();
      const requestId = fields?.requestId ?? correlation?.requestId;
      const matchId = fields?.matchId ?? correlation?.matchId;
      const reasonCode = fields?.reasonCode;
      const diagnostic = fields?.diagnostic;
      // Build a fresh allowlisted record. No request, error, stack, cause or metadata dumps.
      const record = {
        timestamp: new Date().toISOString(),
        level,
        context: contexts.has(this.context) ? this.context : '[REDACTED]',
        message:
          typeof event === 'string' && Object.hasOwn(messages, event)
            ? messages[event]
            : '[REDACTED]',
        ...(typeof requestId === 'string' && REQUEST_ID.test(requestId) ? { requestId } : {}),
        ...(typeof matchId === 'string' && UUID.test(matchId) ? { matchId } : {}),
        ...(diagnostic === 'database' || diagnostic === 'internal' ? { diagnostic } : {}),
        ...(typeof reasonCode === 'string' && reasons.has(reasonCode) ? { reasonCode } : {}),
      };
      logOutput.write(JSON.stringify(record) + '\n');
    } catch {
      // Logging must never change the operation's outcome; do not retry with raw data.
    }
  }
}

/** Nest may supply arbitrary errors, stacks and objects; only retain severity. */
export class SafeNestLogger implements LoggerService {
  private readonly logger = new StructuredLogger('Nest');
  log(): void {
    this.logger.log('FRAMEWORK_EVENT');
  }
  error(): void {
    this.logger.error('FRAMEWORK_EVENT');
  }
  warn(): void {
    this.logger.warn('FRAMEWORK_EVENT');
  }
  debug(): void {}
  verbose(): void {}
  fatal(): void {
    this.logger.error('FRAMEWORK_EVENT');
  }
}

/** Classify known infrastructure errors without reading their messages or metadata. */
export function errorDiagnostic(error: unknown): 'database' | 'internal' {
  try {
    return error instanceof Prisma.PrismaClientKnownRequestError ||
      error instanceof Prisma.PrismaClientUnknownRequestError ||
      error instanceof Prisma.PrismaClientInitializationError ||
      error instanceof Prisma.PrismaClientRustPanicError ||
      error instanceof Prisma.PrismaClientValidationError
      ? 'database'
      : 'internal';
  } catch {
    return 'internal';
  }
}
