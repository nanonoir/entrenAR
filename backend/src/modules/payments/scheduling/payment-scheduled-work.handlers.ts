import type { PaymentReconciliationService } from "../payment-reconciliation.service";
import type { PaymentsRepository } from "../payments.repository";
import type { PaymentExpiryScheduling } from "./payment-expiry-scheduling";
import type { ScheduledInvocationIdentity } from "./qstash.publisher";
import type { ScheduledWorkClaim } from "./scheduled-work.repository";
import type { ScheduledWorkHandler, ScheduledWorkOutcome } from "./scheduled-work.runner";

export const SCHEDULED_RECONCILE_BUSY_DELAY_MS = 60_000;
export const SCHEDULED_RECONCILE_FAILURE_DELAY_MS = 5 * 60_000;
export const SCHEDULED_EXPIRY_BLOCKED_DELAY_MS = 5 * 60_000;
export const SCHEDULED_EXPIRY_POSTPONED_DELAY_MS = 2 * 60_000;

type DatabaseClock = Pick<PaymentsRepository, "databaseNow">;

/**
 * Wake-up for a retry-window deadline (subjectKey = order id). The deadline is only a hint: the reducer re-checks
 * every precondition under the order lock, so a retry, webhook or admin action that won the lock makes this a
 * no-op. A handler never creates provider orders; it stays pending while any attempt is unsettled.
 */
export class PaymentExpiryHandler implements ScheduledWorkHandler {
  constructor(
    private readonly reconciliation: Pick<PaymentReconciliationService, "expireOrder">,
    private readonly clock: DatabaseClock,
  ) {}

  async handle(claim: ScheduledWorkClaim): Promise<ScheduledWorkOutcome> {
    const result = await this.reconciliation.expireOrder(claim.subjectKey);
    switch (result.outcome) {
      case "released":
      case "skipped":
        return { type: "done" };
      case "not_due":
        return { at: result.retryUntil, reason: "not_due", type: "retry" };
      case "blocked":
        return retryAfter(this.clock, SCHEDULED_EXPIRY_BLOCKED_DELAY_MS, "unsettled_attempt");
      case "postponed":
        return retryAfter(this.clock, SCHEDULED_EXPIRY_POSTPONED_DELAY_MS, "postponed");
    }
  }
}

/**
 * Wake-up for an attempt's next authoritative read (subjectKey = attempt id). Reuses the fenced reconciliation
 * claim and the reducer. Absence of a provider order or a provider failure keeps the work open: uncertain stock
 * is never released from here and nothing is ever terminally failed.
 */
export class PaymentReconcileHandler implements ScheduledWorkHandler {
  constructor(
    private readonly reconciliation: Pick<PaymentReconciliationService, "reconcileAttempt">,
    private readonly clock: DatabaseClock,
    private readonly expiry: Pick<PaymentExpiryScheduling, "flushForAttempt" | "repairLeasedWake">,
  ) {}

  repairLeased(identity: ScheduledInvocationIdentity): Promise<void> {
    return this.expiry.repairLeasedWake(identity);
  }

  async handle(claim: ScheduledWorkClaim): Promise<ScheduledWorkOutcome> {
    const result = await this.reconciliation.reconcileAttempt(claim.subjectKey);
    if (result.outcome === "settled") {
      return (await this.expiry.flushForAttempt(claim.subjectKey))
        ? { type: "done" }
        : { type: "retry_delivery" };
    }
    if (result.outcome === "not_due") return { at: result.nextReconcileAt, reason: "not_due", type: "retry" };

    const now = (await this.clock.databaseNow()).getTime();
    const isFailure = result.outcome === "failed" || result.outcome === "unresolved";
    const reason = isFailure || result.outcome === "leased" ? result.outcome : "open";
    const deadline = Math.max(result.nextReconcileAt?.getTime() ?? 0, result.reconcileLeaseUntil?.getTime() ?? 0);
    // Follow the persisted cadence (including Retry-After). Only use a relative fallback if neither value is still ahead.
    const at = new Date(deadline > now ? deadline : now + (isFailure ? SCHEDULED_RECONCILE_FAILURE_DELAY_MS : SCHEDULED_RECONCILE_BUSY_DELAY_MS));
    return { at, reason, type: "retry" };
  }
}

async function retryAfter(clock: DatabaseClock, delayMs: number, reason: string): Promise<ScheduledWorkOutcome> {
  return { at: new Date((await clock.databaseNow()).getTime() + delayMs), reason, type: "retry" };
}
