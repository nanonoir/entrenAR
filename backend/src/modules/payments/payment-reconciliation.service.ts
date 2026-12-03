import { Inject, Injectable, Logger } from "@nestjs/common";

import { PrismaService } from "../../common/prisma/prisma.service";
import { Prisma } from "../../generated/prisma/client";
import { PaymentAttemptStatus, PaymentProvider, PaymentStatus, OrderStatus } from "../../generated/prisma/enums";
import {
  MERCADOPAGO_ORDERS_PORT,
  MercadoPagoOrdersError,
  type MercadoPagoOrdersPort,
} from "./mercadopago/mercadopago-orders.port";
import {
  FINANCIAL_RECONCILE_INTERVAL_MS,
  PAYMENT_SUBMISSION_STALLED_MS,
  PAYMENT_THRESHOLDS,
  RECONCILE_LEASE_SECONDS,
  UNRESOLVED_CRON_REREAD_MS,
  mapWithLimit,
  pendingReconcileDelayMs,
} from "./payment-reconcile.cadence";
import { isUnsettledAttempt } from "./payment-reducer";
import { PaymentReducerService } from "./payment-reducer.service";
import { normalizeProviderStatus } from "./payment-status.normalizer";
import { PaymentsRepository } from "./payments.repository";

export const RECONCILE_HTTP_CONCURRENCY = 4;
const NONPAYABLE_ATTEMPT_STATUSES: readonly PaymentAttemptStatus[] = [PaymentAttemptStatus.REJECTED, PaymentAttemptStatus.CANCELLED, PaymentAttemptStatus.EXPIRED];
const FINANCIAL_ATTEMPT_STATUSES: readonly PaymentAttemptStatus[] = [PaymentAttemptStatus.APPROVED, PaymentAttemptStatus.PARTIALLY_REFUNDED];
const PENDING_RECONCILE_STATUSES: readonly PaymentAttemptStatus[] = [PaymentAttemptStatus.PROCESSING, PaymentAttemptStatus.ACTION_REQUIRED, PaymentAttemptStatus.UNKNOWN];
const PENDING_RECONCILE_DUE = Prisma.sql`"status" IN (${Prisma.join(PENDING_RECONCILE_STATUSES.map((status) => Prisma.sql`${status}::"PaymentAttemptStatus"`))})
  AND "nextReconcileAt" <= (clock_timestamp() AT TIME ZONE 'UTC')`;

export type ReconcileKind = "financial" | "pending" | "unresolved";
export type ReconcileOutcome = "applied" | "failed" | "stale" | "unresolved";
export type ExpiryOutcome = "postponed" | "released" | "skipped";

const UNSETTLED_FOR_EXPIRY: readonly PaymentAttemptStatus[] = [PaymentAttemptStatus.SUBMITTING, PaymentAttemptStatus.UNKNOWN, PaymentAttemptStatus.PROCESSING, PaymentAttemptStatus.ACTION_REQUIRED];

export type AttemptReconcileResult =
  | { outcome: "settled" }
  | { nextReconcileAt: Date; outcome: "not_due"; status?: PaymentAttemptStatus; submittedAt?: Date }
  | {
    nextReconcileAt: Date | null;
    outcome: ReconcileOutcome | "leased";
    reconcileLeaseUntil: Date | null;
    status: PaymentAttemptStatus;
    submittedAt: Date;
  };

const scheduledAttemptState = { nextReconcileAt: true, reconcileLeaseUntil: true, status: true, submittedAt: true } as const;

export type OrderExpiryResult =
  | { outcome: "released" | "skipped" | "blocked" }
  | { outcome: "not_due" | "postponed"; retryUntil: Date };

export type ProviderOrderLocation = { kind: "found"; providerOrderId: string } | { kind: "absent" } | { kind: "unresolved" };

export interface ClaimedAttempt {
  id: string;
  providerOrderId: string | null;
  reconcileFence: number;
}

/**
 * Lease-based authoritative reconciliation of attempts plus retry-window expiry. Due attempts are claimed with
 * `FOR UPDATE SKIP LOCKED` against the database clock (30 s lease, incrementing fence); provider HTTP never runs
 * inside a transaction, and the reducer refuses results carrying a superseded fence.
 */
@Injectable()
export class PaymentReconciliationService {
  private readonly logger = new Logger(PaymentReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: PaymentsRepository,
    private readonly reducer: PaymentReducerService,
    @Inject(MERCADOPAGO_ORDERS_PORT) private readonly port: MercadoPagoOrdersPort,
  ) {}

