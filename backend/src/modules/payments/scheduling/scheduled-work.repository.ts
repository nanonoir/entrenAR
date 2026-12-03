import { Injectable } from "@nestjs/common";
import { randomBytes } from "node:crypto";

import { MUTATION_GATE_TRANSACTION_TIMEOUT_MS } from "../../../common/prisma/mutation-gate";
import { PrismaService } from "../../../common/prisma/prisma.service";
import { Prisma } from "../../../generated/prisma/client";
import type { ScheduledInvocation, ScheduledInvocationIdentity, ScheduledInvocationKind } from "./qstash.publisher";

export const SCHEDULED_WORK_LEASE_SECONDS = 60;
export const SCHEDULED_WORK_MAX_CLAIM_BATCH = 20;
const ADMISSION_COMMIT_MARGIN_MS = 2_000;
// CheckoutTransaction and PaymentsTransaction both use the shared gate's timeout without overrides.
export const SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS = MUTATION_GATE_TRANSACTION_TIMEOUT_MS + ADMISSION_COMMIT_MARGIN_MS;

/** Mutations accept the caller's transaction so a deadline commits atomically with the business change it guards. */
export type ScheduledWorkExecutor = Pick<Prisma.TransactionClient, "$queryRaw">;

export interface ScheduleRequest {
  deadline: Date;
  kind: ScheduledInvocationKind;
  /** Stable identity of the guarded subject (order, attempt or reset slot). Never exposed to the broker. */
  subjectKey: string;
}

/** Fence-bearing handle of a claimed row; every later write is conditional on it. */
export interface ScheduledWorkClaim extends ScheduledInvocation {
  attempts: number;
  leaseFence: number;
  subjectKey: string;
}

/** A superseded message can still wake its own newer, unaccepted generation. */
export type ScheduledWorkState = "stale" | "early" | "leased" | "due" | { unpublished: ScheduledInvocation };

interface ClaimRow {
  attempts: number;
  deadline: Date;
  generation: number;
  id: string;
  kind: string;
  leaseFence: number;
  subjectKey: string;
}

interface WorkRow {
  deadline: Date;
  generation: number;
  id: string;
  kind: string;
}

const lower = (kind: string): ScheduledInvocationKind => kind.toLowerCase() as ScheduledInvocationKind;
const upper = (kind: ScheduledInvocationKind): string => kind.toUpperCase();
const DB_NOW = Prisma.sql`(clock_timestamp() AT TIME ZONE 'UTC')`;

function toClaim(row: ClaimRow): ScheduledWorkClaim {
  return {
    attempts: row.attempts,
    deadline: row.deadline,
    generation: row.generation,
    id: row.id,
    kind: lower(row.kind),
    leaseFence: row.leaseFence,
    subjectKey: row.subjectKey,
  };
}

function toInvocation(row: WorkRow): ScheduledInvocation {
  return { deadline: row.deadline, generation: row.generation, id: row.id, kind: lower(row.kind) };
}

/**
 * Persistence of versioned deadlines. The row is the authority: a broker message only carries
 * (id, generation, kind) and is honoured only while it still matches the persisted generation and a live lease.
 */
