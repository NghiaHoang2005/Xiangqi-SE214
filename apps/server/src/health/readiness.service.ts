import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';

export const READINESS_TIMEOUT_MS = 2000;

@Injectable()
export class ReadinessService {
  private pending?: Promise<boolean>;

  constructor(private readonly db: PrismaService) {}

  check(): Promise<boolean> {
    if (this.pending) return this.pending;

    // Prisma raw queries have no per-call cancellation API. Keep the single-flight
    // slot until the query settles, even after the HTTP deadline, to bound DB work.
    const query = Promise.resolve()
      .then(() => this.db.$queryRaw`SELECT 1`)
      .then(
        () => true,
        () => false,
      );
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), READINESS_TIMEOUT_MS);
    });
    this.pending = Promise.race([query, deadline]).finally(() => clearTimeout(timer));
    void query.then(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
}
