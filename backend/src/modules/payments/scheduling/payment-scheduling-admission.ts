import { ConflictException } from "@nestjs/common";

import { ERROR_CODE } from "../../../common/errors/api-error.response";
import type { ScheduledInvocation } from "./qstash.publisher";
import type { ScheduledWorkExecutor, ScheduleRequest } from "./scheduled-work.repository";
import type { SchedulerRuntime } from "./scheduler.config";

/** Obligation handed from pre-admission to the business transaction. */
export interface AdmissionTicket {
  readonly invocation: ScheduledInvocation;
}

export interface AdmissionStore {
  createOrReadForAdmission(request: ScheduleRequest): Promise<ScheduledInvocation | null>;
  discardUnboundAttempt(invocation: ScheduledInvocation): Promise<void>;
  lockPublished(executor: ScheduledWorkExecutor, invocation: ScheduledInvocation): Promise<boolean>;
}

export interface AdmissionPublisher {
  publishInvocation(invocation: ScheduledInvocation): Promise<boolean>;
}

export interface PaymentSchedulingAdmissionDeps {
  publisher: AdmissionPublisher;
  mode: "workers" | "durable" | "unavailable";
  store: AdmissionStore;
}

export function paymentAdmissionMode(
  runtime: SchedulerRuntime, workersEnabled: boolean, hasPaymentHandlers: boolean,
): PaymentSchedulingAdmissionDeps["mode"] {
  if (!runtime.paymentsEnabled) return workersEnabled ? "workers" : "unavailable";
  return runtime.qstash && runtime.cronSecret && hasPaymentHandlers ? "durable" : "unavailable";
}

/**
 * Fail-closed admission for work that needs a durable wake-up. Two steps bracket the business transaction:
 *
 * 1. `preadmit` (before any reservation or CREATE): creates or reuses a matching pending deadline, without
 *    changing an existing obligation, then waits for broker acceptance.
 *    If either fails nothing was reserved, so the request is rejected cleanly. A private attempt id may
 *    be discarded when no business transaction could have used it; shared obligations never are.
 * 2. `assertCut` (inside the business transaction, after the shared mutation gate): locks the row and verifies the
 *    exact accepted generation has time left for the short transaction and its commit. The lock lasts until
 *    commit. A row orphaned by a rollback or crash is harmless: its handler finds no subject and completes.
 *
 * The broker stays a wake-up signal; the row remains the authority and recovery still repairs unpublished rows.
 */
export class PaymentSchedulingAdmission {
  constructor(private readonly deps: PaymentSchedulingAdmissionDeps) {}

  get required(): boolean {
    return this.deps.mode !== "workers";
  }

  async preadmit(request: ScheduleRequest, options?: { privateAttempt?: true }): Promise<AdmissionTicket | null> {
    if (!this.required) return null;
    if (this.deps.mode !== "durable") throw unavailable();
    let invocation: ScheduledInvocation | null = null;
    try {
      invocation = await this.deps.store.createOrReadForAdmission(request);
      if (invocation && await this.deps.publisher.publishInvocation(invocation)) return { invocation };
    } catch {
      // Publication or its bookkeeping may have failed; there is still no business transaction for this id.
    }
    if (options?.privateAttempt && invocation) await this.discardUnusedAttempt({ invocation });
    throw unavailable();
  }

  /** Best effort for a caller-owned attempt id, only when no placement used it (not an ambiguous commit). */
  async discardUnusedAttempt(ticket: AdmissionTicket | null): Promise<void> {
    if (ticket) await this.deps.store.discardUnboundAttempt(ticket.invocation).catch(() => undefined);
  }

  /** Call inside the business transaction; throwing rolls it back. */
  async assertCut(transaction: ScheduledWorkExecutor, ticket: AdmissionTicket | null): Promise<void> {
    if (!this.required) return;
    if (this.deps.mode !== "durable" || !ticket) throw unavailable();
    const live = await this.deps.store.lockPublished(transaction, ticket.invocation);
    if (!live) throw unavailable();
  }
}

function unavailable(): ConflictException {
  return new ConflictException({
    code: ERROR_CODE.PAYMENT_METHOD_UNAVAILABLE,
    message: "Card payments are temporarily unavailable.",
    ok: false,
  });
}
