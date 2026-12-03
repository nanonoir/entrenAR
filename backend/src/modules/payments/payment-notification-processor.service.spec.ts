import type { PrismaService } from "../../common/prisma/prisma.service";
import { PaymentNotificationStatus } from "../../generated/prisma/enums";
import { MercadoPagoOrdersError, type MercadoPagoOrder } from "./mercadopago/mercadopago-orders.port";
import {
  NOTIFICATION_MAX_PROCESS_ATTEMPTS,
  NOTIFICATION_LEASE_SECONDS,
  PaymentNotificationProcessorService,
  notificationBackoffMs,
} from "./payment-notification-processor.service";
import type { PaymentReducerService } from "./payment-reducer.service";
import type { PaymentsRepository } from "./payments.repository";
import type { PaymentsTransaction } from "./payments-transaction";
import { CRON_INBOX_LEASE_SECONDS } from "./scheduling/payment-cron-fallback.service";

const DB_NOW = new Date("2026-10-21T12:00:00.000Z");

function observation(overrides: Partial<MercadoPagoOrder> = {}): MercadoPagoOrder {
  return {
    chargebacks: [],
    externalReference: "order-1",
    id: "ORD1",
    refundedAmount: "0.00",
    status: "processed",
    statusDetail: "accredited",
    totalAmount: "100.00",
    transactions: [],
    ...overrides,
  };
}

function harness(row: { processAttempts?: number; resourceId?: string; topic?: string } = {}) {
  const claimed = { id: "n1", leaseFence: 1, processAttempts: 1, resourceId: "ORD1", topic: "order", ...row };
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const prisma = { $queryRaw: jest.fn().mockResolvedValue([claimed]), paymentNotification: { updateMany } };
  const repository = {
    attemptByProviderOrderId: jest.fn().mockResolvedValue(null),
    databaseNow: jest.fn().mockResolvedValue(DB_NOW),
    orderById: jest.fn().mockResolvedValue(null),
    unresolvedAttemptsWithoutProviderOrder: jest.fn().mockResolvedValue([]),
  };
  const reducer = { applyObservation: jest.fn().mockResolvedValue({}) };
  const port = { createOrder: jest.fn(), getOrder: jest.fn().mockResolvedValue(observation()), searchOrders: jest.fn() };
  const transactions = { run: jest.fn() };
  const service = new PaymentNotificationProcessorService(
    prisma as unknown as PrismaService,
    repository as unknown as PaymentsRepository,
    reducer as unknown as PaymentReducerService,
    transactions as unknown as PaymentsTransaction,
    port,
  );
  return { port, prisma, reducer, repository, service, transactions, updateMany };
}

const lastStatus = (updateMany: jest.Mock) => updateMany.mock.calls.at(-1)![0].data;

