import { LoginRateLimiter } from './login-rate-limiter';
import { Module } from '@nestjs/common';
import { AccountController } from './account.controller';
import { AccountLoginController } from './account-login.controller';
import { AccountLoginService } from './account-login.service';
import { AccountClock, AccountTokens } from './account-tokens';
import { GuestSessionController } from './guest-session.controller';
import { GuestSessionService } from './guest-session.service';

/** Guest sessions and accounts: register, login, tokens (US-11, US-37..US-40). */
@Module({
  controllers: [GuestSessionController, AccountController, AccountLoginController],
  providers: [
    LoginRateLimiter,
    GuestSessionService,
    AccountLoginService,
    AccountClock,
    AccountTokens,
  ],
  exports: [GuestSessionService, AccountTokens, AccountClock],
})
export class AuthModule {}
