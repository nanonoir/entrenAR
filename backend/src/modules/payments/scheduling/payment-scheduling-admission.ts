import { ConflictException } from "@nestjs/common";

import { ERROR_CODE } from "../../../common/errors/api-error.response";
import type { ScheduledInvocation } from "./qstash.publisher";
import type { ScheduledWorkExecutor, ScheduleRequest } from "./scheduled-work.repository";

/** Obligation handed from pre-admission to the business transaction. */
export interface AdmissionTicket {
  readonly invocation: ScheduledInvocation;
}

export interface AdmissionStore {
  createOrReadForAdmission(request: ScheduleRequest): Promise<ScheduledInvocation | null>;
  lockPublished(executor: ScheduledWorkExecutor, invocation: ScheduledInvocation): Promise<boolean>;
}

export interface AdmissionPublisher {
  publishInvocation(invocation: ScheduledInvocation): Promise<boolean>;
}

export interface PaymentSchedulingAdmissionDeps {
  publisher: AdmissionPublisher;
  /**
   * True when the durable scheduler is the only wake-up mechanism. Then admission fails closed; when false the
   * legacy in-process workers own the obligation and admission is a pass-through.
   */
  required: boolean;
  store: AdmissionStore;
}

/**
 * Fail-closed admission for work that needs a durable wake-up. Two steps bracket the business transaction:
 *
 * 1. `preadmit` (before any reservation or CREATE): creates or reuses a matching pending deadline, without
 *    changing an existing obligation, then waits for broker acceptance.
 *    If either fails nothing was reserved, so the request is rejected cleanly. Never cancel on rejection or
 *    rollback: another request can rely on the same obligation, even the same generation.
 * 2. `assertCut` (inside the business transaction, after the shared mutation gate): locks the row and verifies the
 *    exact accepted generation has time left for the short transaction and its commit. The lock lasts until
 *    commit. A row orphaned by a rollback or crash is harmless: its handler finds no subject and completes.
 *
 * The broker stays a wake-up signal; the row remains the authority and recovery still repairs unpublished rows.
 */
export class PaymentSchedulingAdmission {
  constructor(private readonly deps: PaymentSchedulingAdmissionDeps) {}

  get required(): boolean {
    return this.deps.required;
  }

  async preadmit(request: ScheduleRequest): Promise<AdmissionTicket | null> {
    if (!this.deps.required) return null;
    try {
      const invocation = await this.deps.store.createOrReadForAdmission(request);
      if (invocation && await this.deps.publisher.publishInvocation(invocation)) return { invocation };
    } catch {
      throw unavailable();
    }
    throw unavailable();
  }

  /** Call inside the business transaction; throwing rolls it back. */
  async assertCut(transaction: ScheduledWorkExecutor, ticket: AdmissionTicket | null): Promise<void> {
    if (!this.deps.required) return;
    if (!ticket) throw unavailable();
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
