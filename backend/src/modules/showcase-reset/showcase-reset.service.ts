import { Inject, Injectable, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";

import { MutationGate } from "../../common/prisma/mutation-gate";
import { PrismaService } from "../../common/prisma/prisma.service";
import type { Prisma } from "../../generated/prisma/client";
import { InventoryRepository } from "../inventory/inventory.repository";
import type { FixtureRestorer } from "./fixtures/fixture-restorer";
import { ShowcaseInventoryReconciler } from "./inventory-reconciler";
import {
  SHOWCASE_RESET_PROFILE,
  readHostedBaselineBinding,
  resolveShowcaseResetProfile,
  type HostedBaselineBinding,
  type ShowcaseResetEnvironment,
} from "./showcase-reset.profile";
import { SHOWCASE_RESET_FAILURE_CATEGORY, SHOWCASE_RESET_OUTCOME, ShowcaseResetReport, type ShowcaseResetFailureCategory, type ShowcaseResetReportOutput } from "./showcase-reset.report";
import { ShowcaseResetRunMutex } from "./showcase-reset.run-mutex";
import {
  SHOWCASE_BASELINE_ERROR,
  ShowcaseBaselineError,
  assertSealIntegrity,
  readShowcaseStockBaseline,
} from "./showcase-stock-baseline";

const SHOWCASE_RESET_EXIT_CODE = {
  CONCURRENT_RUN: 20,
  LOCK_TIMEOUT: 21,
  FAILURE: 1,
  SUCCESS: 0,
} as const;
const SHOWCASE_RESET_RESTORERS = "showcase-reset-restorers";
const SHOWCASE_RESET_ENVIRONMENT = "showcase-reset-environment";

interface ShowcaseResetRunResult {
  exitCode: (typeof SHOWCASE_RESET_EXIT_CODE)[keyof typeof SHOWCASE_RESET_EXIT_CODE];
  report: ShowcaseResetReportOutput;
}

@Injectable()
export class ShowcaseResetService {
  private readonly inventoryReconciler: ShowcaseInventoryReconciler;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mutationGate: MutationGate,
    private readonly runMutex: ShowcaseResetRunMutex,
    inventoryRepository: InventoryRepository,
    @Inject(SHOWCASE_RESET_RESTORERS)
    private readonly restorers: readonly FixtureRestorer[],
    @Optional() @Inject(SHOWCASE_RESET_ENVIRONMENT)
    private readonly environment: ShowcaseResetEnvironment = process.env,
  ) {
    this.inventoryReconciler = new ShowcaseInventoryReconciler(inventoryRepository);
  }

  run(): Promise<ShowcaseResetRunResult> {
    return this.execute();
  }

  runForCron(invokedAt: Date): Promise<ShowcaseResetRunResult> {
    return this.execute(invokedAt.toISOString().slice(0, 10));
  }

  private async execute(operationalDate?: string): Promise<ShowcaseResetRunResult> {
    const runId = randomUUID();
    const report = new ShowcaseResetReport(runId, operationalDate);
    try {
      const profile = resolveShowcaseResetProfile(this.environment);
      report.recordProfile(profile);
      // Hosted: validate the binding before any transaction. A bad configuration never consumes a claim.
      const binding = profile === SHOWCASE_RESET_PROFILE.HOSTED ? readHostedBaselineBinding(this.environment) : undefined;
      const mutexResult = await this.runMutex.run(this.prisma, async (transaction) => {
        if (operationalDate !== undefined) {
          // Claim the date before touching fixtures. Only commit makes the claim durable.
          const { count } = await transaction.showcaseResetDay.createMany({
            data: { operationalDate: new Date(`${operationalDate}T00:00:00.000Z`) },
            skipDuplicates: true,
          });
          if (count === 0) return SHOWCASE_RESET_OUTCOME.SKIPPED;
        }
        await this.mutationGate.acquireExclusive(transaction);
        if (binding) {
          const seal = await loadValidatedSeal(transaction, binding);
          report.recordSeal(seal);
          await this.inventoryReconciler.reconcileSealed(transaction, report, runId, seal.rows);
          return SHOWCASE_RESET_OUTCOME.SUCCEEDED;
        }
        for (const restorer of this.restorers) await restorer.restore(transaction, report);
        await this.inventoryReconciler.reconcile(transaction, report, runId);
        return SHOWCASE_RESET_OUTCOME.SUCCEEDED;
      });
      if (!mutexResult.acquired) {
        return { exitCode: SHOWCASE_RESET_EXIT_CODE.CONCURRENT_RUN, report: report.complete(SHOWCASE_RESET_OUTCOME.SKIPPED, SHOWCASE_RESET_FAILURE_CATEGORY.MUTEX_HELD) };
      }
      if (mutexResult.value === SHOWCASE_RESET_OUTCOME.SKIPPED) {
        return { exitCode: SHOWCASE_RESET_EXIT_CODE.SUCCESS, report: report.complete(SHOWCASE_RESET_OUTCOME.SKIPPED, SHOWCASE_RESET_FAILURE_CATEGORY.ALREADY_COMPLETED) };
      }
      return { exitCode: SHOWCASE_RESET_EXIT_CODE.SUCCESS, report: report.complete(SHOWCASE_RESET_OUTCOME.SUCCEEDED) };
    } catch (error) {
      report.recordFailure(error);
      const timedOut = isLockTimeout(error);
      return {
        exitCode: timedOut ? SHOWCASE_RESET_EXIT_CODE.LOCK_TIMEOUT : SHOWCASE_RESET_EXIT_CODE.FAILURE,
        report: report.complete(SHOWCASE_RESET_OUTCOME.FAILED, failureCategoryFor(error, timedOut)),
      };
    }
  }
}

function failureCategoryFor(error: unknown, timedOut: boolean): ShowcaseResetFailureCategory {
  if (timedOut) return SHOWCASE_RESET_FAILURE_CATEGORY.LOCK_TIMEOUT;
  if (error instanceof ShowcaseBaselineError) {
    return error.category === SHOWCASE_BASELINE_ERROR.MISMATCH
      ? SHOWCASE_RESET_FAILURE_CATEGORY.BASELINE_MISMATCH
      : SHOWCASE_RESET_FAILURE_CATEGORY.BASELINE_UNAVAILABLE;
  }
  return SHOWCASE_RESET_FAILURE_CATEGORY.RESTORATION_FAILED;
}

/** Reads the singleton seal and checks it against the deployment binding. Anything unexpected fails closed. */
async function loadValidatedSeal(transaction: Prisma.TransactionClient, binding: HostedBaselineBinding) {
  const seal = await readShowcaseStockBaseline(transaction);
  if (!seal) throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.UNAVAILABLE, "no sealed baseline exists");
  assertSealIntegrity(seal);
  if (seal.targetFingerprint !== binding.fingerprint) {
    throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.MISMATCH, "seal target does not match the deployment binding");
  }
  if (seal.digest !== binding.sha256) {
    throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.MISMATCH, "seal digest does not match the deployment binding");
  }
  return seal;
}

function isLockTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes("lock timeout");
}

export { SHOWCASE_RESET_ENVIRONMENT, SHOWCASE_RESET_EXIT_CODE, SHOWCASE_RESET_RESTORERS };
export type { ShowcaseResetRunResult };
