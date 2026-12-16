import { Module } from '@nestjs/common';
import { AccountController } from './account.controller';
import { GuestSessionController } from './guest-session.controller';
import { GuestSessionService } from './guest-session.service';

/** Guest sessions and accounts: register, login, tokens (US-11, US-37..US-40). */
@Module({
  controllers: [GuestSessionController, AccountController],
  providers: [GuestSessionService],
  exports: [GuestSessionService],
})
export class AuthModule {}
