import { randomUUID } from "node:crypto";

import { PrismaService } from "../src/common/prisma/prisma.service";
import { PaymentsTransaction } from "../src/modules/payments/payments-transaction";
import { PaymentSchedulingAdmission } from "../src/modules/payments/scheduling/payment-scheduling-admission";
import {
  SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS,
  SCHEDULED_WORK_LEASE_SECONDS,
  ScheduledWorkRepository,
  type ScheduledWorkClaim,
} from "../src/modules/payments/scheduling/scheduled-work.repository";

describe("Scheduled work leases (PostgreSQL integration)", () => {
  let prisma: PrismaService;
  let repository: ScheduledWorkRepository;
  const ids: string[] = [];

  beforeAll(() => {
    prisma = new PrismaService();
    repository = new ScheduledWorkRepository(prisma);
  });

  afterAll(async () => {
    try {
      for (const id of ids) {
        await prisma.$executeRaw`DELETE FROM "ScheduledWork" WHERE "id" = ${id}`;
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  async function requestFromNow(leadMs: number) {
    const [clock] = await prisma.$queryRaw<Array<{ deadline: Date }>>`
      SELECT (clock_timestamp() AT TIME ZONE 'UTC') + (${leadMs} * interval '1 millisecond') AS "deadline"
    `;
    if (!clock) throw new Error("Expected the database clock");
    return { deadline: clock.deadline, kind: "expire" as const, subjectKey: randomUUID() };
  }

  async function scheduleFromNow(leadMs: number) {
    const request = await requestFromNow(leadMs);
    const work = await repository.schedule(prisma, request);
    ids.push(work.id);
    expect(work.deadline.getTime()).toBe(request.deadline.getTime());
    return { ...work, subjectKey: request.subjectKey };
  }

  const scheduleDue = () => scheduleFromNow(-1_000);

  it.each([
    ["past due", -1_000, false],
    ["too close", SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS - 1_000, false],
    ["far enough ahead", SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS + 30_000, true],
  ] as const)("admits only a published generation with enough DB lead time (%s)", async (_name, leadMs, admitted) => {
    const work = await scheduleFromNow(leadMs);
    const transaction = new PaymentsTransaction(prisma);
    const lockPublished = () => transaction.run((tx) => repository.lockPublished(tx, work));

    await expect(lockPublished()).resolves.toBe(false);
    expect(await repository.markPublished(work)).toBe(true);
    await expect(lockPublished()).resolves.toBe(admitted);
  });

  it("rejects an admission whose lead time ran out behind a lock-only blocker", async () => {
    const work = await scheduleFromNow(SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS + 1_500);
    expect(await repository.markPublished(work)).toBe(true);
    const transaction = new PaymentsTransaction(prisma);
    let cut: Promise<boolean> | undefined;

    try {
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "ScheduledWork" WHERE "id" = ${work.id} FOR UPDATE`;
        cut = transaction.run((tx) => repository.lockPublished(tx, work));
        const [lock] = await tx.$queryRaw<Array<{ blocked: boolean }>>`
          WITH sleeper AS MATERIALIZED (
            SELECT pg_sleep_until(("deadline" AT TIME ZONE 'UTC')
              - (${SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS} * interval '1 millisecond') + interval '20 milliseconds')
            FROM "ScheduledWork" WHERE "id" = ${work.id}
          )
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE locktype = 'transactionid' AND NOT granted
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          ) AS "blocked" FROM sleeper
        `;
        expect(lock?.blocked).toBe(true);
      });
    } finally {
      await expect(cut).resolves.toBe(false);
    }
  });

  it("keeps the obligation when a competing preadmission fails or the business transaction rolls back", async () => {
    const work = await scheduleFromNow(SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS + 30_000);
    const transaction = new PaymentsTransaction(prisma);
    const deps = { mode: "durable" as const, store: repository };
    const winner = new PaymentSchedulingAdmission({
      ...deps, publisher: { publishInvocation: (invocation) => repository.markPublished(invocation) },
    });
    const loser = new PaymentSchedulingAdmission({
      ...deps, publisher: { publishInvocation: async () => {
        // Both contenders scheduled the same generation; the other publisher succeeds first.
        ticket = await winner.preadmit(work);
        return false;
      } },
    });
    let ticket: Awaited<ReturnType<PaymentSchedulingAdmission["preadmit"]>> = null;

    await expect(loser.preadmit(work)).rejects.toMatchObject({ response: { code: "PAYMENT_METHOD_UNAVAILABLE" } });
    const { subjectKey: _subjectKey, ...invocation } = work;
    expect(ticket).toEqual({ invocation });
    const rollback = new Error("business rollback");
    await expect(transaction.run(async (tx) => {
      await winner.assertCut(tx, ticket);
      throw rollback;
    })).rejects.toThrow(rollback);
    await expect(transaction.run((tx) => winner.assertCut(tx, ticket))).resolves.toBeUndefined();
  });

  it.each([
    ["matching", 0, 2],
    ["conflicting", 1_000, 1],
  ] as const)("parallel first preadmissions keep just one generation with %s deadlines", async (_name, offsetMs, acceptedCount) => {
    const first = await requestFromNow(SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS + 30_000);
    const second = { ...first, deadline: new Date(first.deadline.getTime() + offsetMs) };
    const publishInvocation = jest.fn(async (invocation: Parameters<typeof repository.markPublished>[0]) => {
      await repository.markPublished(invocation);
      return true;
    });
    const admission = new PaymentSchedulingAdmission({ mode: "durable", store: repository, publisher: { publishInvocation } });
    const results = await Promise.allSettled([admission.preadmit(first), admission.preadmit(second)]);
    const rows = await prisma.scheduledWork.findMany({ where: { subjectKey: first.subjectKey } });
    ids.push(...rows.map((row) => row.id));

    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({ generation: 1, publishedGeneration: 1, leaseFence: 0, status: "PENDING" });
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(acceptedCount);
    expect(publishInvocation).toHaveBeenCalledTimes(acceptedCount);
    const transaction = new PaymentsTransaction(prisma);
    for (const [index, result] of results.entries()) {
      const deadline = index === 0 ? first.deadline : second.deadline;
      if (result.status === "fulfilled") {
        expect(result.value).toEqual({ invocation: { deadline, generation: 1, id: row?.id, kind: first.kind } });
        expect(row?.deadline).toEqual(deadline);
        await expect(transaction.run((tx) => admission.assertCut(tx, result.value))).resolves.toBeUndefined();
      } else {
        expect(result.reason).toMatchObject({ response: { code: "PAYMENT_METHOD_UNAVAILABLE" } });
        expect(row?.deadline).not.toEqual(deadline);
      }
    }
  });

  it("does not reuse a claimed or completed row even at the same deadline", async () => {
    const work = await scheduleDue();
    const claim = await repository.claim(work);
    if (!claim) throw new Error("Expected a claim");
    const readRow = () => prisma.scheduledWork.findUniqueOrThrow({ where: { id: work.id } });

    const claimedRow = await readRow();
    await expect(repository.createOrReadForAdmission(work)).resolves.toBeNull();
    await expect(readRow()).resolves.toEqual(claimedRow);

    expect(await repository.complete(claim)).toBe(true);
    const completedRow = await readRow();
    await expect(repository.createOrReadForAdmission(work)).resolves.toBeNull();
    await expect(readRow()).resolves.toEqual(completedRow);
  });

  it.each([
    ["complete", (r: ScheduledWorkRepository, c: ScheduledWorkClaim) => r.complete(c)],
    ["fail", (r: ScheduledWorkRepository, c: ScheduledWorkClaim) => r.fail(c, "expired-test")],
    ["retry", (r: ScheduledWorkRepository, c: ScheduledWorkClaim) => r.retry(c, c.deadline)],
    ["extendLease", (r: ScheduledWorkRepository, c: ScheduledWorkClaim) => r.extendLease(c)],
  ] as const)("%s rejects an expired holder before and after reclaim, but accepts the current holder", async (_name, mutate) => {
    const work = await scheduleDue();
    const claims = await Promise.all([repository.claim(work), repository.claim(work)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const original = claims.find((claim) => claim !== null);
    if (!original) throw new Error("Expected an initial claim");

    const [lease] = await prisma.$queryRaw<Array<{ duration: number; live: boolean }>>`
      SELECT EXTRACT(EPOCH FROM "leaseUntil" - "updatedAt")::float8 AS duration,
             "leaseUntil" > (clock_timestamp() AT TIME ZONE 'UTC') AS live
      FROM "ScheduledWork" WHERE "id" = ${work.id}
    `;
    expect(lease?.live).toBe(true);
    expect(lease?.duration).toBeCloseTo(SCHEDULED_WORK_LEASE_SECONDS, 2);
    await prisma.$executeRaw`
      UPDATE "ScheduledWork" SET "leaseUntil" = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second'
      WHERE "id" = ${work.id}
    `;
    const snapshot = () => prisma.$queryRaw`SELECT * FROM "ScheduledWork" WHERE "id" = ${work.id}`;
    const expired = await snapshot();
    await expect(mutate(repository, original)).resolves.toBe(false);
    await expect(snapshot()).resolves.toEqual(expired);

    const current = await repository.claim(work);
    expect(current).toMatchObject({ leaseFence: original.leaseFence + 1, generation: original.generation, attempts: 2 });
    const reclaimed = await snapshot();
    await expect(mutate(repository, original)).resolves.toBe(false);
    await expect(snapshot()).resolves.toEqual(reclaimed);
    if (!current) throw new Error("Expected a recovery claim");
    await expect(mutate(repository, current)).resolves.toBe(true);
  });

  it("checks lease expiry after waiting for a row lock, even if the blocker did not update the row", async () => {
    const work = await scheduleDue();
    const claim = await repository.claim(work);
    if (!claim) throw new Error("Expected an initial claim");
    await prisma.$executeRaw`
      UPDATE "ScheduledWork" SET "leaseUntil" = (clock_timestamp() AT TIME ZONE 'UTC') + interval '2 seconds'
      WHERE "id" = ${work.id}
    `;

    let completion: Promise<boolean> | undefined;
    try {
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "ScheduledWork" WHERE "id" = ${work.id} FOR UPDATE`;
        completion = repository.complete(claim);
        // Keep the lock through expiry and verify the completion is still queued behind it.
        const [lock] = await tx.$queryRaw<Array<{ blocked: boolean }>>`
          WITH sleeper AS MATERIALIZED (
            SELECT pg_sleep_until(("leaseUntil" AT TIME ZONE 'UTC') + interval '20 milliseconds')
            FROM "ScheduledWork" WHERE "id" = ${work.id}
          )
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE locktype = 'transactionid' AND NOT granted
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          ) AS "blocked" FROM sleeper
        `;
        expect(lock?.blocked).toBe(true);
      });
    } finally {
      await expect(completion).resolves.toBe(false);
    }
    expect(await repository.claim(work)).toMatchObject({ leaseFence: claim.leaseFence + 1, attempts: 2 });
  });

  it.each([
    ["reschedule", "pending"],
    ["reschedule", "claimed"],
    ["cancel", "pending"],
    ["cancel", "claimed"],
  ] as const)("%s invalidates the previous generation of %s work", async (action, initialStatus) => {
    const work = await scheduleDue();
    const original = initialStatus === "claimed" ? await repository.claim(work) : null;
    if (initialStatus === "claimed" && !original) throw new Error("Expected an initial claim");

    const readRow = () => prisma.scheduledWork.findUniqueOrThrow({ where: { id: work.id } });
    const before = await readRow();
    const nextDeadline = new Date(work.deadline.getTime() - 1_000);
    const next = await prisma.$transaction(async (tx) => {
      const replacement = action === "reschedule"
        ? await repository.schedule(tx, { ...work, deadline: nextDeadline })
        : null;
      if (action === "cancel") {
        await expect(repository.cancel(tx, work.kind, work.subjectKey)).resolves.toBe(true);
      }
      if (initialStatus === "pending") {
        // The other connection still sees the old due generation, but the transaction holds its row lock.
        await expect(readRow()).resolves.toEqual(before);
        await expect(repository.claim(work)).resolves.toBeNull();
      }
      return replacement;
    });

    const changed = await readRow();
    expect(changed).toMatchObject({
      generation: work.generation + 1,
      leaseFence: before.leaseFence + 1,
      leaseUntil: null,
      status: action === "reschedule" ? "PENDING" : "CANCELLED",
      publishedGeneration: 0,
      publishedAt: null,
    });
    await expect(repository.claim(work)).resolves.toBeNull();
    if (original) {
      await expect(repository.complete(original)).resolves.toBe(false);
    }
    await expect(repository.markPublished(work)).resolves.toBe(false);
    await expect(readRow()).resolves.toEqual(changed);

    if (action === "reschedule") {
      if (!next) throw new Error("Expected a replacement generation");
      expect(next).toEqual({ id: work.id, kind: work.kind, generation: changed.generation, deadline: nextDeadline });
      await expect(repository.markPublished(next)).resolves.toBe(true);
      const published = await readRow();
      expect(published.publishedGeneration).toBe(next.generation);
      expect(published.publishedAt).toBeInstanceOf(Date);
      await expect(repository.markPublished(work)).resolves.toBe(false);
      await expect(readRow()).resolves.toEqual(published);
      await expect(repository.claim(next)).resolves.toMatchObject({
        generation: next.generation,
        leaseFence: changed.leaseFence + 1,
        attempts: 1,
      });
    } else {
      const cancelled = { ...work, generation: changed.generation };
      await expect(repository.markPublished(cancelled)).resolves.toBe(false);
      await expect(repository.claim(cancelled)).resolves.toBeNull();
      await expect(readRow()).resolves.toEqual(changed);
    }
  });
});
