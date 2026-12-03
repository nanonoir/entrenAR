import { PaymentAttemptStatus } from "../../generated/prisma/enums";
import { failedOrder, processingOrder } from "./mercadopago/__fixtures__/orders.fixtures";
import { MERCADOPAGO_ERROR_CATEGORY, MercadoPagoOrdersError } from "./mercadopago/mercadopago-orders.port";
import { toMercadoPagoOrder } from "./mercadopago/mercadopago-orders.schemas";
import { PaymentReconciliationService } from "./payment-reconciliation.service";

const VERIFIED_REJECTED = { ...toMercadoPagoOrder(failedOrder), id: "ORD1" };
const EXPIRED_WINDOW = new Date("2026-10-21T11:00:00Z");

function harness() {
  const now = new Date("2026-10-21T12:00:00.000Z");
  const prisma = {
    $queryRaw: jest.fn(),
    orderPayment: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn() },
    paymentAttempt: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const repository = { databaseNow: jest.fn().mockResolvedValue(now), unresolvedAttemptsWithoutProviderOrder: jest.fn() };
  const reducer = { applyObservation: jest.fn(), expireUnpaid: jest.fn(), flagAttention: jest.fn(), markUnknown: jest.fn() };
  const port = { createOrder: jest.fn(), getOrder: jest.fn(), searchOrders: jest.fn() };
  const service = new PaymentReconciliationService(prisma as never, repository as never, reducer as never, port as never);
  return { now, port, prisma, reducer, repository, service };
}

