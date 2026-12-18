import { createHmac, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountClock, AccountTokens, accountCookie } from './account-tokens';

describe('account access tokens', () => {
  afterEach(() => vi.unstubAllEnvs());
  const key = 'test-secret-at-least-thirty-two-random-bytes';
  const time = new Date('2026-12-17T00:00:00Z');
  const iat = Math.floor(time.getTime() / 1000);
  const claims = { sub: randomUUID(), iss: 'xiangqi', aud: 'xiangqi-account', iat, exp: iat + 900 };
  const tokens = () => new AccountTokens({ now: () => time } as AccountClock);
  const forge = (
    payload: unknown,
    header: unknown = { alg: 'HS256', typ: 'JWT' },
    secret = key,
  ) => {
    const data = [header, payload]
      .map((v) => Buffer.from(JSON.stringify(v)).toString('base64url'))
      .join('.');
    return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
  };

  it('signs 15-minute tokens and validates the expected claims', () => {
    vi.stubEnv('ACCOUNT_TOKEN_SECRET', key);
    const service = tokens();
    const token = service.sign(claims.sub);
    expect(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())).toEqual(claims);
    expect(service.verify(token)).toBe(claims.sub);
  });

  it('rejects wrong signatures, algorithms, malformed data and invalid claims', () => {
    vi.stubEnv('ACCOUNT_TOKEN_SECRET', key);
    const service = tokens();
    for (const token of [
      undefined,
      '',
      'malformed',
      'a.b.c',
      `${forge(claims)}.extra`,
      'a'.repeat(2049),
      forge(claims, { alg: 'HS256', typ: 'JWT' }, 'wrong-secret'),
      forge(claims, { alg: 'none', typ: 'JWT' }),
      forge(claims, { alg: 'HS512', typ: 'JWT' }),
      forge(claims, { alg: 'HS256', typ: 'JWT', crit: ['unknown'] }),
      ...[
        { exp: iat },
        { exp: iat - 1 },
        { exp: iat + 901 },
        { exp: '123' },
        { iat: iat + 1, exp: iat + 901 },
        { iat: undefined },
        { nbf: iat + 1 },
        { nbf: 'invalid' },
        { iss: 'other' },
        { aud: 'game' },
        { sub: 'not-uuid' },
        { sub: undefined },
      ].map((patch) => forge({ ...claims, ...patch })),
    ])
      expect(service.verify(token)).toBeNull();
  });

  it('requires an environment secret without exposing it', () => {
    for (const secret of ['', 'short-secret']) {
      vi.stubEnv('ACCOUNT_TOKEN_SECRET', secret);
      expect(() => tokens().sign(claims.sub)).toThrow('Account authentication is unavailable');
      expect(() => tokens().verify(forge(claims))).toThrow('Account authentication is unavailable');
    }
  });

  it('rejects duplicate account cookies and ignores guest cookies', () => {
    expect(accountCookie('guest=abc; access=one', 'access')).toBe('one');
    expect(accountCookie('access=one; access=two', 'access')).toBeUndefined();
    expect(accountCookie(undefined, 'access')).toBeUndefined();
  });
});
