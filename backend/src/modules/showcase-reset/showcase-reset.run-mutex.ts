import { Injectable } from "@nestjs/common";

import { MUTATION_GATE_TRANSACTION_TIMEOUT_MS } from "../../common/prisma/mutation-gate";
import type { Prisma, PrismaClient } from "../../generated/prisma/client";

export const SHOWCASE_RESET_RUN_LOCK_KEY = 847_291_644;

/**
 * Single-flight guard for the showcase reset. It uses a transaction-scoped advisory lock taken on the same
 * connection that performs the reset, so it needs no dedicated session and works through PgBouncer in
 * transaction mode (Neon pooled `DATABASE_URL`) as well as through a direct connection. The lock is released
 * by commit or rollback; a dropped connection can never leave it behind.
 */
@Injectable()
export class ShowcaseResetRunMutex {
  async run<T>(
    prisma: PrismaClient,
    callback: (transaction: Prisma.TransactionClient) => Promise<T>,
  ): Promise<{ acquired: boolean; value?: T }> {
    return prisma.$transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(${SHOWCASE_RESET_RUN_LOCK_KEY}) AS acquired`;
      if (!rows[0]?.acquired) return { acquired: false };
      return { acquired: true, value: await callback(transaction) };
    }, { timeout: MUTATION_GATE_TRANSACTION_TIMEOUT_MS });
  }
}
