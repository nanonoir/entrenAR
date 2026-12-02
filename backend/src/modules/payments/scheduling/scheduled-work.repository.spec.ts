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

  it("bounds recovery claims and filters kinds", async () => {
    const { repository, sqlOf } = harness([]);
    await repository.claimDue(500, ["reconcile", "reset"]);
    const sql = sqlOf();
    expect(sql.values).toEqual(expect.arrayContaining(["RECONCILE", "RESET", 20]));
    expect(sql.sql).toContain("ORDER BY \"deadline\" ASC");
  });

  it.each([
    ["complete", (r: ScheduledWorkRepository) => r.complete(CLAIM)],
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

  it("retry advances the generation so the new deadline is republished", async () => {
    const { repository, sqlOf } = harness([{ id: CLAIM.id }]);
    await repository.retry(CLAIM, DEADLINE);
    expect(sqlOf().sql).toContain('"generation" = "generation" + 1');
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

  it("lists unpublished generations and records publication only for the same generation", async () => {
    const { repository, sqlOf } = harness([{ deadline: DEADLINE, generation: 2, id: CLAIM.id, kind: "RESET" }]);
    await expect(repository.unpublished(10)).resolves.toEqual([{ deadline: DEADLINE, generation: 2, id: CLAIM.id, kind: "reset" }]);
    expect(sqlOf().sql).toContain('"publishedGeneration" < "generation"');

    const second = harness([]);
    await expect(second.repository.markPublished({ generation: 1, id: CLAIM.id, kind: "reset" })).resolves.toBe(false);
    expect(second.sqlOf().values).toEqual(expect.arrayContaining([CLAIM.id, 1, "RESET"]));
  });
});
