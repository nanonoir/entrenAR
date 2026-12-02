import { createHash } from "node:crypto";

import type { Prisma } from "../../generated/prisma/client";
import { StockMode } from "../../generated/prisma/enums";

export const SHOWCASE_STOCK_BASELINE_ID = "singleton";
export const SHOWCASE_STOCK_BASELINE_VERSION = 1;
export const SHOWCASE_BASELINE_FINGERPRINT_ENV = "SHOWCASE_BASELINE_DB_FINGERPRINT";
export const SHOWCASE_BASELINE_SHA256_ENV = "SHOWCASE_BASELINE_SHA256";

export interface ShowcaseStockBaselineRow {
  productId: string;
  quantity: number;
  stockMode: typeof StockMode.TRACKED;
  variantId: string;
}

export interface ShowcaseStockBaselineIdentity {
  crmEvidenceRef: string;
  importEvidenceRef: string;
  releaseRef: string;
  targetFingerprint: string;
}

export interface ShowcaseStockBaselineSeal extends ShowcaseStockBaselineIdentity {
  capturedAt: Date;
  digest: string;
  rows: readonly ShowcaseStockBaselineRow[];
  version: number;
}

/** Safe to report: no rows, only the seal identity. */
export interface ShowcaseStockBaselineSealSummary {
  digest: string;
  rowCount: number;
  version: number;
}

export const SHOWCASE_BASELINE_ERROR = {
  /** Missing/invalid configuration or no seal: fail closed, nothing was compared. */
  UNAVAILABLE: "baseline_unavailable",
  /** A seal exists but does not match the configuration, its digest, or the live catalog. */
  MISMATCH: "baseline_mismatch",
} as const;

export type ShowcaseBaselineErrorCategory = (typeof SHOWCASE_BASELINE_ERROR)[keyof typeof SHOWCASE_BASELINE_ERROR];

/** Carries a static category only; never echoes values. */
export class ShowcaseBaselineError extends Error {
  constructor(readonly category: ShowcaseBaselineErrorCategory, reason: string) {
    super(`Showcase stock baseline ${category}: ${reason}.`);
    this.name = "ShowcaseBaselineError";
  }
}

export function sortBaselineRows(rows: readonly ShowcaseStockBaselineRow[]): ShowcaseStockBaselineRow[] {
  return [...rows].sort((left, right) =>
    compareText(left.productId, right.productId) || compareText(left.variantId, right.variantId));
}

/** Canonical digest over version, identity references and sorted rows. The timestamp is deliberately excluded. */
export function computeBaselineDigest(
  version: number,
  identity: ShowcaseStockBaselineIdentity,
  rows: readonly ShowcaseStockBaselineRow[],
): string {
  const canonical = JSON.stringify({
    crmEvidenceRef: identity.crmEvidenceRef,
    importEvidenceRef: identity.importEvidenceRef,
    releaseRef: identity.releaseRef,
    rows: sortBaselineRows(rows).map((row) => [row.productId, row.variantId, row.stockMode, row.quantity]),
    targetFingerprint: identity.targetFingerprint,
    version,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export async function readShowcaseStockBaseline(
  transaction: Prisma.TransactionClient,
): Promise<ShowcaseStockBaselineSeal | undefined> {
  const header = await transaction.showcaseStockBaseline.findUnique({ where: { id: SHOWCASE_STOCK_BASELINE_ID } });
  if (!header) return undefined;
  const rows = await transaction.showcaseStockBaselineRow.findMany({
    orderBy: [{ productId: "asc" }, { variantId: "asc" }],
    where: { baselineId: SHOWCASE_STOCK_BASELINE_ID },
  });
  return {
    capturedAt: header.capturedAt,
    crmEvidenceRef: header.crmEvidenceRef,
    digest: header.digest,
    importEvidenceRef: header.importEvidenceRef,
    releaseRef: header.releaseRef,
    rows: sortBaselineRows(rows.map((row) => ({
      productId: row.productId,
      quantity: row.quantity,
      stockMode: row.stockMode as typeof StockMode.TRACKED,
      variantId: row.variantId,
    }))),
    targetFingerprint: header.targetFingerprint,
    version: header.version,
  };
}

/** Self-consistency of a stored seal: supported version, tracked rows only, digest recomputes. */
export function assertSealIntegrity(seal: ShowcaseStockBaselineSeal): void {
  if (seal.version !== SHOWCASE_STOCK_BASELINE_VERSION) {
    throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.MISMATCH, "unsupported seal version");
  }
  if (seal.rows.length === 0 || seal.rows.some((row) => row.stockMode !== StockMode.TRACKED || !Number.isInteger(row.quantity) || row.quantity < 0)) {
    throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.MISMATCH, "seal rows are invalid");
  }
  if (computeBaselineDigest(seal.version, seal, seal.rows) !== seal.digest) {
    throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.MISMATCH, "seal digest does not match its rows");
  }
}

export function summarizeSeal(seal: ShowcaseStockBaselineSeal): ShowcaseStockBaselineSealSummary {
  return { digest: seal.digest, rowCount: seal.rows.length, version: seal.version };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
