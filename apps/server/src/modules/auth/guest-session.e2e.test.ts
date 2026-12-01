import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { GUEST_SESSION_COOKIE, type GuestSessionView } from '@xiangqi/shared';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../app.module';
import { configureApp } from '../../bootstrap';
import { PrismaService } from '../../database/prisma.service';
import { TEST_DATABASE_URL, hasTestDb, resetTestDatabase } from '../../test/test-db';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const invalidNicknames = [
  { label: 'one code point', nickname: 'A' },
  { label: '21 code points', nickname: 'a'.repeat(21) },
  { label: 'null', nickname: null },
  { label: 'number', nickname: 123 },
  { label: 'boolean', nickname: true },
  { label: 'array', nickname: ['Player'] },
  { label: 'object', nickname: { value: 'Player' } },
];

describe.skipIf(!hasTestDb)('SCRUM-140 guest session HTTP API (e2e)', () => {
  let app: INestApplication;
  let db: PrismaService;
  let baseUrl: string;
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    await (await resetTestDatabase()).$disconnect();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = configureApp(moduleRef.createNestApplication());
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    db = app.get(PrismaService);
    const { port } = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}/api/guest-session`;
  }, 30_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  function request(method: string, path = '', body?: unknown, cookie?: string) {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'scrum140_request',
        ...(cookie ? { cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  function sessionCookie(response: Response): string {
    const header = response.headers.get('set-cookie') ?? '';
    expect(header).toMatch(new RegExp(`^${GUEST_SESSION_COOKIE}=[\\w-]{43};`));
    expect(header).toMatch(/; Max-Age=2592000(?:;|$)/);
    expect(header).toMatch(/; Path=\/(?:;|$)/);
    expect(header).toMatch(/; HttpOnly(?:;|$)/);
    expect(header).toMatch(/; Secure(?:;|$)/);
    expect(header).toMatch(/; SameSite=Lax(?:;|$)/);
    return header.split(';')[0];
  }

  async function createGuest(nickname?: string) {
    const response = await request('POST', '', nickname === undefined ? {} : { nickname });
    expect(response.status).toBe(201);
    const session: GuestSessionView = await response.json();
    return { session, cookie: sessionCookie(response) };
  }

  async function expectError(response: Response, status: number, code: string) {
    expect(response.status).toBe(status);
    expect(response.headers.get('x-request-id')).toBe('scrum140_request');
    expect(response.headers.get('set-cookie')).toBeNull();
    const error = await response.json();
    expect(error).toMatchObject({
      code,
      requestId: 'scrum140_request',
      message: expect.any(String),
    });
    return error;
  }

  describe('creation and cookie contract', () => {
    it('creates a persisted anonymous session with only public fields and a hashed token', async () => {
      const beforeCount = await db.guestSession.count();
      const startedAt = Date.now();
      const { session, cookie } = await createGuest();
      expect(Object.keys(session).sort()).toEqual(['expiresAt', 'guestId', 'nickname']);
      expect(session.guestId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
      expect(session.nickname).toBeNull();
      expect(new Date(session.expiresAt).toISOString()).toBe(session.expiresAt);
      expect(Date.parse(session.expiresAt)).toBeGreaterThanOrEqual(startedAt + THIRTY_DAYS_MS);
      expect(Date.parse(session.expiresAt)).toBeLessThanOrEqual(Date.now() + THIRTY_DAYS_MS);
      const token = cookie.slice(GUEST_SESSION_COOKIE.length + 1);
      const stored = await db.guestSession.findUniqueOrThrow({
        where: { guestId: session.guestId },
      });
      expect(stored.reconnectTokenHash).toBe(createHash('sha256').update(token).digest('hex'));
      expect(JSON.stringify(session)).not.toContain(token);
      expect(JSON.stringify(stored)).not.toContain(token);
      expect(await db.guestSession.count()).toBe(beforeCount + 1);
    });

    it('normalizes surrounding and repeated whitespace in the nickname', async () => {
      const { session } = await createGuest('  Kỳ   thủ  ');
      expect(session.nickname).toBe('Kỳ thủ');
    });

    it.each(['', ' \t\n '])('accepts an empty normalized nickname: %j', async (nickname) => {
      const { session } = await createGuest(nickname);
      expect(session.nickname).toBeNull();
    });

    it.each(['AB', 'a'.repeat(20), '😀😀', '😀'.repeat(20)])(
      'accepts boundary nickname lengths counted as Unicode code points: %s',
      async (nickname) => {
        const { session } = await createGuest(nickname);
        expect(session.nickname).toBe(nickname);
      },
    );

    it('creates separate identities and tokens for two new clients', async () => {
      const first = await createGuest('Player');
      const second = await createGuest('Player');
      expect(first.session.guestId).not.toBe(second.session.guestId);
      expect(first.cookie).not.toBe(second.cookie);
    });
  });

  describe('A1 reuse and renewal', () => {
    it('reuses the same identity and token without creating a new row or replacing its nickname', async () => {
      const { session, cookie } = await createGuest('Original');
      const beforeCount = await db.guestSession.count();
      const response = await request('POST', '', { nickname: 'Replacement' }, cookie);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        guestId: session.guestId,
        nickname: 'Original',
      });
      expect(sessionCookie(response)).toBe(cookie);
      expect(await db.guestSession.count()).toBe(beforeCount);
    });

    it('ignores an invalid supplied nickname when the reused session already has one', async () => {
      const { session, cookie } = await createGuest('Original');
      const response = await request('POST', '', { nickname: 'A' }, cookie);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        guestId: session.guestId,
        nickname: 'Original',
      });
    });

    it('fills a previously anonymous nickname on reuse without changing identity', async () => {
      const { session, cookie } = await createGuest();
      const response = await request('POST', '', { nickname: '  New   name ' }, cookie);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        guestId: session.guestId,
        nickname: 'New name',
      });
      expect(sessionCookie(response)).toBe(cookie);
      expect(
        (await db.guestSession.findUniqueOrThrow({ where: { guestId: session.guestId } })).nickname,
      ).toBe('New name');
    });

    it('keeps an anonymous session anonymous when reuse omits the nickname', async () => {
      const { session, cookie } = await createGuest();
      const response = await request('POST', '', {}, cookie);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ guestId: session.guestId, nickname: null });
    });

    it.each(['POST', 'GET', 'PATCH'])(
      'renews expiry and cookie on authenticated %s',
      async (method) => {
        const { session, cookie } = await createGuest('Player');
        const oldSeenAt = new Date(Date.now() - 86_400_000);
        const oldExpiry = new Date(Date.now() + 86_400_000);
        await db.guestSession.update({
          where: { guestId: session.guestId },
          data: { lastSeenAt: oldSeenAt, expiresAt: oldExpiry },
        });
        const startedAt = Date.now();
        const response = await request(
          method,
          method === 'POST' ? '' : '/me',
          method === 'PATCH' ? { nickname: 'Updated' } : undefined,
          cookie,
        );
        expect(response.status).toBe(200);
        const result: GuestSessionView = await response.json();
        expect(result.guestId).toBe(session.guestId);
        expect(Date.parse(result.expiresAt)).toBeGreaterThanOrEqual(startedAt + THIRTY_DAYS_MS);
        expect(Date.parse(result.expiresAt)).toBeLessThanOrEqual(Date.now() + THIRTY_DAYS_MS);
        expect(sessionCookie(response)).toBe(cookie);
        const stored = await db.guestSession.findUniqueOrThrow({
          where: { guestId: session.guestId },
        });
        expect(stored.expiresAt.toISOString()).toBe(result.expiresAt);
        expect(stored.lastSeenAt.getTime()).toBeGreaterThan(oldSeenAt.getTime());
      },
    );
  });

  describe('nickname validation and profile update', () => {
    it.each(invalidNicknames)(
      'rejects POST nickname with $label without creating a session',
      async ({ nickname }) => {
        const beforeCount = await db.guestSession.count();
        const response = await request('POST', '', { nickname });
        expect(await expectError(response, 400, 'VALIDATION_FAILED')).toMatchObject({
          details: { field: 'nickname' },
        });
        expect(await db.guestSession.count()).toBe(beforeCount);
      },
    );

    it.each(invalidNicknames)(
      'rejects PATCH nickname with $label without changing or renewing the session',
      async ({ nickname }) => {
        const { session, cookie } = await createGuest('Original');
        const before = await db.guestSession.update({
          where: { guestId: session.guestId },
          data: {
            lastSeenAt: new Date(Date.now() - 86_400_000),
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        });
        const response = await request('PATCH', '/me', { nickname }, cookie);
        expect(await expectError(response, 400, 'VALIDATION_FAILED')).toMatchObject({
          details: { field: 'nickname' },
        });
        expect(
          await db.guestSession.findUniqueOrThrow({ where: { guestId: session.guestId } }),
        ).toEqual(before);
      },
    );

    it('rejects a missing PATCH nickname', async () => {
      const { cookie } = await createGuest('Player');
      const response = await request('PATCH', '/me', {}, cookie);
      expect(await expectError(response, 400, 'VALIDATION_FAILED')).toMatchObject({
        details: { field: 'nickname' },
      });
    });

    it('rolls back reuse renewal when filling an anonymous session with an invalid nickname', async () => {
      const { session, cookie } = await createGuest();
      const before = await db.guestSession.update({
        where: { guestId: session.guestId },
        data: {
          lastSeenAt: new Date(Date.now() - 86_400_000),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      await expectError(
        await request('POST', '', { nickname: 'A' }, cookie),
        400,
        'VALIDATION_FAILED',
      );
      expect(
        await db.guestSession.findUniqueOrThrow({ where: { guestId: session.guestId } }),
      ).toEqual(before);
    });

    it('persists a normalized PATCH nickname and returns it on GET', async () => {
      const { session, cookie } = await createGuest('Original');
      const updated = await request('PATCH', '/me', { nickname: '  Người   chơi ' }, cookie);
      expect(updated.status).toBe(200);
      expect(await updated.json()).toMatchObject({
        guestId: session.guestId,
        nickname: 'Người chơi',
      });
      const current = await request('GET', '/me', undefined, cookie);
      expect(current.status).toBe(200);
      expect(await current.json()).toMatchObject({
        guestId: session.guestId,
        nickname: 'Người chơi',
      });
      expect(
        (await db.guestSession.findUniqueOrThrow({ where: { guestId: session.guestId } })).nickname,
      ).toBe('Người chơi');
    });

    it('clears a nickname with an empty normalized PATCH value', async () => {
      const { session, cookie } = await createGuest('Original');
      const response = await request('PATCH', '/me', { nickname: '   ' }, cookie);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ guestId: session.guestId, nickname: null });
    });
  });

  describe('missing, invalid and expired credentials', () => {
    for (const method of ['GET', 'PATCH']) {
      it.each([
        { label: 'missing', cookie: undefined },
        { label: 'malformed', cookie: `${GUEST_SESSION_COOKIE}=bad` },
        { label: 'unknown', cookie: `${GUEST_SESSION_COOKIE}=${'a'.repeat(43)}` },
      ])(`rejects ${method} with $label credentials`, async ({ cookie }) => {
        const count = await db.guestSession.count();
        await expectError(
          await request(
            method,
            '/me',
            method === 'PATCH' ? { nickname: 'Updated' } : undefined,
            cookie,
          ),
          401,
          'ACCESS_DENIED',
        );
        expect(await db.guestSession.count()).toBe(count);
      });

      it(`rejects ${method} with expired credentials without resurrecting or changing the row`, async () => {
        const { session, cookie } = await createGuest('Expired');
        const before = await db.guestSession.update({
          where: { guestId: session.guestId },
          data: { expiresAt: new Date(0) },
        });
        await expectError(
          await request(
            method,
            '/me',
            method === 'PATCH' ? { nickname: 'Updated' } : undefined,
            cookie,
          ),
          401,
          'ACCESS_DENIED',
        );
        expect(
          await db.guestSession.findUniqueOrThrow({ where: { guestId: session.guestId } }),
        ).toEqual(before);
      });
    }

    it.each(['bad', 'a'.repeat(43)])(
      'POST replaces an invalid credential with a new session: %s',
      async (token) => {
        const beforeCount = await db.guestSession.count();
        const response = await request('POST', '', {}, `${GUEST_SESSION_COOKIE}=${token}`);
        expect(response.status).toBe(201);
        expect(sessionCookie(response)).not.toBe(`${GUEST_SESSION_COOKIE}=${token}`);
        expect(await db.guestSession.count()).toBe(beforeCount + 1);
      },
    );

    it('POST creates a new identity for an expired token and leaves the old session expired', async () => {
      const { session, cookie } = await createGuest('Expired');
      const before = await db.guestSession.update({
        where: { guestId: session.guestId },
        data: { expiresAt: new Date(0) },
      });
      const response = await request('POST', '', { nickname: 'New guest' }, cookie);
      expect(response.status).toBe(201);
      const replacement: GuestSessionView = await response.json();
      expect(replacement.guestId).not.toBe(session.guestId);
      expect(replacement.nickname).toBe('New guest');
      expect(sessionCookie(response)).not.toBe(cookie);
      expect(
        await db.guestSession.findUniqueOrThrow({ where: { guestId: session.guestId } }),
      ).toEqual(before);
    });
  });
});
