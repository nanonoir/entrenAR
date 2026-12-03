import {
  PaymentExpiryHandler,
  PaymentReconcileHandler,
  SCHEDULED_EXPIRY_BLOCKED_DELAY_MS,
  SCHEDULED_RECONCILE_BUSY_DELAY_MS,
} from "./payment-scheduled-work.handlers";
import type { ScheduledWorkClaim } from "./scheduled-work.repository";

const NOW = new Date("2026-10-21T12:00:00.000Z");
const claim = (kind: "expire" | "reconcile", subjectKey: string): ScheduledWorkClaim => ({
  attempts: 1, deadline: NOW, generation: 2, id: "work-id-0123456789", kind, leaseFence: 3, subjectKey,
});
const after = (ms: number) => new Date(NOW.getTime() + ms);

describe("PaymentExpiryHandler", () => {
  const build = (result: unknown) => {
    const reconciliation = { escalateExpiry: jest.fn(), expireOrder: jest.fn().mockResolvedValue(result) };
    return { handler: new PaymentExpiryHandler(reconciliation, { databaseNow: async () => NOW }), reconciliation };
  };

  it.each(["released", "skipped"])("completes on %s using the order key", async (outcome) => {
    const { handler, reconciliation } = build({ outcome });
    expect(await handler.handle(claim("expire", "order-1"))).toEqual({ type: "done" });
    expect(reconciliation.expireOrder).toHaveBeenCalledWith("order-1");
  });

  it("waits for the persisted deadline when the window moved", async () => {
    const retryUntil = after(3_600_000);
    const { handler } = build({ outcome: "not_due", retryUntil });
    expect(await handler.handle(claim("expire", "order-1"))).toEqual({ at: retryUntil, reason: "not_due", type: "retry" });
  });

  it("keeps stock held and retries while an attempt is unsettled", async () => {
    const { handler } = build({ outcome: "blocked" });
    expect(await handler.handle(claim("expire", "order-1"))).toMatchObject({ at: after(SCHEDULED_EXPIRY_BLOCKED_DELAY_MS), type: "retry" });
  });

  it("retries a postponed release and lets reconciliation errors reach the runner", async () => {
    const { handler, reconciliation } = build({ outcome: "postponed", retryUntil: NOW });
    expect(await handler.handle(claim("expire", "order-1"))).toMatchObject({ at: after(15 * 60_000), type: "retry" });
    reconciliation.expireOrder.mockRejectedValue(new Error("db down"));
    await expect(handler.handle(claim("expire", "order-1"))).rejects.toThrow("db down");
  });

  it.each([[0, 15], [29, 15], [30, 60], [119, 60], [120, 360], [1_439, 360]])(
    "backs a postponed release %i min past the window off by %i min", async (overdue, delay) => {
      const { handler, reconciliation } = build({ outcome: "postponed", retryUntil: after(-overdue * 60_000) });
      expect(await handler.handle(claim("expire", "order-1"))).toEqual({ at: after(delay * 60_000), reason: "postponed", type: "retry" });
      expect(reconciliation.escalateExpiry).not.toHaveBeenCalled();
    },
  );

  it("flags the order and stops a release still postponed a day later, only once the flag is written", async () => {
    const { handler, reconciliation } = build({ outcome: "postponed", retryUntil: after(-24 * 60 * 60_000) });
    expect(await handler.handle(claim("expire", "order-1"))).toEqual({ type: "done" });
    expect(reconciliation.escalateExpiry).toHaveBeenCalledWith("order-1");
    reconciliation.escalateExpiry.mockRejectedValue(new Error("db down"));
    await expect(handler.handle(claim("expire", "order-1"))).rejects.toThrow("db down");
  });
});

