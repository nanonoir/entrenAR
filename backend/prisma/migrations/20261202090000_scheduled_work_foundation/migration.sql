-- CreateEnum
CREATE TYPE "ScheduledWorkKind" AS ENUM ('EXPIRE', 'RECONCILE', 'RESET');

-- CreateEnum
CREATE TYPE "ScheduledWorkStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'CANCELLED', 'FAILED');

-- CreateTable
CREATE TABLE "ScheduledWork" (
    "id" TEXT NOT NULL,
    "kind" "ScheduledWorkKind" NOT NULL,
    "subjectKey" TEXT NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "deadline" TIMESTAMP(3) NOT NULL,
    "status" "ScheduledWorkStatus" NOT NULL DEFAULT 'PENDING',
    "publishedGeneration" INTEGER NOT NULL DEFAULT 0,
    "publishedAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "leaseFence" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScheduledWork_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ScheduledWork_kind_subjectKey_key" ON "ScheduledWork"("kind", "subjectKey");

-- CreateIndex
CREATE INDEX "ScheduledWork_status_deadline_idx" ON "ScheduledWork"("status", "deadline");

-- Bounded recovery scans touch only unresolved rows.
CREATE INDEX "ScheduledWork_unresolved_deadline_idx"
  ON "ScheduledWork"("deadline")
  WHERE "status" IN ('PENDING', 'PROCESSING');

-- Identity, counters and lease coherence.
ALTER TABLE "ScheduledWork"
  ADD CONSTRAINT "ScheduledWork_id_opaque_check"
    CHECK ("id" ~ '^[A-Za-z0-9_-]{16,64}$'),
  ADD CONSTRAINT "ScheduledWork_subject_key_length_check"
    CHECK (char_length("subjectKey") BETWEEN 1 AND 128),
  ADD CONSTRAINT "ScheduledWork_counters_check"
    CHECK ("generation" >= 1 AND "leaseFence" >= 0 AND "attempts" >= 0 AND "publishedGeneration" >= 0
      AND "publishedGeneration" <= "generation"),
  ADD CONSTRAINT "ScheduledWork_lease_status_check"
    CHECK (("status" = 'PROCESSING') = ("leaseUntil" IS NOT NULL));
