import { Body, Controller, HttpStatus, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ErrorCode,
  isValidEmail,
  isValidPassword,
  normalizeEmail,
  type AccountView,
} from '@xiangqi/shared';
import { argon2id } from 'hash-wasm';
import { randomBytes } from 'node:crypto';
import { DomainException } from '../../common/domain.exception';
import { PrismaService } from '../../database/prisma.service';

@Controller('auth')
export class AccountController {
  constructor(private readonly db: PrismaService) {}

  @Post('register')
  async register(
    @Body('email') email: unknown,
    @Body('password') password: unknown,
  ): Promise<AccountView> {
    const emailNormalized = typeof email === 'string' ? normalizeEmail(email) : '';
    if (!isValidEmail(emailNormalized)) {
      throw new DomainException(ErrorCode.VALIDATION_FAILED, undefined, undefined, {
        field: 'email',
      });
    }
    if (typeof password !== 'string' || !isValidPassword(password)) {
      throw new DomainException(ErrorCode.VALIDATION_FAILED, undefined, undefined, {
        field: 'password',
      });
    }

    const passwordHash = await argon2id({
      password,
      salt: randomBytes(16),
      parallelism: 1,
      iterations: 2,
      memorySize: 19 * 1024,
      hashLength: 32,
      outputType: 'encoded',
    });
    try {
      const account = await this.db.account.create({
        data: { emailNormalized, passwordHash },
        select: { accountId: true, emailNormalized: true, elo: true },
      });
      return { accountId: account.accountId, email: account.emailNormalized, elo: account.elo };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new DomainException(ErrorCode.VALIDATION_FAILED, undefined, HttpStatus.CONFLICT, {
          field: 'email',
          reason: 'EMAIL_TAKEN',
        });
      }
      throw error;
    }
  }
}
