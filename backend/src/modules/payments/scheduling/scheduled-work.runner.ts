import type { QStashConfig } from "./qstash.config";
import {
  publishScheduledInvocation,
  type PublishResult,
  type ScheduledInvocation,
  type ScheduledInvocationIdentity,
  type ScheduledInvocationKind,
} from "./qstash.publisher";
import { verifyQStashRequest, type QStashVerificationInput } from "./qstash.verifier";
import { SCHEDULED_WORK_MAX_CLAIM_BATCH, type ScheduledWorkClaim, type ScheduledWorkRepository } from "./scheduled-work.repository";

export const SCHEDULED_WORK_RECOVERY_BATCH = 10;
export const SCHEDULED_WORK_RECOVERY_BUDGET_MS = 20_000;

/**
 * What a kind-specific handler decided. The handler performs the business effect idempotently under its own
 * guards (it must never create or charge a payment as a side effect of being redelivered); the runner only
 * persists the outcome through the fenced repository writes.
 */
export type ScheduledWorkOutcome =
  | { type: "done" }
  | { type: "retry_delivery" }
  | { type: "retry"; at: Date; reason?: string }
  | { type: "fail"; reason: string };

export interface ScheduledWorkHandler {
  handle(claim: ScheduledWorkClaim): Promise<ScheduledWorkOutcome>;
  /** Optional publication-only repair while an earlier delivery still owns the effect lease. */
  repairLeased?(identity: ScheduledInvocationIdentity): Promise<void>;
}

export type RetryReason = "early" | "leased" | "lease_lost" | "handler_error" | "no_handler" | "publish_failed" | "unavailable";

/**
 * ACK requires a terminal result, a replacement accepted by the broker, or proof the wake-up is obsolete.
 * A bare reschedule in the database is not enough: a redelivery must still repair the publication gap.
 */
export type DeliveryResult =
  | { ack: true; status: "completed" | "rescheduled" | "failed" | "stale" }
  | { ack: false; status: "rejected" }
  | { ack: false; status: "retry"; reason: RetryReason };

export interface ScheduledWorkRunnerDeps {
  /** Null when scheduling configuration is missing or invalid: deliveries are rejected, nothing is published. */
  config: QStashConfig | null;
  handlers: Partial<Record<ScheduledInvocationKind, ScheduledWorkHandler>>;
  now?: () => number;
  publish?: (config: QStashConfig, invocation: ScheduledInvocation) => Promise<PublishResult>;
  repository: ScheduledWorkRepository;
}

export interface RecoverySummary {
  processed: number;
  processingRetries: number;
  published: number;
  unpublishedFailures: number;
  /** Runnable backlog at the end of this pass. Live leases become due only when they expire. */
  backlog: { due: boolean; unpublished: boolean };
  needsContinuation: boolean;
  budgetExhausted: boolean;
}

/**
 * Internal orchestration of ScheduledWork over the broker. Not exposed by any route: a future consumer
 * endpoint only forwards the raw body and signature to `deliver`.
 */
export class ScheduledWorkRunner {
  private readonly now: () => number;
  private readonly publish: (config: QStashConfig, invocation: ScheduledInvocation) => Promise<PublishResult>;

  constructor(private readonly deps: ScheduledWorkRunnerDeps) {
    this.now = deps.now ?? Date.now;
    this.publish = deps.publish ?? ((config, invocation) => publishScheduledInvocation(config, invocation));
  }

  /** Verified broker delivery. The broker message is only a wake-up for (id, generation, kind). */
  async deliver(input: Omit<QStashVerificationInput, "nowMs" | "url">): Promise<DeliveryResult> {
    const { config } = this.deps;
    if (!config) return { ack: false, status: "rejected" };
    const verified = verifyQStashRequest(config, { ...input, nowMs: this.now(), url: config.consumerUrl });
    if (!verified.ok) return { ack: false, status: "rejected" };
    return this.consume(verified.invocation);
  }

  /** Publishes a persisted generation and records acceptance. False leaves it for `recover`. */
  async publishInvocation(invocation: ScheduledInvocation): Promise<boolean> {
    const { config } = this.deps;
    if (!config) return false;
    const result = await this.publish(config, invocation).catch(() => undefined);
    if (!result?.ok) return false;
    await this.deps.repository.markPublished(invocation);
    return true;
  }

