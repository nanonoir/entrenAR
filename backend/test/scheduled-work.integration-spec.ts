import { randomUUID } from "node:crypto";

import { PrismaService } from "../src/common/prisma/prisma.service";
import {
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

  async function scheduleDue() {
    const [clock] = await prisma.$queryRaw<Array<{ deadline: Date }>>`
      SELECT (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second' AS "deadline"
    `;
    if (!clock) throw new Error("Expected the database clock");
    const subjectKey = randomUUID();
    const work = await repository.schedule(prisma, { deadline: clock.deadline, kind: "expire", subjectKey });
    ids.push(work.id);
    expect(work.deadline.getTime()).toBe(clock.deadline.getTime());
    return { ...work, subjectKey };
  }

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