describe("PaymentNotificationProcessorService", () => {
  it("claims just one inbox row and returns a deferred claim without spending an attempt or reading the provider", async () => {
    const { port, prisma, service, updateMany } = harness();
    await expect(service.processDueOne(() => {
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      return false;
    }, CRON_INBOX_LEASE_SECONDS)).resolves.toBe("deferred");
    expect(prisma.$queryRaw).toHaveBeenCalledWith(expect.objectContaining({ values: [CRON_INBOX_LEASE_SECONDS, 1] }));
    expect(port.getOrder).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledWith({
      data: { leaseUntil: null, processAttempts: { decrement: 1 }, status: PaymentNotificationStatus.PENDING },
      where: { id: "n1", leaseFence: 1, status: PaymentNotificationStatus.PROCESSING },
    });
  });

  it("associates by provider order id, reduces once and marks the row processed under its fence", async () => {
    const h = harness();
    h.repository.attemptByProviderOrderId.mockResolvedValue({ id: "attempt-1", payment: { orderId: "order-1" } });

    await expect(h.service.processById("n1")).resolves.toBe("processed");

    expect(h.prisma.$queryRaw).toHaveBeenCalledWith(expect.objectContaining({ values: [NOTIFICATION_LEASE_SECONDS, "n1", 1] }));
    expect(h.port.getOrder).toHaveBeenCalledWith("ORD1");
    expect(h.reducer.applyObservation).toHaveBeenCalledWith("attempt-1", expect.objectContaining({ id: "ORD1" }));
    expect(lastStatus(h.updateMany)).toMatchObject({ attemptId: "attempt-1", status: PaymentNotificationStatus.PROCESSED });
    expect(h.updateMany.mock.calls.at(-1)![0].where).toMatchObject({ leaseFence: 1, status: PaymentNotificationStatus.PROCESSING });
  });

  it("preserves the periodic lease and the cron retry schedule", async () => {
    const { prisma, service, updateMany } = harness({ processAttempts: 2 });
    prisma.$queryRaw.mockResolvedValueOnce([]);
    await expect(service.processDue(5)).resolves.toEqual([]);
    expect(prisma.$queryRaw).toHaveBeenNthCalledWith(1, expect.objectContaining({ values: [NOTIFICATION_LEASE_SECONDS, 5] }));

    await expect(service.processDueOne(() => true, CRON_INBOX_LEASE_SECONDS)).resolves.toBe("retry");
    expect(updateMany).toHaveBeenCalledWith({
      data: {
        leaseUntil: null,
        nextRunAt: new Date(DB_NOW.getTime() + notificationBackoffMs(2)),
        status: PaymentNotificationStatus.PENDING,
      },
      where: { id: "n1", leaseFence: 1, status: PaymentNotificationStatus.PROCESSING },
    });
  });

  it("associates a webhook that beats the dispatch result through the external reference and one candidate", async () => {
    const h = harness();
    h.repository.orderById.mockResolvedValue({ id: "order-1", payment: { provider: "MERCADOPAGO" } });
    h.repository.unresolvedAttemptsWithoutProviderOrder.mockResolvedValue([{ id: "attempt-9" }]);

    await expect(h.service.processById("n1")).resolves.toBe("processed");
    expect(h.reducer.applyObservation).toHaveBeenCalledWith("attempt-9", expect.anything());
  });

  it.each([
    ["unknown order", null, []],
    ["no candidate", { id: "order-1", payment: { provider: "MERCADOPAGO" } }, []],
    ["ambiguous candidates", { id: "order-1", payment: { provider: "MERCADOPAGO" } }, [{ id: "a" }, { id: "b" }]],
    ["non Mercado Pago order", { id: "order-1", payment: { provider: null } }, [{ id: "a" }]],
  ])("retries with backoff and never reduces on %s", async (_name, order, candidates) => {
    const h = harness();
    h.repository.orderById.mockResolvedValue(order);
    h.repository.unresolvedAttemptsWithoutProviderOrder.mockResolvedValue(candidates);

    await expect(h.service.processById("n1")).resolves.toBe("retry");

    expect(h.reducer.applyObservation).not.toHaveBeenCalled();
    expect(lastStatus(h.updateMany)).toMatchObject({
      nextRunAt: new Date(DB_NOW.getTime() + notificationBackoffMs(1)),
      status: PaymentNotificationStatus.PENDING,
    });
  });

  it("quarantines with a reason once retries are exhausted", async () => {
    const h = harness({ processAttempts: NOTIFICATION_MAX_PROCESS_ATTEMPTS });
    await expect(h.service.processById("n1")).resolves.toBe("quarantined");
    expect(lastStatus(h.updateMany)).toMatchObject({ quarantineReason: "unknown_association", status: PaymentNotificationStatus.QUARANTINED });
  });

  it("quarantines immediately when the provider returns a different order than the signed id", async () => {
    const h = harness();
    h.port.getOrder.mockResolvedValue(observation({ id: "ORD-OTHER" }));
    await expect(h.service.processById("n1")).resolves.toBe("quarantined");
    expect(lastStatus(h.updateMany).quarantineReason).toBe("resource_mismatch");
    expect(h.reducer.applyObservation).not.toHaveBeenCalled();
  });

  it("retries provider failures with a sanitized category", async () => {
    const h = harness({ processAttempts: NOTIFICATION_MAX_PROCESS_ATTEMPTS });
    h.port.getOrder.mockRejectedValue(new MercadoPagoOrdersError("boom", { category: "transient" }));
    await expect(h.service.processById("n1")).resolves.toBe("quarantined");
    expect(lastStatus(h.updateMany).quarantineReason).toBe("provider_transient");
  });

  it("skips when the fence no longer matches (a newer lease owns the row)", async () => {
    const h = harness();
    h.repository.attemptByProviderOrderId.mockResolvedValue({ id: "attempt-1", payment: { orderId: "order-1" } });
    h.updateMany.mockResolvedValue({ count: 0 });
    await expect(h.service.processById("n1")).resolves.toBe("skipped");
  });

  describe("chargebacks and fraud alerts", () => {
    it("keeps a slow cron chargeback exclusive past 30 seconds through the final fenced write", async () => {
      jest.useFakeTimers({ now: DB_NOW });
      try {
        const h = harness({ topic: "topic_chargebacks_wh" });
        const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
        const row = { id: "n1", leaseFence: 1, processAttempts: 1, resourceId: "ORD1", topic: "topic_chargebacks_wh" };
        let leaseUntil: number | undefined;
        h.prisma.$queryRaw.mockImplementation(async (query: { values: [number, ...unknown[]] }) => {
          // Model the SQL reclaim condition using the actual bound lease duration.
          if (leaseUntil !== undefined && leaseUntil >= Date.now()) return [];
          leaseUntil = Date.now() + query.values[0] * 1_000;
          return [row];
        });
        h.port.getOrder.mockImplementation(async () => {
          await wait(9_500);
          return observation({ chargebacks: [{ id: "cb1", status: "in_process" }] });
        });
        h.repository.attemptByProviderOrderId.mockImplementation(async () => {
          await wait(500);
          return { id: "attempt-1", payment: { orderId: "order-1" } };
        });
        h.reducer.applyObservation.mockImplementation(async () => { await wait(13_000); });
        h.transactions.run.mockImplementation(async () => { await wait(13_000); });
        h.updateMany.mockImplementation(async () => {
          await wait(3_000);
          expect(Date.now()).toBeLessThan(leaseUntil!);
          return { count: 1 };
        });

        const pending = h.service.processDueOne(() => true, CRON_INBOX_LEASE_SECONDS);
        await jest.advanceTimersByTimeAsync(31_000);
        expect(h.transactions.run).toHaveBeenCalledTimes(1);
        await expect(h.service.processById("n1")).resolves.toBe("skipped");
        expect(h.port.getOrder).toHaveBeenCalledTimes(1);
        await jest.runAllTimersAsync();

        expect(Date.now() - DB_NOW.getTime()).toBe(39_000);
        expect(leaseUntil! - DB_NOW.getTime()).toBe(60_000);
        await expect(pending).resolves.toBe("processed");
        expect(h.updateMany).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ leaseUntil: null, status: PaymentNotificationStatus.PROCESSED }),
          where: { id: "n1", leaseFence: 1, status: PaymentNotificationStatus.PROCESSING },
        }));
      } finally {
        jest.useRealTimers();
      }
    });

    it("quarantines non-Orders resource ids without any provider call or hold", async () => {
      const h = harness({ resourceId: "1234567890", topic: "topic_chargebacks_wh" });
      await expect(h.service.processById("n1")).resolves.toBe("quarantined");
      expect(lastStatus(h.updateMany).quarantineReason).toBe("unverified_association");
      expect(h.port.getOrder).not.toHaveBeenCalled();
      expect(h.transactions.run).not.toHaveBeenCalled();
    });

    it("quarantines fraud alerts as unverified, even for a known provider order, with no provider call or hold", async () => {
      for (const resourceId of ["1234567890", "ORD1"]) {
        const h = harness({ resourceId, topic: "stop_delivery_op_wh" });
        h.repository.attemptByProviderOrderId.mockResolvedValue({ id: "attempt-1", payment: { orderId: "order-1" } });
        await expect(h.service.processById("n1")).resolves.toBe("quarantined");
        expect(lastStatus(h.updateMany).quarantineReason).toBe("unverified_fraud_association");
        expect(h.port.getOrder).not.toHaveBeenCalled();
        expect(h.reducer.applyObservation).not.toHaveBeenCalled();
        expect(h.transactions.run).not.toHaveBeenCalled();
      }
    });

    it("retries a chargeback whose provider order is not known locally and never invents an association", async () => {
      const h = harness({ topic: "topic_chargebacks_wh" });
      await expect(h.service.processById("n1")).resolves.toBe("retry");
      expect(h.transactions.run).not.toHaveBeenCalled();
    });

    it("quarantines when the authoritative external reference does not match the attempt's order", async () => {
      const h = harness({ topic: "topic_chargebacks_wh" });
      h.repository.attemptByProviderOrderId.mockResolvedValue({ id: "attempt-1", payment: { orderId: "someone-else" } });
      await expect(h.service.processById("n1")).resolves.toBe("quarantined");
      expect(lastStatus(h.updateMany).quarantineReason).toBe("external_reference_mismatch");
    });

    it("requires chargeback evidence in the authoritative read before recording a dispute", async () => {
      const h = harness({ topic: "topic_chargebacks_wh" });
      h.repository.attemptByProviderOrderId.mockResolvedValue({ id: "attempt-1", payment: { orderId: "order-1" } });
      await expect(h.service.processById("n1")).resolves.toBe("retry");
      expect(h.transactions.run).not.toHaveBeenCalled();

      h.port.getOrder.mockResolvedValue(observation({ chargebacks: [{ id: "cb1", status: "in_process" }] }));
      await expect(h.service.processById("n1")).resolves.toBe("processed");
      expect(h.reducer.applyObservation).toHaveBeenCalledWith("attempt-1", expect.anything());
      expect(h.transactions.run).toHaveBeenCalledTimes(1);
    });
  });
});

describe("notificationBackoffMs", () => {
  it("grows exponentially and is capped", () => {
    expect(notificationBackoffMs(1)).toBe(15_000);
    expect(notificationBackoffMs(2)).toBe(30_000);
    expect(notificationBackoffMs(30)).toBe(15 * 60 * 1_000);
  });
});
