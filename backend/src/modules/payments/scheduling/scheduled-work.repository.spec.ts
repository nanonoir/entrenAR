import { Prisma } from "../../../generated/prisma/client";
import type { PrismaService } from "../../../common/prisma/prisma.service";
import { isOpaqueId } from "./qstash.publisher";
import { ScheduledWorkRepository, type ScheduledWorkClaim } from "./scheduled-work.repository";

const DEADLINE = new Date("2026-12-03T12:00:00.000Z");

function harness(rows: unknown[] = []) {
  const queryRaw = jest.fn().mockResolvedValue(rows);
  const repository = new ScheduledWorkRepository({ $queryRaw: queryRaw } as unknown as PrismaService);
  const sqlOf = (call = 0) => (queryRaw.mock.calls[call][0] as Prisma.Sql);
  return { queryRaw, repository, sqlOf };
}

const CLAIM: ScheduledWorkClaim = {
  attempts: 1, deadline: DEADLINE, generation: 3, id: "abcDEF0123456789_-xyz", kind: "expire", leaseFence: 7, subjectKey: "order-1",
};

describe("ScheduledWorkRepository", () => {
  const request = { deadline: DEADLINE, kind: "expire" as const, subjectKey: "order-1" };
  const pending = { deadline: DEADLINE, generation: 1, id: CLAIM.id, kind: "EXPIRE" };
  const invocation = { ...pending, kind: "expire" };

  it("creates a preadmission row without updating on conflict", async () => {
    const { queryRaw, repository, sqlOf } = harness([pending]);

    await expect(repository.createOrReadForAdmission(request)).resolves.toEqual(invocation);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(sqlOf().sql).toContain('ON CONFLICT ("kind", "subjectKey") DO NOTHING');
  });

  it.each([[[pending], invocation], [[], null]] as const)(
    "reads a preadmission conflict in a separate statement, reusing only a matching pending row (%j)",
    async (rows, expected) => {
      const { queryRaw, repository, sqlOf } = harness();
      queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(rows);

      await expect(repository.createOrReadForAdmission(request)).resolves.toEqual(expected);
      expect(queryRaw).toHaveBeenCalledTimes(2);
      expect(sqlOf(1).sql).toContain('AND "deadline" = ');
      expect(sqlOf(1).sql).toContain(`AND "status" = 'PENDING'`);
      expect(sqlOf(1).values).toEqual(["EXPIRE", "order-1", DEADLINE.toISOString()]);
    },
  );

  it("schedules through the caller's transaction with an opaque id and maps the kind", async () => {
    const tx = { $queryRaw: jest.fn().mockResolvedValue([{ deadline: DEADLINE, generation: 1, id: "abcDEF0123456789_-xyz", kind: "EXPIRE" }]) };
    const { queryRaw, repository } = harness();

    const result = await repository.schedule(tx, { deadline: DEADLINE, kind: "expire", subjectKey: "order-1" });

    expect(queryRaw).not.toHaveBeenCalled();
    expect(result).toEqual({ deadline: DEADLINE, generation: 1, id: "abcDEF0123456789_-xyz", kind: "expire" });
    const sql = tx.$queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(isOpaqueId(sql.values[0])).toBe(true);
    expect(sql.values).toEqual(expect.arrayContaining(["EXPIRE", "order-1", DEADLINE.toISOString()]));
    expect(sql.sql).toContain('ON CONFLICT ("kind", "subjectKey")');
    expect(sql.sql).toContain('"generation" + 1');
  });

  it("only discards the exact unbound pending reconcile generation", async () => {
    const { repository, sqlOf } = harness();
    await repository.discardUnboundAttempt({ ...CLAIM, kind: "reconcile" });
    expect(sqlOf().values).toEqual([CLAIM.id, CLAIM.generation]);
    expect(sqlOf().sql).toContain("'RECONCILE'");
    expect(sqlOf().sql).toContain("'PENDING'");
    expect(sqlOf().sql).toContain('NOT EXISTS (SELECT 1 FROM "PaymentAttempt"');
  });

  it("does not offer unpublished reconcile work without a committed attempt for broker recovery", async () => {
    const { repository, sqlOf } = harness();
    await repository.unpublished(10);
    expect(sqlOf().sql).toContain(`"kind" <> 'RECONCILE'`);
    expect(sqlOf().sql).toContain('OR EXISTS (SELECT 1 FROM "PaymentAttempt"');
  });

  it("finds only the current unpaid order expiry through an exact predecessor wake", async () => {
    const { queryRaw, repository, sqlOf } = harness([{ ...pending, publishedGeneration: 0 }]);
    const reconcile = { id: "predecessor_123456", generation: 3, kind: "reconcile" as const };
    await expect(repository.expiryToPublishByReconcileWake(reconcile)).resolves.toEqual(invocation);
    expect(sqlOf().values).toEqual([reconcile.id, reconcile.generation]);
    expect(sqlOf().sql).toContain('predecessor."subjectKey" = attempt."id"');
    expect(sqlOf().sql).toContain('payment."retryUntil" IS NOT NULL');

    queryRaw.mockResolvedValueOnce([{ ...pending, publishedGeneration: 1 }]).mockResolvedValueOnce([{ id: null }]).mockResolvedValueOnce([]);
    await expect(repository.expiryToPublishByAttempt("attempt")).resolves.toBeNull();
    await expect(repository.expiryToPublishByAttempt("attempt")).resolves.toBe("absent");
    await expect(repository.expiryToPublishByAttempt("attempt")).resolves.toBeNull();
  });

  it("claims only the exact generation and kind, skipping locked rows", async () => {
    const { repository, sqlOf } = harness([
      { attempts: 1, deadline: DEADLINE, generation: 3, id: CLAIM.id, kind: "EXPIRE", leaseFence: 7, subjectKey: "order-1" },
    ]);

    await expect(repository.claim({ generation: 3, id: CLAIM.id, kind: "expire" })).resolves.toEqual(CLAIM);

    const sql = sqlOf();
    expect(sql.values).toEqual(expect.arrayContaining([CLAIM.id, 3, "EXPIRE"]));
    expect(sql.sql).toContain('"generation" = ');
    expect(sql.sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql.sql).toContain('"leaseFence" = "leaseFence" + 1');
  });

  it("returns null for a stale, not-due or leased message", async () => {
    const { repository } = harness([]);
    await expect(repository.claim({ generation: 1, id: CLAIM.id, kind: "expire" })).resolves.toBeNull();
  });

  it("lists bounded, ordered candidates without claiming them", async () => {
    const { repository, sqlOf } = harness([{ generation: 3, id: CLAIM.id, kind: "EXPIRE" }]);
    await expect(repository.dueCandidates(500)).resolves.toEqual([{ generation: 3, id: CLAIM.id, kind: "expire" }]);
    const sql = sqlOf();
    expect(sql.values).toContain(20);
    expect(sql.sql).toContain('ORDER BY "deadline" ASC, "id" ASC');
    expect(sql.sql).not.toContain("UPDATE");
  });

  it.each([
    ["complete", (r: ScheduledWorkRepository) => r.complete(CLAIM)],
    ["requeueDelivery", (r: ScheduledWorkRepository) => r.requeueDelivery(CLAIM)],
    ["fail", (r: ScheduledWorkRepository) => r.fail(CLAIM, "boom")],
    ["retry", (r: ScheduledWorkRepository) => r.retry(CLAIM, DEADLINE, "later")],
    ["extendLease", (r: ScheduledWorkRepository) => r.extendLease(CLAIM)],
  ])("%s is conditional on the claim fence, PROCESSING status and live DB lease", async (_name, run) => {
    const { repository, sqlOf } = harness([{ id: CLAIM.id }]);
    await expect(run(repository)).resolves.toBe(true);
    const sql = sqlOf();
    expect(sql.values).toEqual(expect.arrayContaining([CLAIM.id, CLAIM.leaseFence]));
    expect(sql.sql).toContain('"leaseFence" = ');
    expect(sql.sql).toContain("'PROCESSING'");
    expect(sql.sql).toContain(`"leaseUntil" > (clock_timestamp() AT TIME ZONE 'UTC')`);
  });

  it("reports a lost fence as false", async () => {
    const { repository } = harness([]);
    await expect(repository.complete(CLAIM)).resolves.toBe(false);
  });

  it("retry advances the generation and resets attempts for the new deadline", async () => {
    const { repository, sqlOf } = harness([{ id: CLAIM.id }]);
    await repository.retry(CLAIM, DEADLINE);
    expect(sqlOf().sql).toContain('"generation" = "generation" + 1');
    expect(sqlOf().sql).toContain('"attempts" = 0');
  });

  it("cancel advances generation and fence for unresolved rows only", async () => {
    const tx = { $queryRaw: jest.fn().mockResolvedValue([{ id: CLAIM.id }]) };
    const { repository } = harness();
    await expect(repository.cancel(tx, "expire", "order-1")).resolves.toBe(true);
    const sql = tx.$queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.sql).toContain('"generation" = "generation" + 1');
    expect(sql.sql).toContain('"leaseFence" = "leaseFence" + 1');
    expect(sql.sql).toContain("IN ('PENDING', 'PROCESSING')");
  });

  it.each([
    [[], "stale"],
    [[{ status: "PENDING", generation: 2, deadline: DEADLINE, leaseUntil: null, now: DEADLINE }], "stale"],
    [[{ status: "PENDING", generation: 3, deadline: new Date(DEADLINE.getTime() + 1), leaseUntil: null, now: DEADLINE }], "early"],
    [[{ status: "PENDING", generation: 3, deadline: DEADLINE, leaseUntil: null, now: DEADLINE }], "due"],
    [[{ status: "PROCESSING", generation: 3, deadline: DEADLINE, leaseUntil: new Date(DEADLINE.getTime() + 1), now: DEADLINE }], "leased"],
    [[{ status: "PROCESSING", generation: 3, deadline: DEADLINE, leaseUntil: DEADLINE, now: DEADLINE }], "due"],
    [[{ status: "COMPLETED", generation: 3, deadline: DEADLINE, leaseUntil: null, now: DEADLINE }], "stale"],
  ])("inspect classifies %j as %s", async (rows, expected) => {
    const { repository } = harness(rows);
    await expect(repository.inspect({ generation: 3, id: CLAIM.id, kind: "expire" })).resolves.toBe(expected);
  });

  it.each(["PENDING", "PROCESSING"])("returns an unaccepted newer generation in %s for targeted repair", async (status) => {
    const { repository, sqlOf } = harness([
      { deadline: DEADLINE, generation: 4, publishedGeneration: 3, id: CLAIM.id, kind: "EXPIRE", status },
    ]);
    await expect(repository.inspect(CLAIM)).resolves.toEqual({
      unpublished: { deadline: DEADLINE, generation: 4, id: CLAIM.id, kind: "expire" },
    });
    expect(sqlOf().values).toEqual([CLAIM.id, "EXPIRE"]);
  });

  it.each([
    ["PENDING", 4],
    ["CANCELLED", 3],
    ["FAILED", 3],
  ])("classifies %s generation 4 with publication %i as stale", async (status, publishedGeneration) => {
    const { repository } = harness([{ generation: 4, publishedGeneration, status }]);
    await expect(repository.inspect(CLAIM)).resolves.toBe("stale");
  });

  it("lists unpublished generations and records publication only for the same generation", async () => {
    const { repository, sqlOf } = harness([{ deadline: DEADLINE, generation: 2, id: CLAIM.id, kind: "RESET" }]);
    await expect(repository.unpublished(10)).resolves.toEqual([{ deadline: DEADLINE, generation: 2, id: CLAIM.id, kind: "reset" }]);
    expect(sqlOf().sql).toContain('"publishedGeneration" < "generation"');

    const second = harness([]);
    await expect(second.repository.markPublished({ generation: 1, id: CLAIM.id, kind: "reset" })).resolves.toBe(false);
    expect(second.sqlOf().values).toEqual(expect.arrayContaining([CLAIM.id, 1, "RESET"]));
  });

  it("reports due and unpublished backlog without taking leases", async () => {
    const backlog = { due: true, unpublished: false };
    const { repository, sqlOf } = harness([backlog]);
    await expect(repository.recoveryBacklog()).resolves.toEqual(backlog);
    expect(sqlOf().sql).toContain('"leaseUntil" <=');
    expect(sqlOf().sql).toContain('"publishedGeneration" < "generation"');
    expect(sqlOf().sql).not.toContain("UPDATE");
  });
});