  async claimDue(kind: ReconcileKind, limit: number): Promise<ClaimedAttempt[]> {
    const bounded = Math.min(Math.max(limit, 1), 20);
    // Old attempts nothing else polls: UNKNOWN, or provider-pending without a live scheduled wake.
    const due = kind === "pending"
      ? PENDING_RECONCILE_DUE
      : kind === "unresolved"
      ? Prisma.sql`${PENDING_RECONCILE_DUE}
          AND "submittedAt" <= (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(secs => ${PAYMENT_THRESHOLDS.unknownAttentionMs / 1_000})
          AND ("status" = 'UNKNOWN'::"PaymentAttemptStatus" OR NOT EXISTS (
            SELECT 1 FROM "ScheduledWork" work
            WHERE work."kind" = 'RECONCILE'::"ScheduledWorkKind" AND work."subjectKey" = "PaymentAttempt"."id"
              AND work."status" IN ('PENDING', 'PROCESSING')))`
      : Prisma.sql`"status" IN ('APPROVED'::"PaymentAttemptStatus", 'PARTIALLY_REFUNDED'::"PaymentAttemptStatus")
          AND "providerOrderId" IS NOT NULL
          AND ("nextReconcileAt" <= (clock_timestamp() AT TIME ZONE 'UTC')
            OR ("nextReconcileAt" IS NULL
              AND COALESCE("outcomeAt", "submittedAt") <= (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(secs => ${FINANCIAL_RECONCILE_INTERVAL_MS / 1_000})))`;

    return this.prisma.$queryRaw<ClaimedAttempt[]>(Prisma.sql`
      UPDATE "PaymentAttempt"
      SET "reconcileLeaseUntil" = (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(secs => ${RECONCILE_LEASE_SECONDS}),
          "reconcileFence" = "reconcileFence" + 1,
          "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE "id" IN (
        SELECT "id" FROM "PaymentAttempt"
        WHERE ${due}
          AND ("reconcileLeaseUntil" IS NULL OR "reconcileLeaseUntil" < (clock_timestamp() AT TIME ZONE 'UTC'))
        ORDER BY "nextReconcileAt" ASC NULLS FIRST
        LIMIT ${bounded}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "providerOrderId", "reconcileFence"
    `);
  }

  /**
   * Targeted claim for a durable wake-up. Its own deadline is only a hint: the attempt's persisted deadline
   * must be due against the database clock. Post-approval reads belong to the separate financial sweep.
   */
  async claimAttempt(attemptId: string): Promise<ClaimedAttempt | null> {
    const rows = await this.prisma.$queryRaw<ClaimedAttempt[]>(Prisma.sql`
      UPDATE "PaymentAttempt"
      SET "reconcileLeaseUntil" = (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(secs => ${RECONCILE_LEASE_SECONDS}),
          "reconcileFence" = "reconcileFence" + 1,
          "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE "id" IN (
        SELECT "id" FROM "PaymentAttempt"
        WHERE "id" = ${attemptId}
          AND ${PENDING_RECONCILE_DUE}
          AND ("reconcileLeaseUntil" IS NULL OR "reconcileLeaseUntil" < (clock_timestamp() AT TIME ZONE 'UTC'))
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "providerOrderId", "reconcileFence"
    `);
    return rows[0] ?? null;
  }

  /**
   * Reconciles one attempt for a scheduled wake-up without creating a provider order or releasing stock.
   * Reports the persisted next read, including any backoff written after a provider failure.
   */
  async reconcileAttempt(attemptId: string): Promise<AttemptReconcileResult> {
    const claim = await this.claimAttempt(attemptId);
    const outcome = claim ? await this.reconcileClaimed(claim) : "leased";
    const readState = () => this.prisma.paymentAttempt.findUnique({ select: scheduledAttemptState, where: { id: attemptId } });
    let row = await readState();
    if (row?.status === PaymentAttemptStatus.SUBMITTING) {
      const stalledAt = new Date(row.submittedAt.getTime() + PAYMENT_SUBMISSION_STALLED_MS);
      if (stalledAt > await this.repository.databaseNow()) return { nextReconcileAt: stalledAt, outcome: "not_due" };
      // No token is persisted. Transition under the reducer's locks; the next wake is an authoritative read only.
      await this.reducer.markUnknown(attemptId, { lastError: "submission_stalled", stalledSubmission: true });
      row = await readState();
    }
    if (!row || (row.status !== PaymentAttemptStatus.SUBMITTING && !PENDING_RECONCILE_STATUSES.includes(row.status))) {
      return { outcome: "settled" };
    }

    const { nextReconcileAt, reconcileLeaseUntil, status, submittedAt } = row;
    if (!claim && nextReconcileAt && nextReconcileAt > await this.repository.databaseNow()) {
      return { nextReconcileAt, outcome: "not_due", status, submittedAt };
    }
    return { nextReconcileAt, outcome, reconcileLeaseUntil, status, submittedAt };
  }

