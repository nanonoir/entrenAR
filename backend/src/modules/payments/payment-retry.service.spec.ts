import { ConfigService } from "@nestjs/config";

import { showcasePaymentsEnvironment } from "../../config/__fixtures__/showcase-payments.fixture";
import { loadAppConfig } from "../../config/app.config";
import type { Prisma } from "../../generated/prisma/client";
import { PaymentCircuitService } from "./payment-circuit.service";
import type { PaymentDispatchService } from "./payment-dispatch.service";
import { PaymentRetryService, type PaymentRetryInput } from "./payment-retry.service";
import type { PaymentStatusService } from "./payment-status.service";
import type { PaymentExpiryScheduling } from "./scheduling/payment-expiry-scheduling";
import { PaymentSchedulingAdmission, type PaymentSchedulingAdmissionDeps } from "./scheduling/payment-scheduling-admission";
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

const passThrough = new PaymentSchedulingAdmission({
  publisher: { publishInvocation: jest.fn() },
  mode: "workers",
  store: { createOrReadForAdmission: jest.fn(), discardUnboundAttempt: jest.fn(), lockPublished: jest.fn() },
});

describe("payment retry scheduling admission", () => {
  function build(overrides: { mode?: PaymentSchedulingAdmissionDeps["mode"]; lockPublished?: jest.Mock; publish?: jest.Mock } = {}) {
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
        create: jest.fn(({ data }) => ({ id: data.id, requestHash: data.requestHash })),
        findFirst: jest.fn().mockResolvedValue({ attemptNumber: 1, status: "REJECTED" }),
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };
    const run = jest.fn((callback: (client: Prisma.TransactionClient) => unknown) => callback(transaction as unknown as Prisma.TransactionClient));
    const invocation = { deadline: new Date(), generation: 1, id: "abcDEF0123456789_-xyz", kind: "reconcile" as const };
    const store = {
      createOrReadForAdmission: jest.fn().mockResolvedValue(invocation),
      discardUnboundAttempt: jest.fn().mockResolvedValue(undefined),
      lockPublished: overrides.lockPublished ?? jest.fn().mockResolvedValue(true),
    };
    const admission = new PaymentSchedulingAdmission({
      publisher: { publishInvocation: overrides.publish ?? jest.fn().mockResolvedValue(true) },
      mode: overrides.mode ?? "durable",
      store,
    });
    const dispatcher = { dispatch: jest.fn() };
    const expiry = { cancel: jest.fn() };
    const status = { assertOwnedOrder: jest.fn(), viewOwnedOrder: jest.fn().mockResolvedValue({}) };
    const service = new PaymentRetryService(
      { run } as unknown as PaymentsTransaction,
      status as unknown as PaymentStatusService,
      dispatcher as unknown as PaymentDispatchService,
      new PaymentCircuitService(),
      new ConfigService(loadAppConfig(showcasePaymentsEnvironment)),
      admission,
      expiry as unknown as PaymentExpiryScheduling,
    );
    return { dispatcher, expiry, invocation, run, service, status, store, transaction };
  }

  it("admits the wake-up first and creates the attempt under the pre-admitted id after the cut", async () => {
    const { dispatcher, expiry, service, store, transaction } = build();

    await service.retry(input);

    const request = store.createOrReadForAdmission.mock.calls[0]?.[0];
    expect(request).toMatchObject({ kind: "reconcile" });
    expect(store.lockPublished).toHaveBeenCalledWith(transaction, expect.objectContaining({ kind: "reconcile" }));
    expect(transaction.paymentAttempt.create.mock.calls[0]?.[0].data.id).toBe(request.subjectKey);
    expect(expiry.cancel).toHaveBeenCalledWith(transaction, input.orderId);
    expect(dispatcher.dispatch).toHaveBeenCalledWith({ attemptId: request.subjectKey, card: input.card });
  });

  it("rejects after preflight but before placement when the broker does not accept the wake-up", async () => {
    const { dispatcher, invocation, run, service, store, transaction } = build({ publish: jest.fn().mockResolvedValue(false) });

    await expect(service.retry(input)).rejects.toMatchObject({ response: { code: "PAYMENT_METHOD_UNAVAILABLE" } });
    expect(run).toHaveBeenCalledTimes(1);
    expect(transaction.paymentAttempt.create).not.toHaveBeenCalled();
    expect(store.discardUnboundAttempt).toHaveBeenCalledWith(invocation);
    expect(dispatcher.dispatch).not.toHaveBeenCalled();
  });

  it("rolls back without creating an attempt when the cut finds no live generation", async () => {
    const { dispatcher, service, transaction } = build({ lockPublished: jest.fn().mockResolvedValue(false) });

    await expect(service.retry(input)).rejects.toMatchObject({ response: { code: "PAYMENT_METHOD_UNAVAILABLE" } });
    expect(transaction.paymentAttempt.create).not.toHaveBeenCalled();
    expect(dispatcher.dispatch).not.toHaveBeenCalled();
  });

  it("rejects a reused key or ineligible retry before allocating broker work", async () => {
    const { service, store, transaction } = build({ publish: jest.fn().mockRejectedValue(new Error("offline")) });
    transaction.paymentAttempt.findUnique.mockResolvedValueOnce({ id: "attempt-1", requestHash: "other" });
    await expect(service.retry(input)).rejects.toMatchObject({ response: { code: "IDEMPOTENCY_KEY_REUSED" } });

    transaction.paymentAttempt.count.mockResolvedValue(1);
    await expect(service.retry(input)).rejects.toMatchObject({ response: { code: "PAYMENT_RETRY_UNAVAILABLE" } });
    expect(store.createOrReadForAdmission).not.toHaveBeenCalled();
  });

  it("rechecks eligibility under the placement locks after preadmission", async () => {
    const { invocation, service, store, transaction } = build();
    transaction.paymentAttempt.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);

    await expect(service.retry(input)).rejects.toMatchObject({ response: { code: "PAYMENT_RETRY_UNAVAILABLE" } });
    expect(transaction.paymentAttempt.count).toHaveBeenCalledTimes(2);
    expect(store.discardUnboundAttempt).toHaveBeenCalledWith(invocation);
    expect(transaction.paymentAttempt.create).not.toHaveBeenCalled();
  });

  it("replays without recovery, but cannot create a new attempt without it", async () => {
    const working = build();
    await working.service.retry(input);
    const blocked = build({ mode: "unavailable" });
    blocked.transaction.paymentAttempt.findUnique.mockResolvedValueOnce(working.transaction.paymentAttempt.create.mock.results[0]?.value);

    await expect(blocked.service.retry(input)).resolves.toEqual({});
    await expect(blocked.service.retry(input)).rejects.toMatchObject({ response: { code: "PAYMENT_METHOD_UNAVAILABLE" } });
    expect(blocked.store.createOrReadForAdmission).not.toHaveBeenCalled();
    expect(blocked.dispatcher.dispatch).not.toHaveBeenCalled();
  });
});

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
      passThrough,
      { cancel: jest.fn() } as unknown as PaymentExpiryScheduling,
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
