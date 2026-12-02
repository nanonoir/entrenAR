import { ConflictException, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash, randomUUID } from "node:crypto";

import { ERROR_CODE } from "../../common/errors/api-error.response";
import type { AppConfig } from "../../config/app.config";
import { isShowcaseMode, showcaseAllowsNewCardPayments } from "../../config/showcase.policy";
import {
  OrderStatus,
  PaymentAttemptStatus,
  PaymentProvider,
  PaymentStatus,
} from "../../generated/prisma/enums";
import type { Prisma } from "../../generated/prisma/client";
import { cardTokenDigest, type PaymentCardInput } from "./payment-card";
import { PaymentCircuitService } from "./payment-circuit.service";
import { PaymentDispatchService } from "./payment-dispatch.service";
import { isUnsettledAttempt } from "./payment-reducer";
import { PaymentStatusService, type PaymentOwner, type PaymentStatusView } from "./payment-status.service";
import { PaymentsTransaction, databaseNow, lockOrderAndPayment } from "./payments-transaction";
import { moneyString } from "./payment-request.builder";
import { attemptWakeRequest } from "./scheduling/payment-attempt-wakeup";
import { PaymentExpiryScheduling } from "./scheduling/payment-expiry-scheduling";
import { PaymentSchedulingAdmission } from "./scheduling/payment-scheduling-admission";

export interface PaymentRetryInput {
  card: PaymentCardInput;
  clientKey: string;
  deviceId?: string;
  orderId: string;
  owner: PaymentOwner;
}

/** Creates a new attempt inside the 10-minute rejected-retry window, serialized with expiry by the order/payment locks. */
@Injectable()
export class PaymentRetryService {
  constructor(
    private readonly transactions: PaymentsTransaction,
    private readonly status: PaymentStatusService,
    private readonly dispatcher: PaymentDispatchService,
    private readonly circuit: PaymentCircuitService,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly admission: PaymentSchedulingAdmission,
    private readonly expiry: PaymentExpiryScheduling,
  ) {}

  async retry(input: PaymentRetryInput): Promise<PaymentStatusView> {
    await this.status.assertOwnedOrder(input.orderId, input.owner);
    const requestHash = retryRequestHash(input);

    // Avoid broker work on replays and conflicts; placement repeats the checks under the same locks.
    if (this.admission.required) {
      const preflight = await this.transactions.run((transaction) => this.checkRetry(transaction, input, requestHash));
      if (preflight.replay) return this.status.viewOwnedOrder(input.orderId, input.owner);
    }
    const attemptId = randomUUID();
    const ticket = await this.admission.preadmit(attemptWakeRequest(attemptId), { privateAttempt: true });
    const placed = await this.transactions.run(async (transaction) => {
      const checked = await this.checkRetry(transaction, input, requestHash);
      if (checked.replay) return { attemptId: checked.replay.id, created: false };
      const { latest, payment } = checked;

      // Replays and ineligible requests above never need the wake-up; the cut lasts until commit.
      await this.admission.assertCut(transaction, ticket);
      const attempt = await transaction.paymentAttempt.create({
        data: {
          attemptNumber: latest.attemptNumber + 1,
          clientKey: input.clientKey,
          currency: payment.currency,
          expectedAmount: moneyString(payment.amount),
          id: attemptId,
          paymentId: payment.id,
          providerIdempotencyKey: randomUUID(),
          requestHash,
          status: PaymentAttemptStatus.SUBMITTING,
        },
      });
      await transaction.orderPayment.update({
        data: { activeAttemptId: attempt.id, retryUntil: null, rowVersion: { increment: 1 } },
        where: { id: payment.id },
      });
      await this.expiry.cancel(transaction, input.orderId);

      return { attemptId: attempt.id, created: true };
    }).catch(async (error: unknown) => {
      if (error instanceof ConflictException) await this.admission.discardUnusedAttempt(ticket);
      throw error;
    });

    if (!placed.created) await this.admission.discardUnusedAttempt(ticket);
    const outcome = placed.created
      ? await this.dispatcher.dispatch({
          attemptId: placed.attemptId,
          card: input.card,
          ...(input.deviceId ? { deviceId: input.deviceId } : {}),
        })
      : null;

    return this.status.viewOwnedOrder(input.orderId, input.owner, outcome?.challengeUrl);
  }

  private async checkRetry(transaction: Prisma.TransactionClient, input: PaymentRetryInput, requestHash: string) {
    await lockOrderAndPayment(transaction, input.orderId);
    const payment = await transaction.orderPayment.findUniqueOrThrow({ where: { orderId: input.orderId } });
    const replay = await transaction.paymentAttempt.findUnique({
      where: { paymentId_clientKey: { clientKey: input.clientKey, paymentId: payment.id } },
    });
    if (replay) {
      if (replay.requestHash !== requestHash) throw this.keyReused();
      return { replay };
    }
    if (this.circuit.isOpen()) {
      throw new ConflictException({
        code: ERROR_CODE.PAYMENT_METHOD_UNAVAILABLE,
        message: "Card payments are temporarily unavailable.",
        ok: false,
      });
    }
    if (isShowcaseMode({ showcaseMode: this.config.get("showcaseMode", { infer: true }) })
      && !showcaseAllowsNewCardPayments(this.config.get("mercadoPago", { infer: true }))) {
      throw this.unavailable();
    }

    const order = await transaction.order.findUniqueOrThrow({ where: { id: input.orderId } });
    const latest = await transaction.paymentAttempt.findFirst({
      orderBy: { attemptNumber: "desc" },
      where: { paymentId: payment.id },
    });
    const unsettled = await transaction.paymentAttempt.count({
      where: { paymentId: payment.id, status: { in: [PaymentAttemptStatus.SUBMITTING, PaymentAttemptStatus.UNKNOWN, PaymentAttemptStatus.PROCESSING, PaymentAttemptStatus.ACTION_REQUIRED] } },
    });
    const now = await databaseNow(transaction);
    if (order.status !== OrderStatus.PENDING
      || payment.provider !== PaymentProvider.MERCADOPAGO
      || payment.status !== PaymentStatus.PENDING
      || latest?.status !== PaymentAttemptStatus.REJECTED
      || isUnsettledAttempt(latest.status)
      || unsettled !== 0
      || payment.retryUntil === null
      || now >= payment.retryUntil) throw this.unavailable();
    return { latest, payment, replay: null };
  }

  private unavailable(): ConflictException {
    return new ConflictException({
      code: ERROR_CODE.PAYMENT_RETRY_UNAVAILABLE,
      message: "A new payment attempt is not available for this order.",
      ok: false,
    });
  }

  private keyReused(): ConflictException {
    return new ConflictException({
      code: ERROR_CODE.IDEMPOTENCY_KEY_REUSED,
      message: "The idempotency key was already used for another request.",
      ok: false,
    });
  }
}

function retryRequestHash(input: PaymentRetryInput): string {
  const payload = JSON.stringify([
    "mp-card-retry",
    input.orderId,
    cardTokenDigest(input.card.token),
    input.card.paymentMethodId,
    input.card.installments,
    input.card.payerIdentification.type,
    input.card.payerIdentification.number,
    input.card.payerEmail,
  ]);
  return createHash("sha256").update(payload).digest("hex");
}