  /** Hands a still-UNKNOWN attempt over to manual resolution; same reason as the attention sweep, idempotent. */
  async escalateUnknown(attemptId: string): Promise<void> {
    await this.reducer.flagAttention(attemptId, "unresolved_unknown_outcome");
  }

  /** Claims and reconciles due attempts with a bounded HTTP concurrency. */
  async reconcileDue(kind: ReconcileKind, limit = 10): Promise<ReconcileOutcome[]> {
    const claimed = await this.claimDue(kind, limit);
    return mapWithLimit(claimed, RECONCILE_HTTP_CONCURRENCY, (claim) => this.reconcileClaimed(claim));
  }

  /** Daily cron claims one financial attempt just in time and preserves its due date if it cannot proceed. */
  async reconcileFinancialDueOne(canProcess: () => boolean): Promise<ReconcileOutcome | "deferred" | null> {
    const [claim] = await this.claimDue("financial", 1);
    if (!claim) return null;
    return canProcess() ? this.reconcileClaimed(claim) : this.defer(claim);
  }

  /**
   * Daily cron re-read of one attempt that scheduled polling gave up on. An outcome is applied by the reducer as
   * usual; whatever stays open is not read again until the next day, and an UNKNOWN one stays flagged.
   */
  async reconcileUnresolvedDueOne(canProcess: () => boolean): Promise<ReconcileOutcome | "deferred" | null> {
    const [claim] = await this.claimDue("unresolved", 1);
    if (!claim) return null;
    if (!canProcess()) return this.defer(claim);

    const outcome = await this.reconcileClaimed(claim, UNRESOLVED_CRON_REREAD_MS);
    const row = await this.prisma.paymentAttempt.findUnique({ select: { status: true }, where: { id: claim.id } });
    if (row?.status === PaymentAttemptStatus.UNKNOWN) await this.escalateUnknown(claim.id);
    return outcome;
  }

  private async defer(claim: ClaimedAttempt): Promise<"deferred"> {
    await this.prisma.paymentAttempt.updateMany({
      data: { reconcileLeaseUntil: null },
      where: { id: claim.id, reconcileFence: claim.reconcileFence },
    });
    return "deferred";
  }

  async reconcileClaimed(claim: ClaimedAttempt, minDelayMs = 0): Promise<ReconcileOutcome> {
    let outcome: ReconcileOutcome = "failed";
    let retryAfterMs = 0;
    try {
      const providerOrderId = claim.providerOrderId ?? await this.resolveProviderOrderId(claim.id);
      if (!providerOrderId) {
        // Absence is never evidence of non-creation: stock stays held and the attention sweep escalates.
        outcome = "unresolved";
      } else {
        const observation = await this.port.getOrder(providerOrderId);
        const applied = await this.reducer.applyObservation(claim.id, observation, claim.reconcileFence);
        outcome = applied.stale ? "stale" : "applied";
      }
    } catch (error) {
      retryAfterMs = (error instanceof MercadoPagoOrdersError ? error.retryAfterSeconds ?? 0 : 0) * 1_000;
      this.logger.warn(JSON.stringify({ attemptId: claim.id, error: describe(error), event: "payment_reconcile_failed", ...providerFailure(error) }));
    }

    if (outcome !== "stale") await this.release(claim, retryAfterMs, minDelayMs);
    return outcome;
  }

  /** Unreferenced provider order for an UNKNOWN attempt: bounded search by external reference, never trusting absence. */
  private async resolveProviderOrderId(attemptId: string): Promise<string | null> {
    const located = await this.locateProviderOrder(attemptId);
    return located.kind === "found" ? located.providerOrderId : null;
  }

