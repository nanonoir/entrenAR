import { Logger } from "@nestjs/common";

import type { PaymentNotificationProcessorService } from "../payment-notification-processor.service";
import type { PaymentReconciliationService } from "../payment-reconciliation.service";
import {
  CRON_INBOX_LEASE_SECONDS,
  emptyFallbackDomainResult,
  FALLBACK_CLAIM_MARGIN_MS,
  FINANCIAL_WORK_MARGIN_MS,
  INBOX_WORK_MARGIN_MS,
  PAYMENT_CRON_FALLBACK_BATCH,
  PAYMENT_CRON_WORK_BUDGET_MS,
  PaymentCronFallbackService,
} from "./payment-cron-fallback.service";

function build() {
  const inbox = { processDueOne: jest.fn().mockResolvedValue(null) };
  const reconciliation = { reconcileFinancialDueOne: jest.fn().mockResolvedValue(null), reconcileUnresolvedDueOne: jest.fn().mockResolvedValue(null) };
  const service = new PaymentCronFallbackService(inbox as unknown as PaymentNotificationProcessorService, reconciliation as unknown as PaymentReconciliationService);
  return { inbox, reconciliation, service };
}

describe("PaymentCronFallbackService", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("reports durable row outcomes distinctly, not an all-clear or a domain exception", async () => {
    const { inbox, reconciliation, service } = build();
    inbox.processDueOne.mockResolvedValueOnce("processed").mockResolvedValueOnce("retry").mockResolvedValueOnce("skipped");
    reconciliation.reconcileFinancialDueOne.mockResolvedValueOnce("failed").mockResolvedValueOnce("unresolved").mockResolvedValueOnce("applied");
    await expect(service.run(PAYMENT_CRON_WORK_BUDGET_MS)).resolves.toEqual({
      financial: { ...emptyFallbackDomainResult(), failures: 1, needsContinuation: true, processed: 3, unresolved: 1 },
      inbox: { ...emptyFallbackDomainResult(), needsContinuation: true, processed: 3, retries: 1 },
      pending: emptyFallbackDomainResult(),
    });
  });

  it("interleaves unit work and stops at the domain cap", async () => {
    const { inbox, reconciliation, service } = build();
    const order: string[] = [];
    inbox.processDueOne.mockImplementation(async () => { order.push("inbox"); return "processed"; });
    reconciliation.reconcileFinancialDueOne.mockImplementation(async () => { order.push("financial"); return "applied"; });
    const result = await service.run(PAYMENT_CRON_WORK_BUDGET_MS);
    expect(inbox.processDueOne).toHaveBeenCalledWith(expect.any(Function), CRON_INBOX_LEASE_SECONDS);
    expect(order).toEqual(Array.from({ length: PAYMENT_CRON_FALLBACK_BATCH }, () => ["inbox", "financial"]).flat());
    for (const domain of [result.inbox, result.financial]) {
      expect(domain).toMatchObject({ budgetExhausted: false, needsContinuation: true, processed: PAYMENT_CRON_FALLBACK_BATCH });
    }
  });

  it("charges slow inbox work to the same deadline and starts no more claims without margin", async () => {
    const { inbox, reconciliation, service } = build();
    inbox.processDueOne.mockImplementationOnce(async (canProcess: () => boolean) => {
      expect(canProcess()).toBe(true);
      await new Promise<void>((resolve) => setTimeout(resolve, PAYMENT_CRON_WORK_BUDGET_MS - FINANCIAL_WORK_MARGIN_MS));
      return "retry";
    });
    const run = service.run(PAYMENT_CRON_WORK_BUDGET_MS);
    await jest.runAllTimersAsync();
    await expect(run).resolves.toMatchObject({
      financial: { budgetExhausted: true, needsContinuation: true, processed: 0 },
      inbox: { budgetExhausted: true, needsContinuation: true, processed: 1, retries: 1 },
    });
    expect(inbox.processDueOne).toHaveBeenCalledTimes(1);
    expect(reconciliation.reconcileFinancialDueOne).not.toHaveBeenCalled();
  });

  it("rechecks after a slow claim and lets the other domain use its smaller margin", async () => {
    const { inbox, reconciliation, service } = build();
    inbox.processDueOne.mockImplementationOnce(async (canProcess: () => boolean) => {
      await new Promise<void>((resolve) => setTimeout(resolve, FALLBACK_CLAIM_MARGIN_MS + 1));
      return canProcess() ? "processed" : "deferred";
    });
    const run = service.run(INBOX_WORK_MARGIN_MS + FALLBACK_CLAIM_MARGIN_MS);
    await jest.runAllTimersAsync();
    await expect(run).resolves.toMatchObject({
      financial: emptyFallbackDomainResult(),
      inbox: { budgetExhausted: true, needsContinuation: true, processed: 0 },
    });
    expect(inbox.processDueOne).toHaveBeenCalledTimes(1);
    expect(reconciliation.reconcileFinancialDueOne).toHaveBeenCalledTimes(1);
  });

  it("re-reads at most one batch of unresolved attempts, isolated from the other domains", async () => {
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const { inbox, reconciliation, service } = build();
    inbox.processDueOne.mockRejectedValueOnce(new Error("down"));
    reconciliation.reconcileUnresolvedDueOne.mockResolvedValue("unresolved");
    await expect(service.run(PAYMENT_CRON_WORK_BUDGET_MS)).resolves.toMatchObject({
      inbox: { failed: true },
      pending: { failed: false, processed: PAYMENT_CRON_FALLBACK_BATCH, unresolved: PAYMENT_CRON_FALLBACK_BATCH },
    });
    expect(reconciliation.reconcileUnresolvedDueOne).toHaveBeenCalledTimes(PAYMENT_CRON_FALLBACK_BATCH);
  });

  it("isolates domain errors and preserves earlier outcomes without exposing details", async () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const { inbox, reconciliation, service } = build();
    inbox.processDueOne.mockResolvedValueOnce("retry").mockRejectedValueOnce(new Error("secret=private"));
    reconciliation.reconcileFinancialDueOne.mockResolvedValueOnce("applied");
    await expect(service.run(PAYMENT_CRON_WORK_BUDGET_MS)).resolves.toMatchObject({
      financial: { failed: false, processed: 1 },
      inbox: { failed: true, needsContinuation: true, processed: 1, retries: 1 },
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain("private");
  });
});
