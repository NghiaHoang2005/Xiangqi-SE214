import { Injectable } from '@nestjs/common';
import { ErrorCode, ACCOUNT_REFRESH_TTL_MS, type AccountView } from '@xiangqi/shared';
import { argon2Verify } from 'hash-wasm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DomainException } from '../../common/domain.exception';
import { PrismaService } from '../../database/prisma.service';
import { LoginRateLimiter } from './login-rate-limiter';
import { AccountClock, AccountTokens } from './account-tokens';

const DUMMY_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$BwcHBwcHBwcHBwcHBwcHBw$95UFVfmxkLU9bdLPhX59EAmu2di5bY0wxSnJ8tlNQxg';
export const denied = () => new DomainException(ErrorCode.ACCESS_DENIED, 'ACCESS_DENIED', 401);
export const refreshHash = (raw: string) => createHash('sha256').update(raw).digest('hex');
const newRefresh = (remember: boolean) =>
  `${remember ? 'p' : 's'}.${randomBytes(32).toString('base64url')}`;
const view = (a: { accountId: string; emailNormalized: string; elo: number }): AccountView => ({
  accountId: a.accountId,
  email: a.emailNormalized,
  elo: a.elo,
});

@Injectable()
export class AccountLoginService {
  constructor(
    private readonly db: PrismaService,
    private readonly tokens: AccountTokens,
    private readonly clock: AccountClock,
    private readonly limiter: LoginRateLimiter,
  ) {}

  async login(emailNormalized: string, password: string, remember: boolean, ip: string) {
    const keys = [`account:${emailNormalized}`, `ip:${ip}`];
    const release = this.limiter.enter(keys);
    try {
      const account = await this.db.account.findUnique({ where: { emailNormalized } });
      const valid = await argon2Verify({ password, hash: account?.passwordHash ?? DUMMY_HASH });
      this.limiter.check(keys);
      if (!valid || !account) {
        this.limiter.failure(keys);
        throw denied();
      }
      const commitSuccess = this.limiter.accepted(keys[0]);
      const access = this.tokens.sign(account.accountId);
      const refresh = newRefresh(remember);
      const expiresAt = new Date(this.clock.now().getTime() + ACCOUNT_REFRESH_TTL_MS);
      await this.db.authToken.create({
        data: {
          accountId: account.accountId,
          familyId: randomUUID(),
          tokenHash: refreshHash(refresh),
          expiresAt,
        },
      });
      commitSuccess();
      return { account: view(account), access, refresh, expiresAt, remember };
    } finally {
      release();
    }
  }

  async refresh(raw: string | undefined) {
    if (!raw || !/^[ps]\.[A-Za-z0-9_-]{43}$/.test(raw)) throw denied();
    // Validate signing configuration before consuming anything. Never retry this transaction.
    const candidate = await this.db.authToken.findUnique({
      where: { tokenHash: refreshHash(raw) },
    });
    if (!candidate) throw denied();
    const access = this.tokens.sign(candidate.accountId);
    const result = await this.db.$transaction(
      async (tx) => {
        // Lock the account to serialize all rotations/revocations, including different family members.
        await tx.$queryRaw`SELECT account_id FROM account WHERE account_id = ${candidate.accountId}::uuid FOR UPDATE`;
        const token = await tx.authToken.findUnique({
          where: { tokenId: candidate.tokenId },
          include: { account: true },
        });
        if (!token) return null;
        const now = this.clock.now();
        if (token.revokedAt) {
          await tx.authToken.updateMany({
            where: { familyId: token.familyId, revokedAt: null },
            data: { revokedAt: now },
          });
          return null; // Commit revocation before returning an authentication error.
        }
        if (token.expiresAt <= now) return null;
        const remember = raw.startsWith('p.');
        const refresh = newRefresh(remember);
        await tx.authToken.update({ where: { tokenId: token.tokenId }, data: { revokedAt: now } });
        await tx.authToken.create({
          data: {
            accountId: token.accountId,
            familyId: token.familyId,
            tokenHash: refreshHash(refresh),
            expiresAt: token.expiresAt,
          },
        });
        return {
          account: view(token.account),
          access,
          refresh,
          expiresAt: token.expiresAt,
          remember,
        };
      },
      { isolationLevel: 'ReadCommitted' },
    );
    if (!result) throw denied();
    return result;
  }

  async me(raw: string | undefined): Promise<AccountView | null> {
    const accountId = this.tokens.verify(raw);
    if (!accountId) return null;
    const account = await this.db.account.findUnique({ where: { accountId } });
    return account ? view(account) : null;
  }
}