  /**
   * Searches the provider by external reference for the order of an attempt with no provider ID. `absent` means
   * the search succeeded and returned no order for this reference; `unresolved` means orders exist but cannot be
   * safely attributed to the attempt. Search failures propagate.
   */
  async locateProviderOrder(attemptId: string): Promise<ProviderOrderLocation> {
    const attempt = await this.prisma.paymentAttempt.findUnique({
      select: { payment: { select: { orderId: true } }, submittedAt: true },
      where: { id: attemptId },
    });
    if (!attempt) return { kind: "unresolved" };

    const { orderId } = attempt.payment;
    const found = (await this.port.searchOrders({ externalReference: orderId, submittedAt: attempt.submittedAt })).filter((order) => order.externalReference === orderId);
    if (found.length === 0) return { kind: "absent" };

    const known = await this.prisma.paymentAttempt.findMany({
      select: { providerOrderId: true },
      where: { providerOrderId: { in: found.map((order) => order.id) } },
    });
    const knownIds = new Set(known.map((row) => row.providerOrderId));
    const unmatched = found.filter((order) => !knownIds.has(order.id));
    if (unmatched.length === 0) return { kind: "unresolved" };

    const unresolved = await this.repository.unresolvedAttemptsWithoutProviderOrder(orderId);
    if (unmatched.length === 1 && unresolved.length === 1 && unresolved[0]!.id === attemptId) return { kind: "found", providerOrderId: unmatched[0]!.id };

    await this.reducer.flagAttention(attemptId, "ambiguous_provider_orders");
    return { kind: "unresolved" };
  }

  /** Clears the lease and schedules the next read; only the claim that owns the fence may write. */
  private async release(claim: ClaimedAttempt, retryAfterMs: number, minDelayMs: number): Promise<void> {
    try {
      const now = await this.repository.databaseNow();
      const row = await this.prisma.paymentAttempt.findUnique({
        select: { payment: { select: { reviewStartedAt: true } }, status: true, submittedAt: true },
        where: { id: claim.id },
      });
      if (!row) return;

      let nextReconcileAt: Date | undefined;
      if (isUnsettledAttempt(row.status)) {
        const reviewStartedAt = row.status === PaymentAttemptStatus.PROCESSING ? row.payment.reviewStartedAt : null;
        const delay = pendingReconcileDelayMs({
          attemptAgeMs: now.getTime() - row.submittedAt.getTime(),
          reviewAgeMs: reviewStartedAt ? now.getTime() - reviewStartedAt.getTime() : undefined,
        });
        nextReconcileAt = new Date(now.getTime() + Math.max(delay, retryAfterMs, minDelayMs));
      } else if (FINANCIAL_ATTEMPT_STATUSES.includes(row.status)) {
        nextReconcileAt = new Date(now.getTime() + Math.max(FINANCIAL_RECONCILE_INTERVAL_MS, retryAfterMs));
      }

      await this.prisma.paymentAttempt.updateMany({
        data: { reconcileLeaseUntil: null, ...(nextReconcileAt ? { nextReconcileAt } : {}) },
        where: { id: claim.id, reconcileFence: claim.reconcileFence },
      });
    } catch (error) {
      // The lease simply expires and the sweep reclaims it.
      this.logger.warn(JSON.stringify({ attemptId: claim.id, error: describe(error), event: "payment_reconcile_release_failed" }));
    }
  }

  /**
   * Expiry for one order, for a scheduled wake-up. Same guards as `expireDue`; the order lock inside
   * `expireUnpaid` still decides. `not_due` carries the persisted deadline; `blocked` means an attempt is still
   * unsettled, so stock stays held; `postponed` is a provider/read failure (nothing released); `skipped` means
   * there is nothing left to expire (paid, cancelled, retried or not an unpaid MercadoPago order).
   */
  async expireOrder(orderId: string): Promise<OrderExpiryResult> {
    const now = await this.repository.databaseNow();
    const payment = await this.prisma.orderPayment.findUnique({
      select: { attempts: { select: { id: true, providerOrderId: true, status: true } }, order: { select: { status: true } }, provider: true, retryUntil: true, status: true },
      where: { orderId },
    });
    if (!payment || payment.provider !== PaymentProvider.MERCADOPAGO || payment.status !== PaymentStatus.PENDING || payment.order.status !== OrderStatus.PENDING) {
      return { outcome: "skipped" };
    }
    if (payment.attempts.some((attempt) => UNSETTLED_FOR_EXPIRY.includes(attempt.status))) return { outcome: "blocked" };
    if (payment.attempts.some((attempt) => !NONPAYABLE_ATTEMPT_STATUSES.includes(attempt.status))) return { outcome: "skipped" };
    // No window means a payment is still being worked on elsewhere; the retry window reschedules expiry.
    if (payment.retryUntil === null) return { outcome: "skipped" };
    const { retryUntil } = payment;
    if (retryUntil.getTime() > now.getTime()) return { outcome: "not_due", retryUntil };

    try {
      if (!await this.verifyNonpayableAttempts(payment.attempts)) return { outcome: "postponed", retryUntil };
      return { outcome: (await this.reducer.expireUnpaid(orderId, retryUntil)) ? "released" : "skipped" };
    } catch (error) {
      this.logger.warn(JSON.stringify({ error: describe(error), event: "payment_expiry_postponed", orderId }));
      return { outcome: "postponed", retryUntil };
    }
  }

