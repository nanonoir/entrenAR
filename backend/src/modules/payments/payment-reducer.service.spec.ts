import type { InventoryRepository } from "../inventory/inventory.repository";
import { failedOrder } from "./mercadopago/__fixtures__/orders.fixtures";
import { toMercadoPagoOrder } from "./mercadopago/mercadopago-orders.schemas";
import { PAYMENT_RETRY_WINDOW_MS } from "./payment-reducer";
import { PaymentReducerService } from "./payment-reducer.service";
import type { PaymentsTransaction } from "./payments-transaction";
import { PaymentExpiryScheduling } from "./scheduling/payment-expiry-scheduling";

const ORDER_ID = "order_internal_1";
const NOW = new Date("2026-12-02T14:00:00Z");
const DEADLINE = new Date(NOW.getTime() + PAYMENT_RETRY_WINDOW_MS);
const INVOCATION = { deadline: DEADLINE, generation: 1, id: "work_123456789012", kind: "expire" as const };

function build() {
  const log: string[] = [];
  const transaction = {
    $queryRaw: jest.fn().mockResolvedValue([{ now: NOW }]),
    order: {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: ORDER_ID, status: "PENDING" }),
      update: jest.fn(),
    },
    orderHistory: { createMany: jest.fn() },
    orderPayment: {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ currency: "ARS", fulfillmentHoldReasons: [], id: "payment", status: "PENDING" }),
      update: jest.fn(),
    },
    paymentAttempt: {
      count: jest.fn().mockResolvedValue(0),
      findFirstOrThrow: jest.fn().mockResolvedValue({ attemptNumber: 1 }),
      findUnique: jest.fn().mockResolvedValue({ payment: { orderId: ORDER_ID } }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        attemptNumber: 1, expectedAmount: 12345.67, id: "attempt", paymentId: "payment", refundedAmount: 0, status: "SUBMITTING",
      }),
      update: jest.fn(),
    },
  };
  const transactions: Pick<PaymentsTransaction, "run"> = {
    run: async (callback) => {
      log.push("begin");
      const result = await callback(transaction as unknown as Parameters<typeof callback>[0]);
      log.push("commit");
      return result;
    },
  };
  const repository = {
    cancel: jest.fn(),
    schedule: jest.fn().mockImplementation(async () => {
      log.push("schedule");
      return INVOCATION;
    }),
    expiryToPublishByAttempt: jest.fn(),
    expiryToPublishByReconcileWake: jest.fn(),
    markPublished: jest.fn(),
  };
  const send = jest.fn().mockImplementation(async () => {
    log.push("publish");
    return { ok: true };
  });
  const expiry = new PaymentExpiryScheduling(repository, {
    consumerUrl: "https://example.test/wake", currentSigningKey: "current",
    nextSigningKey: "next", origin: "https://example.test", token: "mock",
  }, send);
  const inventory = { restoreUncompensatedDeductions: jest.fn() };
  const reducer = new PaymentReducerService(transactions as PaymentsTransaction, inventory as unknown as InventoryRepository, expiry);
  return { inventory, log, reducer, repository, send, transaction };
}

describe("retry-window expiry scheduling", () => {
  it.each([
    ["verified provider rejection", (r: PaymentReducerService) => r.applyObservation("attempt", toMercadoPagoOrder(failedOrder))],
    ["definitive non-creation", (r: PaymentReducerService) => r.rejectWithoutCharge("attempt", "rate_limited")],
  ] as const)("commits the expiry with the %s and publishes only after commit", async (_name, apply) => {
    const { log, reducer, repository, transaction } = build();
    await expect(apply(reducer)).resolves.toMatchObject({ attemptStatus: "REJECTED" });
    expect(transaction.orderPayment.update).toHaveBeenCalledWith({
      data: expect.objectContaining({ retryUntil: DEADLINE }), where: { id: "payment" },
    });
    expect(repository.schedule).toHaveBeenCalledWith(transaction, { deadline: DEADLINE, kind: "expire", subjectKey: ORDER_ID });
    expect(log).toEqual(["begin", "schedule", "commit", "publish"]);
    expect(repository.markPublished).toHaveBeenCalledWith(INVOCATION);
  });

  it("does not publish if the transaction rolls back after staging the expiry", async () => {
    const { log, reducer, send, transaction } = build();
    transaction.orderHistory.createMany.mockRejectedValueOnce(new Error("failed inside transaction"));
    await expect(reducer.rejectWithoutCharge("attempt", "validation")).rejects.toThrow("failed inside transaction");
    expect(log).toEqual(["begin", "schedule"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not turn a committed rejection into an error on broker failure", async () => {
    const { log, reducer, repository, send } = build();
    send.mockRejectedValueOnce(new Error("broker offline"));
    await expect(reducer.rejectWithoutCharge("attempt", "validation")).resolves.toMatchObject({ attemptStatus: "REJECTED" });
    expect(log).toEqual(["begin", "schedule", "commit"]);
    expect(repository.markPublished).not.toHaveBeenCalled();
  });

  it("cannot commit a retry window if creating the expiry row fails", async () => {
    const { log, reducer, repository, send } = build();
    repository.schedule.mockRejectedValueOnce(new Error("cannot stage expiry"));
    await expect(reducer.rejectWithoutCharge("attempt", "validation")).rejects.toThrow("cannot stage expiry");
    expect(log).toEqual(["begin"]);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: "REJECTED" }, new Date(NOW.getTime() - 1)],
    [{ status: "UNKNOWN" }, NOW],
    [{ status: "SUBMITTING" }, NOW],
    [{ status: "REJECTED" }, null],
  ] as const)("does not release for a replaced retry window or unresolved attempt (%j, %s)", async (attempt, retryUntil) => {
    const { inventory, reducer, transaction } = build();
    transaction.order.findUnique.mockResolvedValue({ id: ORDER_ID, status: "PENDING", inventoryPolicy: "LEDGER_MANAGED", inventoryEffectId: "stock" });
    transaction.orderPayment.findUnique.mockResolvedValue({ attempts: [attempt], provider: "MERCADOPAGO", retryUntil, status: "PENDING" });
    await expect(reducer.expireUnpaid(ORDER_ID, NOW)).resolves.toBe(false);
    expect(inventory.restoreUncompensatedDeductions).not.toHaveBeenCalled();
    expect(transaction.order.update).not.toHaveBeenCalled();
  });

  it("releases the verified expired reservation only once after rechecking under lock", async () => {
    const { inventory, reducer, transaction } = build();
    const order = { id: ORDER_ID, status: "PENDING", inventoryPolicy: "LEDGER_MANAGED", inventoryEffectId: "stock", number: "1" };
    const payment = { id: "payment", attempts: [{ status: "REJECTED" }], provider: "MERCADOPAGO", retryUntil: NOW, status: "PENDING" };
    transaction.order.findUnique.mockResolvedValueOnce(order).mockResolvedValueOnce({ ...order, status: "CANCELLED" });
    transaction.orderPayment.findUnique.mockResolvedValueOnce(payment).mockResolvedValueOnce({ ...payment, retryUntil: null });
    await expect(reducer.expireUnpaid(ORDER_ID, NOW)).resolves.toBe(true);
    await expect(reducer.expireUnpaid(ORDER_ID, NOW)).resolves.toBe(false);
    expect(inventory.restoreUncompensatedDeductions).toHaveBeenCalledTimes(1);
  });
});