describe("PaymentReconcileHandler", () => {
  const build = (result: unknown) => {
    const reconciliation = {
      escalateUnknown: jest.fn(),
      reconcileAttempt: jest.fn().mockResolvedValue({ status: "UNKNOWN", submittedAt: NOW, ...(result as object) }),
    };
    const expiry = { flushForAttempt: jest.fn().mockResolvedValue(true), repairLeasedWake: jest.fn() };
    return { expiry, handler: new PaymentReconcileHandler(reconciliation, { databaseNow: async () => NOW }, expiry), reconciliation };
  };

  it("completes when the attempt is settled", async () => {
    const settled = build({ outcome: "settled" });
    expect(await settled.handler.handle(claim("reconcile", "attempt-1"))).toEqual({ type: "done" });
    expect(settled.reconciliation.reconcileAttempt).toHaveBeenCalledWith("attempt-1");
    expect(settled.expiry.flushForAttempt).toHaveBeenCalledWith("attempt-1");
  });

  it("keeps the predecessor delivery open until the expiry publication is confirmed", async () => {
    const { expiry, handler } = build({ outcome: "settled" });
    expiry.flushForAttempt.mockResolvedValueOnce(false);
    const wake = claim("reconcile", "attempt-1");
    expect(await handler.handle(wake)).toEqual({ type: "retry_delivery" });
    expect(await handler.handle(wake)).toEqual({ type: "done" });
  });

  it("only repairs publication if the earlier handler still has the lease", async () => {
    const { expiry, handler, reconciliation } = build({ outcome: "settled" });
    const wake = claim("reconcile", "attempt-1");
    await handler.repairLeased(wake);
    expect(expiry.repairLeasedWake).toHaveBeenCalledWith(wake);
    expect(reconciliation.reconcileAttempt).not.toHaveBeenCalled();
  });

  it.each([["applied", 30_000], ["not_due", 30_000], ["stale", 120_000], ["failed", 3_600_000], ["unresolved", 3_600_000]])(
    "follows the persisted cadence or a later provider backoff for %s",
    async (outcome, ms) => {
      const at = after(ms);
      expect(await build({ nextReconcileAt: at, outcome }).handler.handle(claim("reconcile", "a"))).toMatchObject({ at, type: "retry" });
    },
  );

  it("falls back to a DB-relative retry if the attempt is open without a usable deadline", async () => {
    expect(await build({ nextReconcileAt: null, outcome: "applied" }).handler.handle(claim("reconcile", "a")))
      .toMatchObject({ at: after(SCHEDULED_RECONCILE_BUSY_DELAY_MS), type: "retry" });
  });

  const MINUTE = 60_000;

  it.each([
    [1, 15], [16, 15], [29, 15], [30, 60], [119, 60], [120, 360], [10_000, 360],
  ])("backs an unresolved read at age %i min off by %i min, past the shorter persisted cadence", async (age, delay) => {
    const { handler, reconciliation } = build({
      nextReconcileAt: after(30_000), outcome: "failed", status: "PROCESSING", submittedAt: after(-age * MINUTE),
    });
    expect(await handler.handle(claim("reconcile", "a"))).toEqual({ at: after(delay * MINUTE), reason: "failed", type: "retry" });
    expect(reconciliation.escalateUnknown).not.toHaveBeenCalled();
  });

  it.each(["applied", "failed", "unresolved"])(
    "flags attention and stops polling an UNKNOWN attempt an admin can resolve (%s)",
    async (outcome) => {
      const { handler, reconciliation } = build({ nextReconcileAt: after(30_000), outcome, submittedAt: after(-30 * MINUTE) });
      expect(await handler.handle(claim("reconcile", "a"))).toEqual({ type: "done" });
      expect(reconciliation.escalateUnknown).toHaveBeenCalledWith("a");
    },
  );

  it.each(["leased", "stale"])("does not stop an old UNKNOWN attempt while another worker owns it (%s)", async (outcome) => {
    const { handler, reconciliation } = build({ nextReconcileAt: after(30_000), outcome, submittedAt: after(-60 * MINUTE) });
    expect(await handler.handle(claim("reconcile", "a"))).toMatchObject({ type: "retry" });
    expect(reconciliation.escalateUnknown).not.toHaveBeenCalled();
  });

  it("keeps the wake open when the attention flag cannot be written", async () => {
    const { handler, reconciliation } = build({ nextReconcileAt: null, outcome: "unresolved", submittedAt: after(-31 * MINUTE) });
    reconciliation.escalateUnknown.mockRejectedValue(new Error("db down"));
    await expect(handler.handle(claim("reconcile", "a"))).rejects.toThrow("db down");
  });

  it.each(["PROCESSING", "ACTION_REQUIRED"])("never polls %s faster than 15 min after the first 10 min", async (status) => {
    for (const outcome of ["applied", "not_due"]) {
      const handle = (age: number, next: number) => build({
        nextReconcileAt: after(next * MINUTE), outcome, status, submittedAt: after(-age * MINUTE),
      }).handler.handle(claim("reconcile", "a"));
      expect(await handle(9, 2)).toMatchObject({ at: after(2 * MINUTE), type: "retry" });
      expect(await handle(10, 2)).toMatchObject({ at: after(15 * MINUTE), type: "retry" });
      expect(await handle(60, 30)).toMatchObject({ at: after(30 * MINUTE), type: "retry" });
    }
  });

  it("stops an old UNKNOWN attempt whose read was already done elsewhere", async () => {
    const { handler, reconciliation } = build({ nextReconcileAt: after(60 * MINUTE), outcome: "not_due", submittedAt: after(-31 * MINUTE) });
    expect(await handler.handle(claim("reconcile", "a"))).toEqual({ type: "done" });
    expect(reconciliation.escalateUnknown).toHaveBeenCalledWith("a");
  });

  it("retries when another lease holds the attempt", async () => {
    const reconcileLeaseUntil = after(30_000);
    expect(await build({ nextReconcileAt: NOW, outcome: "leased", reconcileLeaseUntil }).handler.handle(claim("reconcile", "a")))
      .toEqual({ at: reconcileLeaseUntil, reason: "leased", type: "retry" });
  });
});
