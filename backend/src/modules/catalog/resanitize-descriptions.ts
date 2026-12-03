import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { sanitizeDescription } from "./description-sanitizer";

/** Minimal surface of a `pg` client. */
export interface ResanitizeClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
}

export interface ResanitizeReport {
  mode: "dry-run" | "apply";
  scanned: number;
  changed: number;
  /** Changed rows that held each kind of residue before the change. */
  residue: { comments: number; cssOrScript: number; nbsp: number; attributes: number };
  charsBefore: number;
  charsAfter: number;
  largest: { id: string; slug: string; before: number; after: number }[];
  /** Rows whose sanitized value would be empty are never written. */
  skippedEmpty: string[];
  backupFile?: string;
}

interface Change { id: string; slug: string; before: string; after: string }

// Layout-only differences are not worth a write.
const comparable = (value: string): string => value.replace(/\s+/g, " ").replace(/> </g, "><").trim();

/**
 * Rewrites only `Product.description`, in one transaction and one UPDATE. IDs, variants, stock and every
 * other column (including `updatedAt`) stay untouched. A second run finds nothing to change.
 */
export async function resanitizeDescriptions(
  client: ResanitizeClient,
  options: { apply: boolean; backupDir?: string; now?: Date },
): Promise<ResanitizeReport> {
  const { apply, backupDir, now = new Date() } = options;
  if (apply && !backupDir) throw new Error("Resanitize rejected: --backup-dir is required with --apply.");
  await client.query(apply ? "BEGIN" : "BEGIN READ ONLY");
  try {
    const { rows } = await client.query(
      `SELECT "id", "slug", "description" FROM "Product" WHERE "description" IS NOT NULL ORDER BY "id"${apply ? " FOR UPDATE" : ""}`,
    );
    const changes: Change[] = [];
    const skippedEmpty: string[] = [];
    for (const row of rows) {
      const before = String(row["description"]);
      const after = sanitizeDescription(before);
      if (comparable(before) === comparable(after)) continue;
      if (!after) skippedEmpty.push(String(row["slug"]));
      else changes.push({ id: String(row["id"]), slug: String(row["slug"]), before, after });
    }
    const matching = (pattern: RegExp): number => changes.filter((change) => pattern.test(change.before)).length;
    const report: ResanitizeReport = {
      mode: apply ? "apply" : "dry-run",
      scanned: rows.length,
      changed: changes.length,
      residue: {
        comments: matching(/<!--/),
        cssOrScript: matching(/@import|<style|<script|:start\b/i),
        nbsp: matching(/&nbsp;/i),
        attributes: matching(/<[a-z0-9]+\s+[a-z-]+=/i),
      },
      charsBefore: changes.reduce((total, change) => total + change.before.length, 0),
      charsAfter: changes.reduce((total, change) => total + change.after.length, 0),
      largest: [...changes]
        .sort((left, right) => (right.before.length - right.after.length) - (left.before.length - left.after.length))
        .slice(0, 20)
        .map(({ id, slug, before, after }) => ({ id, slug, before: before.length, after: after.length })),
      skippedEmpty,
    };
    if (apply && changes.length > 0) {
      // Written (never overwritten) before the UPDATE; a failed write aborts the transaction.
      report.backupFile = join(backupDir!, `product-descriptions-${now.toISOString().replace(/[:.]/g, "-")}.json`);
      writeFileSync(report.backupFile, JSON.stringify(changes.map(({ id, before }) => ({ id, description: before }))), { flag: "wx" });
      const updated = await client.query(
        `UPDATE "Product" AS p SET "description" = v."description"
         FROM unnest($1::text[], $2::text[]) AS v("id", "description") WHERE p."id" = v."id"`,
        [changes.map((change) => change.id), changes.map((change) => change.after)],
      );
      if (updated.rowCount !== changes.length) throw new Error("Resanitize rejected: updated row count does not match the plan.");
    }
    await client.query("COMMIT");
    return report;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
