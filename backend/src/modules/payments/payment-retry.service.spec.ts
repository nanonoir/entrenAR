import { ConfigService } from "@nestjs/config";

import { showcasePaymentsEnvironment } from "../../config/__fixtures__/showcase-payments.fixture";
import { loadAppConfig } from "../../config/app.config";
import type { Prisma } from "../../generated/prisma/client";
import { PaymentCircuitService } from "./payment-circuit.service";
import type { PaymentDispatchService } from "./payment-dispatch.service";
import { PaymentRetryService, type PaymentRetryInput } from "./payment-retry.service";
import type { PaymentStatusService } from "./payment-status.service";
import type { PaymentsTransaction } from "./payments-transaction";

const input: PaymentRetryInput = {
  card: {
    installments: 1,
    payerEmail: "synthetic@example.test",
    payerIdentification: { number: "12345678", type: "DNI" },
    paymentMethodId: "visa",
    token: "synthetic-card-token",
  },
  clientKey: "client-key",
  orderId: "order-1",
  owner: { sessionToken: "session-token" },
};

describe("showcase payment retry", () => {
  it("blocks new attempts when closed, but preserves idempotent recovery", async () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const transaction = {
      $queryRaw: jest.fn().mockResolvedValue([{ now }]),
      order: { findUniqueOrThrow: jest.fn().mockResolvedValue({ status: "PENDING" }) },
      orderPayment: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          amount: 100, currency: "ARS", id: "payment-1", provider: "MERCADOPAGO",
          retryUntil: new Date("2026-01-01T00:10:00Z"), status: "PENDING",
        }),
        update: jest.fn(),
      },
      paymentAttempt: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(({ data }) => ({ id: "attempt-2", requestHash: data.requestHash })),
        findFirst: jest.fn().mockResolvedValue({ attemptNumber: 1, status: "REJECTED" }),
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };
    const transactions: Pick<PaymentsTransaction, "run"> = {
      run: (callback) => callback(transaction as unknown as Prisma.TransactionClient),
    };
    const view = { orderId: input.orderId, status: "pending" };
    const status = { assertOwnedOrder: jest.fn(), viewOwnedOrder: jest.fn().mockResolvedValue(view) };
    const dispatcher = { dispatch: jest.fn() };
    const service = (env: Record<string, string | undefined>) => new PaymentRetryService(
      transactions as PaymentsTransaction,
      status as unknown as PaymentStatusService,
      dispatcher as unknown as PaymentDispatchService,
      new PaymentCircuitService(),
      new ConfigService(loadAppConfig(env)),
    );
    const closed = service({ ...showcasePaymentsEnvironment, MERCADOPAGO_SHOWCASE_PUBLIC_KEY_SHA256: undefined });

    await expect(closed.retry(input)).rejects.toMatchObject({ status: 409 });
    expect(transaction.paymentAttempt.create).not.toHaveBeenCalled();
    expect(dispatcher.dispatch).not.toHaveBeenCalled();

    await service(showcasePaymentsEnvironment).retry(input);
    expect(dispatcher.dispatch).toHaveBeenCalledWith({ attemptId: "attempt-2", card: input.card });
    transaction.paymentAttempt.findUnique.mockResolvedValue(transaction.paymentAttempt.create.mock.results[0]?.value);

    await expect(closed.retry(input)).resolves.toEqual(view);
    expect(status.viewOwnedOrder).toHaveBeenCalledWith(input.orderId, input.owner, undefined);
    expect(status.viewOwnedOrder).toHaveBeenCalledTimes(2);
    expect(transaction.paymentAttempt.create).toHaveBeenCalledTimes(1);
    expect(dispatcher.dispatch).toHaveBeenCalledTimes(1);
  });
});
