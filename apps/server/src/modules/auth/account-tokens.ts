import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ErrorCode, ACCOUNT_ACCESS_TTL_SECONDS } from '@xiangqi/shared';
import { DomainException } from '../../common/domain.exception';

export const ACCESS_COOKIE = 'xq_account_access';
export const REFRESH_COOKIE = 'xq_account_refresh';

@Injectable()
export class AccountClock {
  now(): Date {
    return new Date();
  }
}

/** Deliberately supports only HS256 and account access claims. */
@Injectable()
export class AccountTokens {
  constructor(private readonly clock: AccountClock) {}

  private key(): string {
    const key = process.env.ACCOUNT_TOKEN_SECRET;
    if (!key || Buffer.byteLength(key) < 32) {
      throw new DomainException(ErrorCode.INTERNAL_ERROR, 'Account authentication is unavailable');
    }
    return key;
  }

  socketAccount(headers: { origin?: string; cookie?: string }): string | null {
    const origin = process.env.ACCOUNT_ORIGIN;
    if (!origin || headers.origin !== origin) return null;
    return this.verify(accountCookie(headers.cookie, ACCESS_COOKIE));
  }

  sign(accountId: string): string {
    const iat = Math.floor(this.clock.now().getTime() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: accountId,
        iss: 'xiangqi',
        aud: 'xiangqi-account',
        iat,
        exp: iat + ACCOUNT_ACCESS_TTL_SECONDS,
      }),
    ).toString('base64url');
    const data = `${header}.${payload}`;
    return `${data}.${createHmac('sha256', this.key()).update(data).digest('base64url')}`;
  }

  verify(token: string | undefined): string | null {
    if (!token || token.length > 2048) return null;
    const key = this.key();
    try {
      const parts = token.split('.');
      if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
      const [h, p, s] = parts;
      const signature = Buffer.from(s, 'base64url');
      const expected = createHmac('sha256', key).update(`${h}.${p}`).digest();
      if (signature.length !== expected.length || !timingSafeEqual(signature, expected))
        return null;
      const header = JSON.parse(Buffer.from(h, 'base64url').toString());
      const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
      const now = Math.floor(this.clock.now().getTime() / 1000);
      if (
        header.alg !== 'HS256' ||
        header.typ !== 'JWT' ||
        header.crit !== undefined ||
        claims.iss !== 'xiangqi' ||
        claims.aud !== 'xiangqi-account' ||
        typeof claims.sub !== 'string' ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(claims.sub) ||
        !Number.isInteger(claims.iat) ||
        !Number.isInteger(claims.exp) ||
        claims.iat > now ||
        (claims.nbf !== undefined && (!Number.isInteger(claims.nbf) || claims.nbf > now)) ||
        claims.exp <= now ||
        claims.exp - claims.iat !== ACCOUNT_ACCESS_TTL_SECONDS
      )
        return null;
      return claims.sub;
    } catch {
      return null;
    }
  }
}

export function accountCookie(header: string | undefined, name: string): string | undefined {
  const values = (header ?? '')
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.startsWith(`${name}=`));
  return values.length === 1 ? values[0].slice(name.length + 1) : undefined;
}
