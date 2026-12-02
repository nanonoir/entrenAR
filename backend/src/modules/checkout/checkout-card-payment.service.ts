import { ConflictException, Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";

import { ERROR_CODE } from "../../common/errors/api-error.response";
import { PaymentCircuitService } from "../payments/payment-circuit.service";
import { PaymentDispatchService } from "../payments/payment-dispatch.service";
import { PaymentStatusService, type PaymentOwner, type PaymentStatusView } from "../payments/payment-status.service";
import { attemptWakeRequest } from "../payments/scheduling/payment-attempt-wakeup";
import { PaymentSchedulingAdmission } from "../payments/scheduling/payment-scheduling-admission";
import type { CheckoutCardPaymentRequest } from "./checkout.schemas";
import { CheckoutCompletionService } from "./checkout-completion.service";
import type { CheckoutActorContext } from "./checkout-quote.service";
import { CheckoutSnapshotBuilder } from "./checkout-snapshot.builder";

/**
 * Card payment entrypoint: atomic placement first, then the provider call in the same request after the placement
 * transaction has committed, then the normalized status. Replays never dispatch twice.
 */
@Injectable()
export class CheckoutCardPaymentService {
  constructor(
    private readonly completionService: CheckoutCompletionService,
    private readonly snapshotBuilder: CheckoutSnapshotBuilder,
    private readonly dispatcher: PaymentDispatchService,
    private readonly statusService: PaymentStatusService,
    private readonly circuit: PaymentCircuitService,
    private readonly admission: PaymentSchedulingAdmission,
  ) {}

  async pay(input: CheckoutCardPaymentRequest, actor: CheckoutActorContext | undefined): Promise<PaymentStatusView> {
    const owner = this.owner(input, actor);
    if (this.admission.required) {
      const replay = await this.completionService.preflightCardOrder(input, actor, this.snapshotBuilder);
      if (replay) return this.statusService.viewOwnedOrder(replay.orderId, owner);
      this.assertCircuitClosed();
    }

    // Fail closed before anything is reserved; a null ticket means the in-process workers own the obligation.
    const attemptId = this.admission.required ? randomUUID() : undefined;
    const ticket = attemptId ? await this.admission.preadmit(attemptWakeRequest(attemptId), { privateAttempt: true }) : null;
    const placement = await this.completionService.placeCardOrder(
      input,
      actor,
      this.snapshotBuilder,
      {
        assertCut: async (transaction) => {
          this.assertCircuitClosed();
          await this.admission.assertCut(transaction, ticket);
        },
        ...(attemptId ? { attemptId } : {}),
      },
    ).catch(async (error: unknown) => {
      // Business conflicts thrown by the placement callback cannot have committed this attempt.
      if (error instanceof ConflictException) await this.admission.discardUnusedAttempt(ticket);
      throw error;
    });
    if (!placement.created) await this.admission.discardUnusedAttempt(ticket);

    const outcome = placement.created
      ? await this.dispatcher.dispatch({
          attemptId: placement.attemptId,
          card: input.card,
          ...(input.deviceId ? { deviceId: input.deviceId } : {}),
        })
      : null;

    return this.statusService.viewOwnedOrder(placement.orderId, owner, outcome?.challengeUrl);
  }

  /** The order bound to the caller's checkout (guest session) or, for customers, their latest pending card order. */
  async active(sessionToken: string | undefined, actor: CheckoutActorContext | undefined): Promise<PaymentStatusView | null> {
    return this.statusService.activeForOwner(this.owner({ sessionToken }, actor));
  }

  private assertCircuitClosed(): void {
    if (this.circuit.isOpen()) {
      throw new ConflictException({
        code: ERROR_CODE.PAYMENT_METHOD_UNAVAILABLE,
        message: "Card payments are temporarily unavailable.",
        ok: false,
      });
    }
  }

  private owner(input: { sessionToken?: string | undefined }, actor: CheckoutActorContext | undefined): PaymentOwner {
    return {
      ...(actor?.role ? { role: actor.role } : {}),
      ...(input.sessionToken ? { sessionToken: input.sessionToken } : {}),
      ...(actor?.userId ? { userId: actor.userId } : {}),
    };
  }
}