describe("PaymentReconciliationService", () => {
  it("returns a deferred financial claim under its fence without rescheduling or reading the provider", async () => {
    const { port, prisma, service } = harness();
    prisma.$queryRaw.mockResolvedValue([{ id: "attempt-1", providerOrderId: "ORD1", reconcileFence: 3 }]);
    const claim = jest.spyOn(service, "claimDue");
    await expect(service.reconcileFinancialDueOne(() => {
      expect(claim).toHaveBeenCalledWith("financial", 1);
      return false;
    })).resolves.toBe("deferred");
    expect(port.getOrder).not.toHaveBeenCalled();
    expect(prisma.paymentAttempt.updateMany).toHaveBeenCalledWith({
      data: { reconcileLeaseUntil: null },
      where: { id: "attempt-1", reconcileFence: 3 },
    });
  });

  it("never releases stock when a search finds nothing for an UNKNOWN attempt", async () => {
    const { port, prisma, reducer, service } = harness();
    prisma.paymentAttempt.findUnique
      .mockResolvedValueOnce({ payment: { orderId: "order-1" } })
      .mockResolvedValueOnce({ payment: { reviewStartedAt: null }, status: PaymentAttemptStatus.UNKNOWN, submittedAt: new Date("2026-10-21T10:00:00.000Z") });
    port.searchOrders.mockResolvedValue([]);

    const outcome = await service.reconcileClaimed({ id: "attempt-1", providerOrderId: null, reconcileFence: 3 });

    expect(outcome).toBe("unresolved");
    expect(port.getOrder).not.toHaveBeenCalled();
    expect(reducer.applyObservation).not.toHaveBeenCalled();
    expect(reducer.expireUnpaid).not.toHaveBeenCalled();
    const [{ data, where }] = prisma.paymentAttempt.updateMany.mock.calls[0] as [{ data: Record<string, unknown>; where: Record<string, unknown> }];
    expect(where).toEqual({ id: "attempt-1", reconcileFence: 3 });
    expect(data["reconcileLeaseUntil"]).toBeNull();
    expect((data["nextReconcileAt"] as Date).getTime() - new Date("2026-10-21T12:00:00.000Z").getTime()).toBe(5 * 60_000);
  });

  it("applies the single unmatched provider order found by external reference, with the claim fence", async () => {
    const { port, prisma, reducer, repository, service } = harness();
    prisma.paymentAttempt.findUnique
      .mockResolvedValueOnce({ payment: { orderId: "order-1" } })
      .mockResolvedValueOnce({ payment: { reviewStartedAt: null }, status: PaymentAttemptStatus.PROCESSING, submittedAt: new Date("2026-10-21T11:59:00.000Z") });
    const found = { externalReference: "order-1", id: "ORD1" };
    port.searchOrders.mockResolvedValue([found, { externalReference: "other", id: "ORD2" }]);
    port.getOrder.mockResolvedValue(found);
    prisma.paymentAttempt.findMany.mockResolvedValue([]);
    repository.unresolvedAttemptsWithoutProviderOrder.mockResolvedValue([{ id: "attempt-1" }]);
    reducer.applyObservation.mockResolvedValue({});

    expect(await service.reconcileClaimed({ id: "attempt-1", providerOrderId: null, reconcileFence: 4 })).toBe("applied");
    expect(port.getOrder).toHaveBeenCalledWith("ORD1");
    expect(reducer.applyObservation).toHaveBeenCalledWith("attempt-1", found, 4);
  });

  it("flags attention instead of guessing when several provider orders are unmatched", async () => {
    const { port, prisma, reducer, repository, service } = harness();
    prisma.paymentAttempt.findUnique
      .mockResolvedValueOnce({ payment: { orderId: "order-1" } })
      .mockResolvedValueOnce({ payment: { reviewStartedAt: null }, status: PaymentAttemptStatus.UNKNOWN, submittedAt: new Date("2026-10-21T11:59:00.000Z") });
    port.searchOrders.mockResolvedValue([{ externalReference: "order-1", id: "ORD1" }, { externalReference: "order-1", id: "ORD2" }]);
    repository.unresolvedAttemptsWithoutProviderOrder.mockResolvedValue([{ id: "attempt-1" }]);

    expect(await service.reconcileClaimed({ id: "attempt-1", providerOrderId: null, reconcileFence: 1 })).toBe("unresolved");
    expect(reducer.flagAttention).toHaveBeenCalledWith("attempt-1", "ambiguous_provider_orders");
    expect(reducer.applyObservation).not.toHaveBeenCalled();
  });

  it("does not write a release when the reducer refused a stale fence", async () => {
    const { port, prisma, reducer, service } = harness();
    port.getOrder.mockResolvedValue({ id: "ORD1" });
    reducer.applyObservation.mockResolvedValue({ stale: true });

    expect(await service.reconcileClaimed({ id: "attempt-1", providerOrderId: "ORD1", reconcileFence: 1 })).toBe("stale");
    expect(prisma.paymentAttempt.updateMany).not.toHaveBeenCalled();
  });

  it("reschedules after provider failures without changing attempt state", async () => {
    const { port, prisma, reducer, service } = harness();
    prisma.paymentAttempt.findUnique.mockResolvedValue({ payment: { reviewStartedAt: null }, status: PaymentAttemptStatus.PROCESSING, submittedAt: new Date("2026-10-21T11:59:30.000Z") });
    port.getOrder.mockRejectedValue(new MercadoPagoOrdersError("down", { category: MERCADOPAGO_ERROR_CATEGORY.TRANSIENT }));

    expect(await service.reconcileClaimed({ id: "attempt-1", providerOrderId: "ORD1", reconcileFence: 1 })).toBe("failed");
    expect(reducer.applyObservation).not.toHaveBeenCalled();
    expect(prisma.paymentAttempt.updateMany).toHaveBeenCalledTimes(1);
  });

  it("postpones expiry when a known provider order cannot be re-read", async () => {
    const { port, prisma, reducer, service } = harness();
    prisma.orderPayment.findMany.mockResolvedValue([
      { attempts: [{ id: "a1", providerOrderId: "ORD1", status: PaymentAttemptStatus.REJECTED }], orderId: "order-1", retryUntil: EXPIRED_WINDOW },
    ]);
    port.getOrder.mockRejectedValue(new MercadoPagoOrdersError("down", { category: MERCADOPAGO_ERROR_CATEGORY.TRANSIENT }));

    expect(await service.expireDue()).toEqual(["postponed"]);
    expect(reducer.expireUnpaid).not.toHaveBeenCalled();
  });

  it("re-reads known provider orders before releasing", async () => {
    const { port, prisma, reducer, service } = harness();
    prisma.orderPayment.findMany.mockResolvedValue([
      { attempts: [{ id: "a1", providerOrderId: "ORD1", status: PaymentAttemptStatus.REJECTED }], orderId: "order-1", retryUntil: EXPIRED_WINDOW },
    ]);
    port.getOrder.mockResolvedValue(VERIFIED_REJECTED);
    reducer.applyObservation.mockResolvedValue({ decision: "ignore", ignoredReason: "terminal" });
    reducer.expireUnpaid.mockResolvedValue(true);

    expect(await service.expireDue()).toEqual(["released"]);
    expect(port.getOrder).toHaveBeenCalledWith("ORD1");
    expect(reducer.applyObservation).toHaveBeenCalledWith("a1", VERIFIED_REJECTED);
    expect(reducer.expireUnpaid).toHaveBeenCalledWith("order-1", EXPIRED_WINDOW);
  });

  describe("expireOrder", () => {
    const payment = (over: Record<string, unknown> = {}) => ({
      attempts: [{ id: "a1", providerOrderId: "ORD1", status: PaymentAttemptStatus.REJECTED }],
      order: { status: "PENDING" },
      provider: "MERCADOPAGO",
      retryUntil: new Date("2026-10-21T11:00:00.000Z"),
      status: "PENDING",
      ...over,
    });

    it("skips orders that are gone, paid or cancelled", async () => {
      const { prisma, reducer, service } = harness();
      prisma.orderPayment.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(payment({ status: "PAID" })).mockResolvedValueOnce(payment({ order: { status: "CANCELLED" } }));
      expect(await service.expireOrder("o")).toEqual({ outcome: "skipped" });
      expect(await service.expireOrder("o")).toEqual({ outcome: "skipped" });
      expect(await service.expireOrder("o")).toEqual({ outcome: "skipped" });
      expect(reducer.expireUnpaid).not.toHaveBeenCalled();
    });

    it("never releases while an attempt is unsettled or the window is still open", async () => {
      const { port, prisma, reducer, service } = harness();
      const retryUntil = new Date("2026-10-21T13:00:00.000Z");
      prisma.orderPayment.findUnique
        .mockResolvedValueOnce(payment({ attempts: [{ id: "a1", providerOrderId: null, status: PaymentAttemptStatus.UNKNOWN }] }))
        .mockResolvedValueOnce(payment({ retryUntil }));
      expect(await service.expireOrder("o")).toEqual({ outcome: "blocked" });
      expect(await service.expireOrder("o")).toEqual({ outcome: "not_due", retryUntil });
      expect(port.getOrder).not.toHaveBeenCalled();
      expect(reducer.expireUnpaid).not.toHaveBeenCalled();
    });

    it("re-reads known provider orders, then releases through the reducer; a read failure postpones", async () => {
      const { port, prisma, reducer, service } = harness();
      prisma.orderPayment.findUnique.mockResolvedValue(payment());
      port.getOrder.mockResolvedValueOnce(VERIFIED_REJECTED).mockRejectedValueOnce(new MercadoPagoOrdersError("down", { category: MERCADOPAGO_ERROR_CATEGORY.TRANSIENT }));
      reducer.applyObservation.mockResolvedValue({ decision: "ignore", ignoredReason: "terminal" });
      reducer.expireUnpaid.mockResolvedValue(true);
      expect(await service.expireOrder("order-1")).toEqual({ outcome: "released" });
      expect(reducer.expireUnpaid).toHaveBeenCalledWith("order-1", EXPIRED_WINDOW);
      reducer.expireUnpaid.mockClear();
      expect(await service.expireOrder("order-1")).toEqual({ outcome: "postponed", retryUntil: expect.any(Date) });
      expect(reducer.expireUnpaid).not.toHaveBeenCalled();
    });

    it.each([
      [toMercadoPagoOrder(processingOrder), { decision: "ignore", ignoredReason: "terminal" }],
      [VERIFIED_REJECTED, { decision: "ignore", ignoredReason: "stale" }],
      [VERIFIED_REJECTED, { decision: "attention" }],
    ])("does not release after a provider reread that fails to verify nonpayment", async (observation, result) => {
      const { port, prisma, reducer, service } = harness();
      prisma.orderPayment.findUnique.mockResolvedValue(payment());
      port.getOrder.mockResolvedValue(observation);
      reducer.applyObservation.mockResolvedValue(result);

      await expect(service.expireOrder("order-1")).resolves.toEqual({ outcome: "postponed", retryUntil: expect.any(Date) });
      expect(reducer.expireUnpaid).not.toHaveBeenCalled();
    });
  });

  describe("reconcileAttempt", () => {
    it("keeps a live submission scheduled until the grace period expires", async () => {
      const { now, port, prisma, reducer, service } = harness();
      prisma.$queryRaw.mockResolvedValue([]);
      prisma.paymentAttempt.findUnique.mockResolvedValue({ status: PaymentAttemptStatus.SUBMITTING, submittedAt: now });

      await expect(service.reconcileAttempt("a")).resolves.toEqual({ nextReconcileAt: new Date(now.getTime() + 60_000), outcome: "not_due" });
      expect(reducer.markUnknown).not.toHaveBeenCalled();
      expect(port.createOrder).not.toHaveBeenCalled();
    });

    it("moves stalled submissions to UNKNOWN and follows persisted read cadence without creating or releasing", async () => {
      const { now, port, prisma, reducer, service } = harness();
      const nextReconcileAt = new Date(now.getTime() + 15_000);
      prisma.$queryRaw.mockResolvedValue([]);
      prisma.paymentAttempt.findUnique
        .mockResolvedValueOnce({ status: PaymentAttemptStatus.SUBMITTING, submittedAt: new Date(now.getTime() - 60_000) })
        .mockResolvedValueOnce({ nextReconcileAt, status: PaymentAttemptStatus.UNKNOWN });

      await expect(service.reconcileAttempt("a")).resolves.toEqual({ nextReconcileAt, outcome: "not_due", status: PaymentAttemptStatus.UNKNOWN });
      expect(reducer.markUnknown).toHaveBeenCalledWith("a", { lastError: "submission_stalled", stalledSubmission: true });
      expect(port.searchOrders).not.toHaveBeenCalled();
      expect(port.createOrder).not.toHaveBeenCalled();
      expect(reducer.expireUnpaid).not.toHaveBeenCalled();
    });

    it("reports settled or leased when nothing could be claimed, without touching the provider", async () => {
      const { port, prisma, service } = harness();
      prisma.$queryRaw.mockResolvedValue([]);
      prisma.paymentAttempt.findUnique
        .mockResolvedValueOnce({ status: PaymentAttemptStatus.REJECTED })
        .mockResolvedValueOnce({ status: PaymentAttemptStatus.PROCESSING })
        .mockResolvedValueOnce(null);
      expect(await service.reconcileAttempt("a")).toEqual({ outcome: "settled" });
      expect(await service.reconcileAttempt("a")).toMatchObject({ outcome: "leased" });
      expect(await service.reconcileAttempt("a")).toEqual({ outcome: "settled" });
      expect(port.getOrder).not.toHaveBeenCalled();
      expect(port.createOrder).not.toHaveBeenCalled();
    });

    it("reconciles under the claim fence and returns the persisted next read; absence stays unresolved", async () => {
      const { port, prisma, reducer, service } = harness();
      const next = new Date("2026-10-21T12:02:00.000Z");
      prisma.$queryRaw.mockResolvedValue([{ id: "a", providerOrderId: "ORD1", reconcileFence: 7 }]);
      prisma.paymentAttempt.findUnique
        .mockResolvedValueOnce({ payment: { reviewStartedAt: null }, status: PaymentAttemptStatus.PROCESSING, submittedAt: new Date("2026-10-21T11:59:00.000Z") })
        .mockResolvedValueOnce({ nextReconcileAt: next, reconcileLeaseUntil: null, status: PaymentAttemptStatus.PROCESSING });
      port.getOrder.mockResolvedValue({ id: "ORD1" });
      reducer.applyObservation.mockResolvedValue({});
      expect(await service.reconcileAttempt("a")).toEqual({ nextReconcileAt: next, outcome: "applied", reconcileLeaseUntil: null, status: PaymentAttemptStatus.PROCESSING });
      expect(reducer.applyObservation).toHaveBeenCalledWith("a", { id: "ORD1" }, 7);

      prisma.$queryRaw.mockResolvedValue([{ id: "a", providerOrderId: null, reconcileFence: 8 }]);
      prisma.paymentAttempt.findUnique
        .mockResolvedValueOnce({ payment: { orderId: "o" }, submittedAt: new Date() })
        .mockResolvedValueOnce({ payment: { reviewStartedAt: null }, status: PaymentAttemptStatus.UNKNOWN, submittedAt: new Date("2026-10-21T10:00:00.000Z") })
        .mockResolvedValueOnce({ nextReconcileAt: next, status: PaymentAttemptStatus.UNKNOWN });
      port.searchOrders.mockResolvedValue([]);
      expect(await service.reconcileAttempt("a")).toMatchObject({ nextReconcileAt: next, outcome: "unresolved" });
      expect(reducer.expireUnpaid).not.toHaveBeenCalled();
      expect(port.createOrder).not.toHaveBeenCalled();
    });

    it.each([PaymentAttemptStatus.APPROVED, PaymentAttemptStatus.PARTIALLY_REFUNDED])("settles scheduled work on %s and preserves the daily financial cadence", async (status) => {
      const { now, port, prisma, reducer, service } = harness();
      prisma.$queryRaw.mockResolvedValue([{ id: "a", providerOrderId: "ORD1", reconcileFence: 7 }]);
      prisma.paymentAttempt.findUnique.mockResolvedValue({ status });
      port.getOrder.mockResolvedValue({ id: "ORD1" });
      reducer.applyObservation.mockResolvedValue({});

      expect(await service.reconcileAttempt("a")).toEqual({ outcome: "settled" });
      expect(prisma.paymentAttempt.updateMany).toHaveBeenCalledWith({
        data: { nextReconcileAt: new Date(now.getTime() + 24 * 60 * 60_000), reconcileLeaseUntil: null },
        where: { id: "a", reconcileFence: 7 },
      });
    });
  });
});
