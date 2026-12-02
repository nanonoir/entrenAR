import { ConflictException } from "@nestjs/common";

import { MUTATION_GATE_TRANSACTION_TIMEOUT_MS } from "../../../common/prisma/mutation-gate";
import { Prisma } from "../../../generated/prisma/client";
import type { PrismaService } from "../../../common/prisma/prisma.service";
import { PaymentSchedulingAdmission, type AdmissionStore } from "./payment-scheduling-admission";
import type { ScheduledInvocation } from "./qstash.publisher";
import { SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS, ScheduledWorkRepository } from "./scheduled-work.repository";

const DEADLINE = new Date("2026-12-03T12:00:00.000Z");
const INVOCATION: ScheduledInvocation = { deadline: DEADLINE, generation: 2, id: "abcDEF0123456789_-xyz", kind: "reconcile" };
const REQUEST = { deadline: DEADLINE, kind: "reconcile" as const, subjectKey: "attempt-1" };
const executor = { $queryRaw: jest.fn() };

function build(overrides: { required?: boolean; store?: Partial<jest.Mocked<AdmissionStore>>; publish?: jest.Mock } = {}) {
  const store: jest.Mocked<AdmissionStore> = {
    createOrReadForAdmission: jest.fn().mockResolvedValue(INVOCATION),
    lockPublished: jest.fn().mockResolvedValue(true),
    ...overrides.store,
  };
  const publish = overrides.publish ?? jest.fn().mockResolvedValue(true);
  const admission = new PaymentSchedulingAdmission({
    publisher: { publishInvocation: publish }, required: overrides.required ?? true, store,
  });
  return { admission, publish, store };
}

describe("PaymentSchedulingAdmission", () => {
  it("persists, then waits for broker acceptance, before returning a ticket", async () => {
    const order: string[] = [];
    const { admission } = build({
      publish: jest.fn().mockImplementation(async () => { order.push("publish"); return true; }),
      store: { createOrReadForAdmission: jest.fn().mockImplementation(async () => { order.push("persist"); return INVOCATION; }) },
    });

    await expect(admission.preadmit(REQUEST)).resolves.toEqual({ invocation: INVOCATION });
    expect(order).toEqual(["persist", "publish"]);
  });

  it.each([
    ["the row cannot be persisted", { store: { createOrReadForAdmission: jest.fn().mockRejectedValue(new Error("db")) } }],
    ["the broker rejects", { publish: jest.fn().mockResolvedValue(false) }],
    ["the publisher throws", { publish: jest.fn().mockRejectedValue(new Error("net")) }],
  ] as const)("fails closed when %s", async (_name, overrides) => {
    const { admission } = build(overrides);

    await expect(admission.preadmit(REQUEST)).rejects.toMatchObject({ response: { code: "PAYMENT_METHOD_UNAVAILABLE" } });
  });

  it("rejects an incompatible obligation before publishing", async () => {
    const { admission, publish, store } = build({
      store: { createOrReadForAdmission: jest.fn().mockResolvedValue(null) },
    });

    await expect(admission.preadmit(REQUEST)).rejects.toMatchObject({ response: { code: "PAYMENT_METHOD_UNAVAILABLE" } });
    expect(store.createOrReadForAdmission).toHaveBeenCalledWith(REQUEST);
    expect(publish).not.toHaveBeenCalled();
  });

  it("is a pass-through while the durable scheduler is not the wake-up mechanism", async () => {
    const { admission, publish, store } = build({ required: false });

    await expect(admission.preadmit(REQUEST)).resolves.toBeNull();
    await expect(admission.assertCut(executor, null)).resolves.toBeUndefined();
    expect(store.createOrReadForAdmission).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(store.lockPublished).not.toHaveBeenCalled();
  });

  it("locks the accepted generation inside the business transaction", async () => {
    const { admission, store } = build();
    const ticket = await admission.preadmit(REQUEST);

    await expect(admission.assertCut(executor, ticket)).resolves.toBeUndefined();
    expect(store.lockPublished).toHaveBeenCalledWith(executor, INVOCATION);
  });

  it("rolls the business transaction back when the generation is no longer live or no ticket exists", async () => {
    const { admission } = build({ store: { lockPublished: jest.fn().mockResolvedValue(false) } });
    const ticket = await admission.preadmit(REQUEST);

    await expect(admission.assertCut(executor, ticket)).rejects.toBeInstanceOf(ConflictException);
    await expect(build().admission.assertCut(executor, null)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe("ScheduledWorkRepository.lockPublished", () => {
  it("locks the exact published, unclaimed generation before checking its remaining lead time", async () => {
    const tx = { $queryRaw: jest.fn().mockResolvedValue([{ id: INVOCATION.id }]) };
    const repository = new ScheduledWorkRepository({} as PrismaService);

    await expect(repository.lockPublished(tx, INVOCATION)).resolves.toBe(true);
    const sql = tx.$queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.sql).toMatch(/AS MATERIALIZED \([\s\S]*FOR UPDATE\s*\)\s*SELECT "id" FROM locked\s*WHERE "deadline" > \(clock_timestamp\(\)/);
    expect(sql.sql).toContain('"publishedGeneration" = "generation"');
    expect(sql.sql).toContain("'PENDING'");
    expect(sql.values).toEqual([INVOCATION.id, "RECONCILE", 2, DEADLINE.toISOString(), SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS]);
    expect(SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS).toBeGreaterThan(MUTATION_GATE_TRANSACTION_TIMEOUT_MS);

    tx.$queryRaw.mockResolvedValue([]);
    await expect(repository.lockPublished(tx, INVOCATION)).resolves.toBe(false);
  });
});
