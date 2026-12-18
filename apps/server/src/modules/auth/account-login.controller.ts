import { ClientIpResolver } from '../../gateway/client-ip';
import { LoginRateLimiter } from './login-rate-limiter';
import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import {
  ErrorCode,
  isValidEmail,
  normalizeEmail,
  PASSWORD_MAX_LENGTH,
  ACCOUNT_ACCESS_TTL_SECONDS,
} from '@xiangqi/shared';
import type { CookieOptions, Request, Response } from 'express';
import { DomainException } from '../../common/domain.exception';
import { AccountLoginService, denied } from './account-login.service';
import { ACCESS_COOKIE, REFRESH_COOKIE, accountCookie, AccountClock } from './account-tokens';

@Controller('auth')
export class AccountLoginController {
  private readonly resolver = new ClientIpResolver(process.env.TRUSTED_PROXY_CIDRS);
  constructor(
    private readonly loginService: AccountLoginService,
    private readonly clock: AccountClock,
    private readonly limiter: LoginRateLimiter,
  ) {}

  private options(): CookieOptions {
    const insecure = process.env.ACCOUNT_COOKIE_INSECURE_LOCAL === 'true';
    if (insecure && process.env.NODE_ENV === 'production') {
      throw new DomainException(ErrorCode.INTERNAL_ERROR, 'Account authentication is unavailable');
    }
    return { httpOnly: true, secure: !insecure, sameSite: 'strict', path: '/api/auth' };
  }

  private protect(req: Request): void {
    const origin = process.env.ACCOUNT_ORIGIN;
    let valid = false;
    try {
      const url = new URL(origin ?? '');
      valid =
        url.origin === origin &&
        (url.protocol === 'https:' ||
          (process.env.ACCOUNT_COOKIE_INSECURE_LOCAL === 'true' &&
            process.env.NODE_ENV !== 'production' &&
            url.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
    } catch {
      /* Invalid configuration fails closed. */
    }
    if (!valid)
      throw new DomainException(ErrorCode.INTERNAL_ERROR, 'Account authentication is unavailable');
    if (
      req.headers.origin !== origin ||
      (req.headers['sec-fetch-site'] !== undefined &&
        req.headers['sec-fetch-site'] !== 'same-origin') ||
      !req.is('application/json')
    )
      throw new DomainException(ErrorCode.ACCESS_DENIED);
  }

  private setCookies(res: Response, result: Awaited<ReturnType<AccountLoginService['login']>>) {
    const options = this.options();
    // Remove the legacy narrow cookie before issuing the Socket.IO-visible access cookie.
    res.clearCookie(ACCESS_COOKIE, options);
    res.cookie(ACCESS_COOKIE, result.access, {
      ...options,
      path: '/',
      maxAge: ACCOUNT_ACCESS_TTL_SECONDS * 1000,
    });
    res.cookie(REFRESH_COOKIE, result.refresh, {
      ...options,
      ...(result.remember
        ? { maxAge: Math.max(0, result.expiresAt.getTime() - this.clock.now().getTime()) }
        : {}),
    });
  }

  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: Record<string, unknown> | null,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    this.protect(req);
    this.options();
    const ip = this.resolver.resolve(req.socket.remoteAddress, req.headers['x-forwarded-for']);
    const email = typeof body?.email === 'string' ? normalizeEmail(body.email) : '';
    if (!isValidEmail(email)) {
      this.limiter.check([`ip:${ip}`]);
      this.limiter.failure([`ip:${ip}`]);
      throw new DomainException(ErrorCode.VALIDATION_FAILED, undefined, undefined, {
        field: 'email',
      });
    }
    this.limiter.check([`account:${email}`, `ip:${ip}`]);
    if (typeof body?.remember !== 'boolean') {
      this.limiter.failure([`ip:${ip}`]);
      throw new DomainException(ErrorCode.VALIDATION_FAILED, undefined, undefined, {
        field: 'remember',
      });
    }
    if (
      typeof body?.password !== 'string' ||
      body.password.length === 0 ||
      body.password.length > PASSWORD_MAX_LENGTH
    ) {
      this.limiter.failure([`ip:${ip}`, `account:${email}`]);
      throw denied();
    }
    const result = await this.loginService.login(email, body.password, body.remember, ip);
    this.setCookies(res, result);
    return result.account;
  }

  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    this.protect(req);
    const options = this.options();
    try {
      const result = await this.loginService.refresh(
        accountCookie(req.headers.cookie, REFRESH_COOKIE),
      );
      this.setCookies(res, result);
      return result.account;
    } catch (error) {
      if (error instanceof DomainException && error.status === 401) {
        res.clearCookie(ACCESS_COOKIE, options);
        res.clearCookie(ACCESS_COOKIE, { ...options, path: '/' });
        res.clearCookie(REFRESH_COOKIE, options);
      }
      throw error;
    }
  }

  @Get('me')
  async me(@Req() req: Request, @Res() res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await this.loginService.me(accountCookie(req.headers.cookie, ACCESS_COOKIE)));
  }
}
