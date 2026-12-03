import {
  EXPIRY_POSTPONED_GIVE_UP_MS,
  PAYMENT_THRESHOLDS,
  PROVIDER_PENDING_FAST_WINDOW_MS,
  PROVIDER_PENDING_MIN_DELAY_MS,
  unresolvedRetryDelayMs,
} from "../payment-reconcile.cadence";
import type { PaymentReconciliationService } from "../payment-reconciliation.service";
import type { PaymentsRepository } from "../payments.repository";
import type { PaymentExpiryScheduling } from "./payment-expiry-scheduling";
import type { ScheduledInvocationIdentity } from "./qstash.publisher";
import type { ScheduledWorkClaim } from "./scheduled-work.repository";
import type { ScheduledWorkHandler, ScheduledWorkOutcome } from "./scheduled-work.runner";

export const SCHEDULED_RECONCILE_BUSY_DELAY_MS = 60_000;
/** A blocked expiry needs no polling: settling the attempt reschedules or voids the window. This is only a backstop. */
export const SCHEDULED_EXPIRY_BLOCKED_DELAY_MS = 6 * 60 * 60_000;

type DatabaseClock = Pick<PaymentsRepository, "databaseNow">;

/**
 * Wake-up for a retry-window deadline (subjectKey = order id). The deadline is only a hint: the reducer re-checks
 * every precondition under the order lock, so a retry, webhook or admin action that won the lock makes this a
 * no-op. A handler never creates provider orders; it stays pending while any attempt is unsettled. A provider
 * re-read that keeps failing backs off, then flags the order and completes without releasing anything.
 */
export class PaymentExpiryHandler implements ScheduledWorkHandler {
  constructor(
    private readonly reconciliation: Pick<PaymentReconciliationService, "expireOrder" | "escalateExpiry">,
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
      case "postponed": {
        const overdueMs = (await this.clock.databaseNow()).getTime() - result.retryUntil.getTime();
        if (overdueMs < EXPIRY_POSTPONED_GIVE_UP_MS) {
          return retryAfter(this.clock, unresolvedRetryDelayMs(overdueMs), "postponed");
        }
        await this.reconciliation.escalateExpiry(claim.subjectKey);
        return { type: "done" };
      }
    }
  }
}

/**
 * Wake-up for an attempt's next authoritative read (subjectKey = attempt id). Reuses the fenced reconciliation
 * claim and the reducer. Absence of a provider order or a provider failure backs off: uncertain stock is never
 * released from here and nothing is ever terminally failed. An attempt still UNKNOWN once an admin may resolve it
 * is flagged for attention and its wake completes; admin resolution or a webhook settles it from then on.
 */
export class PaymentReconcileHandler implements ScheduledWorkHandler {
  constructor(
    private readonly reconciliation: Pick<PaymentReconciliationService, "reconcileAttempt" | "escalateUnknown">,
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
    const now = (await this.clock.databaseNow()).getTime();
    const attemptAgeMs = result.submittedAt ? now - result.submittedAt.getTime() : 0;
    // "leased" and "stale" mean another worker owns the read: never give up on its behalf.
    if (result.outcome !== "leased" && result.outcome !== "stale" && result.status === "UNKNOWN"
      && attemptAgeMs >= PAYMENT_THRESHOLDS.unknownAttentionMs) {
      await this.reconciliation.escalateUnknown(claim.subjectKey);
      return { type: "done" };
    }
    const providerPending = (result.status === "PROCESSING" || result.status === "ACTION_REQUIRED")
      && attemptAgeMs >= PROVIDER_PENDING_FAST_WINDOW_MS;
    const floor = providerPending ? now + PROVIDER_PENDING_MIN_DELAY_MS : 0;
    if (result.outcome === "not_due") {
      return { at: new Date(Math.max(result.nextReconcileAt.getTime(), floor)), reason: "not_due", type: "retry" };
    }

    const isFailure = result.outcome === "failed" || result.outcome === "unresolved";
    const reason = isFailure || result.outcome === "leased" ? result.outcome : "open";
    const deadline = Math.max(result.nextReconcileAt?.getTime() ?? 0, result.reconcileLeaseUntil?.getTime() ?? 0);
    // Unresolved reads back off, never earlier than the persisted deadline (which carries Retry-After). Otherwise
    // follow the persisted cadence, with a relative fallback only if neither value is still ahead.
    const at = new Date(isFailure
      ? Math.max(deadline, now + unresolvedRetryDelayMs(attemptAgeMs))
      : Math.max(deadline > now ? deadline : now + SCHEDULED_RECONCILE_BUSY_DELAY_MS, result.outcome === "applied" ? floor : 0));
    return { at, reason, type: "retry" };
  }
}

async function retryAfter(clock: DatabaseClock, delayMs: number, reason: string): Promise<ScheduledWorkOutcome> {
  return { at: new Date((await clock.databaseNow()).getTime() + delayMs), reason, type: "retry" };
}