  /** Flags an expired order whose provider state could not be verified; stock stays held for an admin. */
  async escalateExpiry(orderId: string): Promise<void> {
    const attempt = await this.prisma.paymentAttempt.findFirst({
      orderBy: { attemptNumber: "desc" },
      select: { id: true },
      where: { payment: { orderId } },
    });
    if (attempt) await this.reducer.flagAttention(attempt.id, "unverified_expiry");
  }

  /**
   * Releases unpaid orders whose retry window ended. Known provider orders are re-read first (a network failure
   * postpones the release); the cancellation itself is decided under the order lock by the reducer.
   */
  async expireDue(limit = 10): Promise<ExpiryOutcome[]> {
    const now = await this.repository.databaseNow();
    const candidates = await this.prisma.orderPayment.findMany({
      orderBy: { retryUntil: "asc" },
      select: { attempts: { select: { id: true, providerOrderId: true, status: true } }, orderId: true, retryUntil: true },
      take: Math.min(Math.max(limit, 1), 20),
      where: {
        attempts: { none: { status: { in: [PaymentAttemptStatus.SUBMITTING, PaymentAttemptStatus.UNKNOWN, PaymentAttemptStatus.PROCESSING, PaymentAttemptStatus.ACTION_REQUIRED] } } },
        order: { status: OrderStatus.PENDING },
        provider: PaymentProvider.MERCADOPAGO,
        retryUntil: { lte: now },
        status: PaymentStatus.PENDING,
      },
    });

    return mapWithLimit(candidates, RECONCILE_HTTP_CONCURRENCY, async (candidate): Promise<ExpiryOutcome> => {
      try {
        if (!candidate.retryUntil) return "skipped";
        if (!await this.verifyNonpayableAttempts(candidate.attempts)) return "postponed";
        return (await this.reducer.expireUnpaid(candidate.orderId, candidate.retryUntil)) ? "released" : "skipped";
      } catch (error) {
        this.logger.warn(JSON.stringify({ error: describe(error), event: "payment_expiry_postponed", orderId: candidate.orderId }));
        return "postponed";
      }
    });
  }

  private async verifyNonpayableAttempts(
    attempts: ReadonlyArray<{ id: string; providerOrderId: string | null; status: PaymentAttemptStatus }>,
  ): Promise<boolean> {
    for (const attempt of attempts) {
      if (!NONPAYABLE_ATTEMPT_STATUSES.includes(attempt.status)) return false;
      if (!attempt.providerOrderId) continue;
      const order = await this.port.getOrder(attempt.providerOrderId);
      const result = await this.reducer.applyObservation(attempt.id, order);
      const normalized = normalizeProviderStatus({ order, paidAmount: order.totalAmount });
      if (!NONPAYABLE_ATTEMPT_STATUSES.includes(normalized.attemptStatus)
        || result.decision === "attention" || result.decision === "incident" || result.ignoredReason === "stale") {
        return false;
      }
    }
    return true;
  }
}

function providerFailure(error: unknown): { httpStatus: number | null; providerCode: string | null; providerDetail: string | null } | undefined {
  if (!(error instanceof MercadoPagoOrdersError)) return undefined;
  return { httpStatus: error.httpStatus ?? null, providerCode: error.providerCode ?? null, providerDetail: error.providerDetail ?? null };
}

function describe(error: unknown): string {
  if (error instanceof MercadoPagoOrdersError) return `provider_${error.category}`;
  return error instanceof Error ? error.name : "unknown";
}
