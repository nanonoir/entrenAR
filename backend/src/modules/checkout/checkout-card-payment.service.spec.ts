import { loadAppConfig } from "../../config/app.config";
import { showcasePaymentsEnvironment } from "../../config/__fixtures__/showcase-payments.fixture";
import { loadSchedulerRuntime } from "../payments/scheduling/scheduler.config";
import type { PaymentCircuitService } from "../payments/payment-circuit.service";
import type { PaymentDispatchService } from "../payments/payment-dispatch.service";
import type { PaymentStatusService } from "../payments/payment-status.service";
import { PaymentSchedulingAdmission, paymentAdmissionMode, type PaymentSchedulingAdmissionDeps } from "../payments/scheduling/payment-scheduling-admission";
import type { CheckoutCardPaymentRequest } from "./checkout.schemas";
import { CheckoutCardPaymentService } from "./checkout-card-payment.service";
import type { CheckoutCompletionService } from "./checkout-completion.service";
import type { CheckoutSnapshotBuilder } from "./checkout-snapshot.builder";

const INVOCATION = { deadline: new Date(), generation: 1, id: "abcDEF0123456789_-xyz", kind: "reconcile" as const };
const input = { card: { token: "synthetic-token" }, sessionToken: "session-token" } as unknown as CheckoutCardPaymentRequest;

function build(options: { circuitOpen?: boolean; publish?: jest.Mock; mode?: PaymentSchedulingAdmissionDeps["mode"] } = {}) {
  const store = {
    createOrReadForAdmission: jest.fn().mockResolvedValue(INVOCATION),
    discardUnboundAttempt: jest.fn().mockResolvedValue(undefined),
    lockPublished: jest.fn().mockResolvedValue(true),
  };
  const publish = options.publish ?? jest.fn().mockResolvedValue(true);
  const admission = new PaymentSchedulingAdmission({
    publisher: { publishInvocation: publish },
    mode: options.mode ?? "durable",
    store,
  });
  const completion = {
    placeCardOrder: jest.fn().mockResolvedValue({ attemptId: "a", created: true, orderId: "o" }),
    preflightCardOrder: jest.fn().mockResolvedValue(null),
  };
  const dispatcher = { dispatch: jest.fn() };
  const status = { viewOwnedOrder: jest.fn().mockResolvedValue({}) };
  const service = new CheckoutCardPaymentService(
    completion as unknown as CheckoutCompletionService,
    {} as CheckoutSnapshotBuilder,
    dispatcher as unknown as PaymentDispatchService,
    status as unknown as PaymentStatusService,
    { isOpen: () => options.circuitOpen ?? false } as unknown as PaymentCircuitService,
    admission,
  );
  return { completion, dispatcher, publish, service, status, store };
}

describe("CheckoutCardPaymentService scheduling admission", () => {
  it("admits the wake-up before placement and hands the cut and attempt id to the transaction", async () => {
    const { completion, service, store } = build();

    await service.pay(input, undefined);

    const request = store.createOrReadForAdmission.mock.calls[0]?.[0];
    const admission = completion.placeCardOrder.mock.calls[0]?.[3];
    expect(request).toMatchObject({ kind: "reconcile" });
    expect(completion.preflightCardOrder.mock.invocationCallOrder[0]).toBeLessThan(store.createOrReadForAdmission.mock.invocationCallOrder[0]!);
    expect(admission.attemptId).toBe(request.subjectKey);
    const transaction = { $queryRaw: jest.fn() };
    await admission.assertCut(transaction);
    expect(store.lockPublished).toHaveBeenCalledWith(transaction, INVOCATION);
  });

  it("rejects without placing anything when the broker does not accept the wake-up", async () => {
    const { completion, service } = build({ publish: jest.fn().mockResolvedValue(false) });

    await expect(service.pay(input, undefined)).rejects.toMatchObject({ response: { code: "PAYMENT_METHOD_UNAVAILABLE" } });
    expect(completion.placeCardOrder).not.toHaveBeenCalled();
  });

  it("rejects with Sandbox opted in on Vercel when no QStash scheduler is configured", async () => {
    const config = loadAppConfig({
      ...showcasePaymentsEnvironment, VERCEL: "1", SHOWCASE_SANDBOX_PAYMENTS: "enabled", NODE_ENV: "production",
    });
    const mode = paymentAdmissionMode(loadSchedulerRuntime({}), config.paymentWorkersEnabled === true, true);
    expect(config.mercadoPago).toBeDefined();
    expect(config.paymentWorkersEnabled).toBe(false);
    expect(mode).toBe("unavailable");

    const { completion, publish, service, store } = build({ mode });
    await expect(service.pay(input, undefined)).rejects.toMatchObject({ response: { code: "PAYMENT_METHOD_UNAVAILABLE" } });
    expect(completion.placeCardOrder).not.toHaveBeenCalled();
    expect(store.createOrReadForAdmission).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("keeps the legacy placement untouched while the scheduler is off", async () => {
    const { completion, service, store } = build({ mode: "workers" });

    await service.pay(input, undefined);

    expect(store.createOrReadForAdmission).not.toHaveBeenCalled();
    expect(completion.preflightCardOrder).not.toHaveBeenCalled();
    expect(completion.placeCardOrder.mock.calls[0]?.[3].attemptId).toBeUndefined();
  });

  it("replays without touching the broker or dispatch, even when recovery is unavailable and the circuit is open", async () => {
    const { completion, dispatcher, service, status, store } = build({ circuitOpen: true, mode: "unavailable" });
    completion.preflightCardOrder.mockResolvedValue({ attemptId: "a", created: false, orderId: "o" });

    await service.pay(input, undefined);

    expect(status.viewOwnedOrder).toHaveBeenCalledWith("o", { sessionToken: input.sessionToken });
    expect(store.createOrReadForAdmission).not.toHaveBeenCalled();
    expect(completion.placeCardOrder).not.toHaveBeenCalled();
    expect(dispatcher.dispatch).not.toHaveBeenCalled();
  });

  it("returns the known preflight conflict instead of encountering broker failure", async () => {
    const { completion, publish, service, store } = build({ publish: jest.fn().mockRejectedValue(new Error("offline")) });
    completion.preflightCardOrder.mockRejectedValue(new ConflictException({ code: "IDEMPOTENCY_KEY_REUSED" }));

    await expect(service.pay(input, undefined)).rejects.toMatchObject({ response: { code: "IDEMPOTENCY_KEY_REUSED" } });
    expect(publish).not.toHaveBeenCalled();
    expect(store.createOrReadForAdmission).not.toHaveBeenCalled();
  });

  it("discards the losing admission on a transactional replay", async () => {
    const { completion, dispatcher, service, store } = build();
    completion.placeCardOrder.mockResolvedValue({ attemptId: "winner", created: false, orderId: "o" });

    await service.pay(input, undefined);

    expect(store.discardUnboundAttempt).toHaveBeenCalledWith(INVOCATION);
    expect(dispatcher.dispatch).not.toHaveBeenCalled();
  });
});
import { ConflictException } from "@nestjs/common";
