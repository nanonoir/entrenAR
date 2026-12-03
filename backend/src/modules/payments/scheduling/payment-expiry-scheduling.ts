import type { QStashConfig } from "./qstash.config";
import { publishScheduledInvocation, type ScheduledInvocation, type ScheduledInvocationIdentity } from "./qstash.publisher";
import type { ScheduledWorkExecutor, ScheduledWorkRepository } from "./scheduled-work.repository";

/** The retry window and its wake commit together; HTTP publication is strictly post-commit. */
export class PaymentExpiryScheduling {
  constructor(
    private readonly repository: Pick<ScheduledWorkRepository,
      "schedule" | "cancel" | "expiryToPublishByAttempt" | "expiryToPublishByReconcileWake" | "markPublished">,
    private readonly config: QStashConfig | null,
    private readonly send = publishScheduledInvocation,
  ) {}

  schedule(transaction: ScheduledWorkExecutor, orderId: string, deadline: Date): Promise<ScheduledInvocation> {
    return this.repository.schedule(transaction, { deadline, kind: "expire", subjectKey: orderId });
  }

  async cancel(transaction: ScheduledWorkExecutor, orderId: string): Promise<void> {
    await this.repository.cancel(transaction, "expire", orderId);
  }

  /** Transport failure cannot roll back an already committed reduction; the previous wake can repair it. */
  async publish(invocation: ScheduledInvocation): Promise<void> {
    if (!this.config) return;
    try {
      if ((await this.send(this.config, invocation)).ok) await this.repository.markPublished(invocation);
    } catch {
      // Keep the generation unpublished so its predecessor can retry it.
    }
  }

  /** Do not retire a predecessor until any current expiry generation is accepted or no longer needed. */
  async flushForAttempt(attemptId: string): Promise<boolean> {
    try {
      const pending = await this.repository.expiryToPublishByAttempt(attemptId);
      if (pending === "absent") return false;
      if (!pending) return true;
      await this.publish(pending);
      return (await this.repository.expiryToPublishByAttempt(attemptId)) === null;
    } catch {
      return false;
    }
  }

  async repairLeasedWake(identity: ScheduledInvocationIdentity): Promise<void> {
    const pending = await this.repository.expiryToPublishByReconcileWake(identity);
    if (pending && pending !== "absent") await this.publish(pending);
  }
}