  /**
   * One bounded recovery pass. Interleave publication and due work so neither queue blocks the other for
   * the whole batch. Stop starting work at the soft budget; await any in-flight effect and fenced write.
   * The caller owns bounded continuation (back off on failures). Claims are safe concurrently with deliveries.
   */
  async recover(limit = SCHEDULED_WORK_RECOVERY_BATCH): Promise<RecoverySummary> {
    const { repository } = this.deps;
    const batch = Number.isFinite(limit)
      ? Math.min(Math.max(Math.trunc(limit), 1), SCHEDULED_WORK_MAX_CLAIM_BATCH)
      : SCHEDULED_WORK_RECOVERY_BATCH;
    const stopAt = this.now() + SCHEDULED_WORK_RECOVERY_BUDGET_MS;
    const due = await repository.dueCandidates(batch);
    const unpublished = await repository.unpublished(batch);
    const claimedGenerations = new Map<string, number>();
    let processed = 0;
    let processingRetries = 0;
    let published = 0;
    let unpublishedFailures = 0;
    for (let index = 0; index < Math.max(due.length, unpublished.length); index += 1) {
      if (this.now() >= stopAt) break;
      const identity = due[index];
      if (identity) {
        const claim = await repository.claim(identity);
        if (claim) {
          claimedGenerations.set(claim.id, claim.generation);
          processed += 1;
          if (!(await this.execute(claim)).ack) processingRetries += 1;
        }
      }
      if (this.now() >= stopAt) break;
      const invocation = unpublished[index];
      // A generation handled locally no longer needs this snapshot's wake-up.
      if (invocation && claimedGenerations.get(invocation.id) !== invocation.generation) {
        if (await this.publishInvocation(invocation).catch(() => false)) published += 1;
        else unpublishedFailures += 1;
      }
    }
    const budgetExhausted = this.now() >= stopAt;
    const backlog = await repository.recoveryBacklog();
    return {
      processed, processingRetries, published, unpublishedFailures, backlog, budgetExhausted,
      needsContinuation: backlog.due || backlog.unpublished,
    };
  }

  private async consume(identity: ScheduledInvocationIdentity): Promise<DeliveryResult> {
    const { repository } = this.deps;
    let claim: ScheduledWorkClaim | null;
    try {
      claim = await repository.claim(identity);
      if (!claim) {
        const state = await repository.inspect(identity);
        if (typeof state === "object") return await this.repairPublication(identity, state.unpublished, "stale");
        if (state === "stale") return { ack: true, status: "stale" };
        if (state === "early") return { ack: false, status: "retry", reason: "early" };
        if (state === "leased") {
          await this.deps.handlers[identity.kind]?.repairLeased?.(identity);
          return { ack: false, status: "retry", reason: "leased" };
        }
        // Became due between the two reads: let the broker retry rather than guess.
        return { ack: false, status: "retry", reason: "unavailable" };
      }
    } catch {
      return { ack: false, status: "retry", reason: "unavailable" };
    }
    return this.execute(claim);
  }

  private async execute(claim: ScheduledWorkClaim): Promise<DeliveryResult> {
    const { repository } = this.deps;
    try {
      const handler = this.deps.handlers[claim.kind];
      // Missing or throwing handlers must not abandon the obligation, even after many claims.
      // The persisted attempt count and lease remain for recovery; only a handler can decide terminal failure.
      if (!handler) return { ack: false, status: "retry", reason: "no_handler" };

      let outcome: ScheduledWorkOutcome;
      try {
        outcome = await handler.handle(claim);
      } catch {
        // The effect may have partly happened; the guarded handler is idempotent and lease expiry reopens it.
        return { ack: false, status: "retry", reason: "handler_error" };
      }

      // Persist the next intention first; only a successful fenced write allows an acknowledgement.
      if (outcome.type === "done") {
        return (await repository.complete(claim))
          ? { ack: true, status: "completed" }
          : { ack: false, status: "retry", reason: "lease_lost" };
      }
      if (outcome.type === "fail") {
        return (await repository.fail(claim, outcome.reason))
          ? { ack: true, status: "failed" }
          : { ack: false, status: "retry", reason: "lease_lost" };
      }
      if (outcome.type === "retry_delivery") {
        // The predecessor must stay live until its dependent publication is confirmed. Requeue this same
        // generation so a broker retry can reclaim immediately instead of spending retries on our own lease.
        return (await repository.requeueDelivery(claim))
          ? { ack: false, status: "retry", reason: "publish_failed" }
          : { ack: false, status: "retry", reason: "lease_lost" };
      }
      if (!(await repository.retry(claim, outcome.at, outcome.reason))) {
        return { ack: false, status: "retry", reason: "lease_lost" };
      }
      const state = await repository.inspect(claim);
      if (typeof state === "object") return await this.repairPublication(claim, state.unpublished, "rescheduled");
      return state === "stale"
        ? { ack: true, status: "rescheduled" }
        : { ack: false, status: "retry", reason: "unavailable" };
    } catch {
      return { ack: false, status: "retry", reason: "unavailable" };
    }
  }

  private async repairPublication(
    original: ScheduledInvocationIdentity, replacement: ScheduledInvocation, status: "stale" | "rescheduled",
  ): Promise<DeliveryResult> {
    if (!(await this.publishInvocation(replacement))) {
      return { ack: false, status: "retry", reason: "publish_failed" };
    }
    // A concurrent reschedule can supersede the published generation during the broker request.
    // Do not chase an unbounded chain in one delivery: the next redelivery will repair the latest row.
    return (await this.deps.repository.inspect(original)) === "stale"
      ? { ack: true, status }
      : { ack: false, status: "retry", reason: "publish_failed" };
  }
}