@Injectable()
export class ScheduledWorkRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Preadmission outside the business transaction never mutates an existing obligation. */
  async createOrReadForAdmission(request: ScheduleRequest): Promise<ScheduledInvocation | null> {
    const deadline = request.deadline.toISOString();
    const kind = upper(request.kind);
    const [created] = await this.prisma.$queryRaw<WorkRow[]>(Prisma.sql`
      INSERT INTO "ScheduledWork" ("id", "kind", "subjectKey", "deadline", "updatedAt")
      VALUES (${newWorkId()}, ${kind}::"ScheduledWorkKind", ${request.subjectKey},
              ${deadline}::timestamptz AT TIME ZONE 'UTC', ${DB_NOW})
      ON CONFLICT ("kind", "subjectKey") DO NOTHING
      RETURNING "id", "kind", "generation", "deadline"
    `);
    if (created) return toInvocation(created);

    // A concurrent insert can win the unique key but be invisible to the INSERT's snapshot.
    // Read in a separate autocommit statement so the winner is visible.
    const [existing] = await this.prisma.$queryRaw<WorkRow[]>(Prisma.sql`
      SELECT "id", "kind", "generation", "deadline" FROM "ScheduledWork"
      WHERE "kind" = ${kind}::"ScheduledWorkKind" AND "subjectKey" = ${request.subjectKey}
        AND "deadline" = ${deadline}::timestamptz AT TIME ZONE 'UTC'
        AND "status" = 'PENDING'::"ScheduledWorkStatus"
    `);
    return existing ? toInvocation(existing) : null;
  }

  /**
   * Creates the row or reschedules it. The same pending deadline is a no-op (same generation, so the publish
   * stays deduplicated); any other deadline, or reviving a terminal row, advances the generation and the fence,
   * which invalidates in-flight holders and older broker messages.
   */
  async schedule(executor: ScheduledWorkExecutor, request: ScheduleRequest): Promise<ScheduledInvocation> {
    const deadline = request.deadline.toISOString();
    const rows = await executor.$queryRaw<WorkRow[]>(Prisma.sql`
      INSERT INTO "ScheduledWork" ("id", "kind", "subjectKey", "deadline", "updatedAt")
      VALUES (${newWorkId()}, ${upper(request.kind)}::"ScheduledWorkKind", ${request.subjectKey},
              ${deadline}::timestamptz AT TIME ZONE 'UTC', ${DB_NOW})
      ON CONFLICT ("kind", "subjectKey") DO UPDATE SET
        "generation" = CASE WHEN "ScheduledWork"."status" IN ('PENDING', 'PROCESSING') AND "ScheduledWork"."deadline" = EXCLUDED."deadline"
          THEN "ScheduledWork"."generation" ELSE "ScheduledWork"."generation" + 1 END,
        "leaseFence" = CASE WHEN "ScheduledWork"."status" IN ('PENDING', 'PROCESSING') AND "ScheduledWork"."deadline" = EXCLUDED."deadline"
          THEN "ScheduledWork"."leaseFence" ELSE "ScheduledWork"."leaseFence" + 1 END,
        "status" = CASE WHEN "ScheduledWork"."status" IN ('PENDING', 'PROCESSING') AND "ScheduledWork"."deadline" = EXCLUDED."deadline"
          THEN "ScheduledWork"."status" ELSE 'PENDING'::"ScheduledWorkStatus" END,
        "leaseUntil" = CASE WHEN "ScheduledWork"."status" IN ('PENDING', 'PROCESSING') AND "ScheduledWork"."deadline" = EXCLUDED."deadline"
          THEN "ScheduledWork"."leaseUntil" ELSE NULL END,
        "attempts" = CASE WHEN "ScheduledWork"."status" IN ('PENDING', 'PROCESSING') AND "ScheduledWork"."deadline" = EXCLUDED."deadline"
          THEN "ScheduledWork"."attempts" ELSE 0 END,
        "lastError" = CASE WHEN "ScheduledWork"."status" IN ('PENDING', 'PROCESSING') AND "ScheduledWork"."deadline" = EXCLUDED."deadline"
          THEN "ScheduledWork"."lastError" ELSE NULL END,
        "completedAt" = CASE WHEN "ScheduledWork"."status" IN ('PENDING', 'PROCESSING') AND "ScheduledWork"."deadline" = EXCLUDED."deadline"
          THEN "ScheduledWork"."completedAt" ELSE NULL END,
        "deadline" = EXCLUDED."deadline",
        "updatedAt" = ${DB_NOW}
      RETURNING "id", "kind", "generation", "deadline"
    `);
    const row = rows[0];
    if (!row) throw new Error("Scheduled work could not be persisted.");
    return toInvocation(row);
  }

  /** Withdraws unresolved work. The generation and fence advance so late messages and holders are rejected. */
  async cancel(executor: ScheduledWorkExecutor, kind: ScheduledInvocationKind, subjectKey: string): Promise<boolean> {
    const rows = await executor.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      UPDATE "ScheduledWork"
      SET "status" = 'CANCELLED'::"ScheduledWorkStatus", "generation" = "generation" + 1,
          "leaseFence" = "leaseFence" + 1, "leaseUntil" = NULL, "updatedAt" = ${DB_NOW}
      WHERE "kind" = ${upper(kind)}::"ScheduledWorkKind" AND "subjectKey" = ${subjectKey}
        AND "status" IN ('PENDING', 'PROCESSING')
      RETURNING "id"
    `);
    return rows.length > 0;
  }

  /** Claims one due row for the exact generation a broker message carries. Null means stale, not due, or leased. */
  async claim(identity: ScheduledInvocationIdentity): Promise<ScheduledWorkClaim | null> {
    const rows = await this.prisma.$queryRaw<ClaimRow[]>(Prisma.sql`
      UPDATE "ScheduledWork"
      SET "status" = 'PROCESSING'::"ScheduledWorkStatus",
          "leaseUntil" = ${DB_NOW} + make_interval(secs => ${SCHEDULED_WORK_LEASE_SECONDS}),
          "leaseFence" = "leaseFence" + 1, "attempts" = "attempts" + 1, "updatedAt" = ${DB_NOW}
      WHERE "id" IN (
        SELECT "id" FROM "ScheduledWork"
        WHERE "id" = ${identity.id} AND "generation" = ${identity.generation}
          AND "kind" = ${upper(identity.kind)}::"ScheduledWorkKind"
          AND ${dueCondition()}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "kind", "subjectKey", "generation", "deadline", "leaseFence", "attempts"
    `);
    return rows[0] ? toClaim(rows[0]) : null;
  }

  /**
   * Read-only classification of a message that could not be claimed, so the consumer can tell a harmless
   * stale/terminal delivery (ack) from an early or leased one (must be retried). Never grants authority.
   */
  async inspect(identity: ScheduledInvocationIdentity): Promise<ScheduledWorkState> {
    const rows = await this.prisma.$queryRaw<Array<WorkRow & { leaseUntil: Date | null; now: Date; publishedGeneration: number; status: string }>>(Prisma.sql`
      SELECT "id", "kind", "status", "generation", "publishedGeneration", "deadline", "leaseUntil", ${DB_NOW} AS "now"
      FROM "ScheduledWork"
      WHERE "id" = ${identity.id} AND "kind" = ${upper(identity.kind)}::"ScheduledWorkKind"
    `);
    const row = rows[0];
    if (!row) return "stale";
    if (row.generation !== identity.generation) {
      if (row.generation > identity.generation && row.publishedGeneration < row.generation
        && (row.status === "PENDING" || row.status === "PROCESSING")) {
        return { unpublished: toInvocation(row) };
      }
      return "stale";
    }
    if (row.status === "PENDING") return row.deadline.getTime() > row.now.getTime() ? "early" : "due";
    if (row.status === "PROCESSING") return row.leaseUntil && row.leaseUntil.getTime() > row.now.getTime() ? "leased" : "due";
    return "stale";
  }

  /** Snapshot of due candidates, not leases: each generation must be claimed just before execution. */
  async dueCandidates(limit: number): Promise<ScheduledInvocationIdentity[]> {
    const bounded = boundBatch(limit, SCHEDULED_WORK_MAX_CLAIM_BATCH);
    const rows = await this.prisma.$queryRaw<Array<Omit<WorkRow, "deadline">>>(Prisma.sql`
      SELECT "id", "kind", "generation" FROM "ScheduledWork"
      WHERE ${dueCondition()}
      ORDER BY "deadline" ASC, "id" ASC
      LIMIT ${bounded}
    `);
    return rows.map(({ id, kind, generation }) => ({ id, kind: lower(kind), generation }));
  }

  /** Extends a live lease. False means the lease expired or the fence was lost. */
  async extendLease(claim: ScheduledWorkClaim): Promise<boolean> {
    return (await this.fenced(claim, Prisma.sql`"leaseUntil" = ${DB_NOW} + make_interval(secs => ${SCHEDULED_WORK_LEASE_SECONDS})`)) > 0;
  }

  async complete(claim: ScheduledWorkClaim): Promise<boolean> {
    return (await this.fenced(claim, Prisma.sql`"status" = 'COMPLETED'::"ScheduledWorkStatus", "leaseUntil" = NULL, "completedAt" = ${DB_NOW}`)) > 0;
  }

  async requeueDelivery(claim: ScheduledWorkClaim): Promise<boolean> {
    return (await this.fenced(claim, Prisma.sql`"status" = 'PENDING'::"ScheduledWorkStatus", "leaseUntil" = NULL`)) > 0;
  }

  /** Terminal failure with a short machine code (never provider payloads). */
  async fail(claim: ScheduledWorkClaim, reason: string): Promise<boolean> {
    return (
      (await this.fenced(
        claim,
        Prisma.sql`"status" = 'FAILED'::"ScheduledWorkStatus", "leaseUntil" = NULL, "lastError" = ${reason.slice(0, 120)}`,
      )) > 0
    );
  }

  /** A legitimate reschedule starts a new generation with a fresh attempt count. */
  async retry(claim: ScheduledWorkClaim, nextDeadline: Date, reason?: string): Promise<boolean> {
    return (
      (await this.fenced(
        claim,
        Prisma.sql`"status" = 'PENDING'::"ScheduledWorkStatus", "leaseUntil" = NULL, "generation" = "generation" + 1,
          "deadline" = ${nextDeadline.toISOString()}::timestamptz AT TIME ZONE 'UTC', "attempts" = 0,
          "lastError" = ${reason?.slice(0, 120) ?? null}`,
      )) > 0
    );
  }

  /** Unresolved rows whose current generation was never accepted by the broker (commit/publish gap). */
  async unpublished(limit: number): Promise<ScheduledInvocation[]> {
    const bounded = boundBatch(limit, 100);
    const rows = await this.prisma.$queryRaw<WorkRow[]>(Prisma.sql`
      SELECT "id", "kind", "generation", "deadline" FROM "ScheduledWork"
      WHERE ${unpublishedCondition()}
      ORDER BY "deadline" ASC, "id" ASC
      LIMIT ${bounded}
    `);
    return rows.map(toInvocation);
  }

  /** Resolve the current expiry obligation of a settled attempt's order in a single snapshot. */
  async expiryToPublishByAttempt(attemptId: string): Promise<ScheduledInvocation | "absent" | null> {
    return this.expiryToPublish(Prisma.sql`attempt."id" = ${attemptId}`);
  }

  /** A crashed reconcile invocation may still have an unexpired lease: only repair publication, never re-run its effect. */
  async expiryToPublishByReconcileWake(identity: ScheduledInvocationIdentity): Promise<ScheduledInvocation | "absent" | null> {
    return this.expiryToPublish(Prisma.sql`
      EXISTS (
        SELECT 1 FROM "ScheduledWork" predecessor
        WHERE predecessor."id" = ${identity.id} AND predecessor."generation" = ${identity.generation}
          AND predecessor."kind" = 'RECONCILE'::"ScheduledWorkKind" AND predecessor."subjectKey" = attempt."id"
      )
    `);
  }

  private async expiryToPublish(matchAttempt: Prisma.Sql): Promise<ScheduledInvocation | "absent" | null> {
    const [row] = await this.prisma.$queryRaw<Array<Omit<WorkRow, "id"> & { id: string | null; publishedGeneration: number }>>(Prisma.sql`
      SELECT work."id", work."kind", work."generation", work."deadline", work."publishedGeneration"
      FROM "PaymentAttempt" attempt
      JOIN "OrderPayment" payment ON payment."id" = attempt."paymentId"
      JOIN "Order" orders ON orders."id" = payment."orderId"
      LEFT JOIN "ScheduledWork" work ON work."subjectKey" = orders."id"
        AND work."kind" = 'EXPIRE'::"ScheduledWorkKind" AND work."status" IN ('PENDING', 'PROCESSING')
      WHERE ${matchAttempt}
        AND orders."status" = 'PENDING' AND payment."provider" = 'MERCADOPAGO'
        AND payment."status" = 'PENDING' AND payment."retryUntil" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM "PaymentAttempt" other
          WHERE other."paymentId" = payment."id" AND other."status" NOT IN ('REJECTED', 'CANCELLED', 'EXPIRED')
        )
    `);
    if (!row) return null;
    if (!row.id) return "absent";
    return row.publishedGeneration < row.generation ? toInvocation({ ...row, id: row.id }) : null;
  }

  /** Point-in-time continuation signal, including rows skipped because another worker held a lock. */
  async recoveryBacklog(): Promise<{ due: boolean; unpublished: boolean }> {
    const [row] = await this.prisma.$queryRaw<Array<{ due: boolean; unpublished: boolean }>>(Prisma.sql`
      SELECT EXISTS (SELECT 1 FROM "ScheduledWork" WHERE ${dueCondition()}) AS "due",
             EXISTS (SELECT 1 FROM "ScheduledWork" WHERE ${unpublishedCondition()}) AS "unpublished"
    `);
    if (!row) throw new Error("Scheduled work backlog could not be read.");
    return row;
  }

  /**
   * Admission cut. Takes the row lock in the caller's transaction and confirms this exact generation is still
   * unclaimed and accepted by the broker. Check the DB clock only after acquiring the lock: time spent
   * blocked must not count toward the lead time covering the business transaction and its commit.
   */
  async lockPublished(executor: ScheduledWorkExecutor, invocation: ScheduledInvocation): Promise<boolean> {
    const rows = await executor.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      WITH locked AS MATERIALIZED (
        SELECT "id", "deadline" FROM "ScheduledWork"
        WHERE "id" = ${invocation.id} AND "kind" = ${upper(invocation.kind)}::"ScheduledWorkKind"
          AND "generation" = ${invocation.generation} AND "publishedGeneration" = "generation"
          AND "status" = 'PENDING'::"ScheduledWorkStatus"
          AND "deadline" = ${invocation.deadline.toISOString()}::timestamptz AT TIME ZONE 'UTC'
        FOR UPDATE
      )
      SELECT "id" FROM locked
      WHERE "deadline" > ${DB_NOW} + (${SCHEDULED_WORK_ADMISSION_MIN_LEAD_MS} * interval '1 millisecond')
    `);
    return rows.length > 0;
  }

  /** Remove a private, unused preadmission when its caller knows it never created the attempt. */
  async discardUnboundAttempt(invocation: ScheduledInvocation): Promise<void> {
    await this.prisma.$queryRaw(Prisma.sql`
      DELETE FROM "ScheduledWork"
      WHERE "id" = ${invocation.id} AND "generation" = ${invocation.generation}
        AND "kind" = 'RECONCILE'::"ScheduledWorkKind" AND "status" = 'PENDING'::"ScheduledWorkStatus"
        AND NOT EXISTS (SELECT 1 FROM "PaymentAttempt" WHERE "PaymentAttempt"."id" = "ScheduledWork"."subjectKey")
      RETURNING "id"
    `);
  }

  /** Records broker acceptance for exactly this generation; a newer generation stays unpublished. */
  async markPublished(identity: ScheduledInvocationIdentity): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      UPDATE "ScheduledWork"
      SET "publishedGeneration" = "generation", "publishedAt" = ${DB_NOW}, "updatedAt" = ${DB_NOW}
      WHERE "id" = ${identity.id} AND "generation" = ${identity.generation}
        AND "kind" = ${upper(identity.kind)}::"ScheduledWorkKind"
        AND "status" IN ('PENDING', 'PROCESSING') AND "publishedGeneration" < "generation"
      RETURNING "id"
    `);
    return rows.length > 0;
  }

  private async fenced(claim: ScheduledWorkClaim, assignments: Prisma.Sql): Promise<number> {
    // Lock before checking the wall clock: even a lock-only blocker can outlast the lease.
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      WITH locked AS MATERIALIZED (
        SELECT "id", "leaseUntil" FROM "ScheduledWork"
        WHERE "id" = ${claim.id} AND "leaseFence" = ${claim.leaseFence}
          AND "status" = 'PROCESSING'::"ScheduledWorkStatus"
        FOR UPDATE
      )
      UPDATE "ScheduledWork"
      SET ${assignments}, "updatedAt" = ${DB_NOW}
      FROM locked
      WHERE "ScheduledWork"."id" = locked."id" AND locked."leaseUntil" > ${DB_NOW}
      RETURNING "ScheduledWork"."id"
    `);
    return rows.length;
  }
}

function boundBatch(limit: number, max: number): number {
  return Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), max) : 1;
}

function unpublishedCondition(): Prisma.Sql {
  // First reconcile admissions publish directly. Recovery must not spend quota retrying unbound reservations.
  return Prisma.sql`"status" = 'PENDING'::"ScheduledWorkStatus" AND "publishedGeneration" < "generation"
    AND ("kind" <> 'RECONCILE'::"ScheduledWorkKind"
      OR EXISTS (SELECT 1 FROM "PaymentAttempt" WHERE "PaymentAttempt"."id" = "ScheduledWork"."subjectKey"))`;
}

function dueCondition(): Prisma.Sql {
  return Prisma.sql`(
    ("status" = 'PENDING'::"ScheduledWorkStatus" AND "deadline" <= ${DB_NOW})
    OR ("status" = 'PROCESSING'::"ScheduledWorkStatus" AND "leaseUntil" <= ${DB_NOW})
  )`;
}

function newWorkId(): string {
  return randomBytes(16).toString("base64url");
}
