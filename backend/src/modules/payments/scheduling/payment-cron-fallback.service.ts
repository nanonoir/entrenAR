import { Injectable, Logger } from "@nestjs/common";

import { MUTATION_GATE_TRANSACTION_TIMEOUT_MS } from "../../../common/prisma/mutation-gate";
import { MERCADOPAGO_REQUEST_TIMEOUT_MS } from "../mercadopago/mercadopago-orders.http-adapter";
import { PaymentNotificationProcessorService, type NotificationOutcome } from "../payment-notification-processor.service";
import { PaymentReconciliationService, type ReconcileOutcome } from "../payment-reconciliation.service";

/** Per-domain cap for one daily pass; deliberately small so a serverless invocation stays short. */
export const PAYMENT_CRON_FALLBACK_BATCH = 10;
/** Whole cron invocation, kept well under the 300 s Vercel function limit. */
export const PAYMENT_CRON_TOTAL_BUDGET_MS = 240_000;
/**
 * The fallback's own admission window (not cancellation), counted from after reset and recovery so they cannot
 * consume it. It covers one worst-case claim in every domain, so none starves another.
 */
export const PAYMENT_CRON_WORK_BUDGET_MS = 120_000;
/** A cron inbox claim outlives its work margin. */
export const CRON_INBOX_LEASE_SECONDS = 60;
export const FALLBACK_CLAIM_MARGIN_MS = 2_000;
const TRANSACTION_MARGIN_MS = MUTATION_GATE_TRANSACTION_TIMEOUT_MS + 2_000; // Includes Prisma's default maxWait.
const FINISH_MARGIN_MS = 4_000; // Non-transactional lookups and final fenced write.
export const FINANCIAL_WORK_MARGIN_MS = MERCADOPAGO_REQUEST_TIMEOUT_MS + TRANSACTION_MARGIN_MS + FINISH_MARGIN_MS;
// Chargebacks can apply the observation and record a dispute in separate transactions.
export const INBOX_WORK_MARGIN_MS = FINANCIAL_WORK_MARGIN_MS + TRANSACTION_MARGIN_MS;
// An attempt without a provider order id needs a search before the read.
export const PENDING_WORK_MARGIN_MS = FINANCIAL_WORK_MARGIN_MS + MERCADOPAGO_REQUEST_TIMEOUT_MS;

export interface FallbackDomainResult {
  budgetExhausted: boolean;
  /** Unexpected domain error. Persisted row outcomes are counted separately below. */
  failed: boolean;
  failures: number;
  /** More work may remain due or scheduled for a subsequent pass. Counts only, no identifiers. */
  needsContinuation: boolean;
  /** Claims that returned an outcome, including retries, failures and no-ops. */
  processed: number;
  retries: number;
  unresolved: number;
}

export interface PaymentCronFallbackResult {
  financial: FallbackDomainResult;
  inbox: FallbackDomainResult;
  pending: FallbackDomainResult;
}

/** Cron-only port. */
export interface PaymentCronFallbackRunner {
  /** Monotonic deadline measured from the beginning of the cron request. */
  run(stopAt: number): Promise<PaymentCronFallbackResult>;
}

export function emptyFallbackDomainResult(): FallbackDomainResult {
  return { budgetExhausted: false, failed: false, failures: 0, needsContinuation: false, processed: 0, retries: 0, unresolved: 0 };
}

type FallbackOutcome = NotificationOutcome | ReconcileOutcome | "deferred" | null;

/**
 * One bounded, daily safety net for the sweeps that cannot run in a serverless runtime: the webhook inbox, the
 * post-approval financial reconciliation and the re-read of attempts scheduled polling gave up on. It reuses the existing fenced claims (SKIP LOCKED plus
 * lease/fence), so it is safe against concurrent workers or webhook-triggered processing. Domains are isolated:
 * a failure in one never prevents or masks the others. Fresh pending and expiry work belongs to the durable scheduler.
 */
@Injectable()
export class PaymentCronFallbackService implements PaymentCronFallbackRunner {
  private readonly logger = new Logger(PaymentCronFallbackService.name);

  constructor(
    private readonly inbox: PaymentNotificationProcessorService,
    private readonly reconciliation: PaymentReconciliationService,
  ) {}

  async run(stopAt: number): Promise<PaymentCronFallbackResult> {
    const inbox = emptyFallbackDomainResult();
    const financial = emptyFallbackDomainResult();
    const pending = emptyFallbackDomainResult();
    const domains = [
      { result: inbox, name: "inbox", margin: INBOX_WORK_MARGIN_MS, work: (canProcess: () => boolean) => this.inbox.processDueOne(canProcess, CRON_INBOX_LEASE_SECONDS) },
      { result: financial, name: "financial", margin: FINANCIAL_WORK_MARGIN_MS, work: (canProcess: () => boolean) => this.reconciliation.reconcileFinancialDueOne(canProcess) },
      { result: pending, name: "pending", margin: PENDING_WORK_MARGIN_MS, work: (canProcess: () => boolean) => this.reconciliation.reconcileUnresolvedDueOne(canProcess) },
    ];
    const active = new Set(domains);
    // Fast rows alternate between domains rather than letting any one use the entire window.
    while (active.size > 0) {
      for (const item of active) {
        if (!await this.step(item, stopAt)) active.delete(item);
      }
    }
    return { financial, inbox, pending };
  }

  private async step(
    { name: domain, margin, result, work }: { name: string; margin: number; result: FallbackDomainResult; work: (canProcess: () => boolean) => Promise<FallbackOutcome> },
    stopAt: number,
  ): Promise<boolean> {
    const hasMargin = (ms: number) => stopAt - performance.now() >= ms;
    try {
      const outcome = hasMargin(margin + FALLBACK_CLAIM_MARGIN_MS) ? await work(() => hasMargin(margin)) : "deferred";
      if (outcome === null) return false;
      if (outcome === "deferred") {
        result.budgetExhausted = result.needsContinuation = true;
        return false;
      }
      result.processed += 1;
      if (outcome === "retry") result.retries += 1;
      if (outcome === "failed") result.failures += 1;
      if (outcome === "unresolved") result.unresolved += 1;
      const full = result.processed >= PAYMENT_CRON_FALLBACK_BATCH;
      result.needsContinuation ||= full || outcome === "retry" || outcome === "failed" || outcome === "unresolved";
      return !full;
    } catch {
      this.logger.error(JSON.stringify({ domain, event: "payment_cron_fallback_failed" }));
      result.failed = result.needsContinuation = true;
      return false;
    }
  }
}
