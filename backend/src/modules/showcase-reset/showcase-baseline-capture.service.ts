import { MutationGate } from "../../common/prisma/mutation-gate";
import type { Prisma, PrismaClient } from "../../generated/prisma/client";
import { StockMode } from "../../generated/prisma/enums";
import {
  SHOWCASE_BASELINE_ERROR,
  SHOWCASE_STOCK_BASELINE_ID,
  SHOWCASE_STOCK_BASELINE_VERSION,
  ShowcaseBaselineError,
  assertSealIntegrity,
  computeBaselineDigest,
  readShowcaseStockBaseline,
  sortBaselineRows,
  summarizeSeal,
  type ShowcaseStockBaselineIdentity,
  type ShowcaseStockBaselineRow,
  type ShowcaseStockBaselineSealSummary,
} from "./showcase-stock-baseline";

/** An explicitly imported tracked variant, matched to the reconciled catalog by SKU and parent identity. */
export interface ImportedTrackedVariant {
  /** `Product.publicSlug` of the imported parent. */
  productPublicSlug: string;
  sku: string;
}

export interface CaptureShowcaseBaselineInput extends ShowcaseStockBaselineIdentity {
  /** Unique, non-empty. Evidence for these entries comes from the verified import receipt. */
  importedVariants: readonly ImportedTrackedVariant[];
  /** Defaults to the current time. */
  now?: Date;
}

export interface CaptureShowcaseBaselineResult extends ShowcaseStockBaselineSealSummary {
  /** `created` on first capture, `existing` on an exact rerun. */
  status: "created" | "existing";
}

/**
 * Captures the sealed stock baseline. The caller owns target verification (release guard); this service only
 * runs against an already verified client or transaction. It never opens a connection by itself.
 */
export class ShowcaseBaselineCaptureService {
  constructor(private readonly gate: MutationGate = new MutationGate()) {}

  /** For callers that hold only a verified client: runs one transaction under the exclusive mutation gate. */
  capture(client: PrismaClient, input: CaptureShowcaseBaselineInput): Promise<CaptureShowcaseBaselineResult> {
    return this.gate.runExclusive(client, (transaction) => this.captureInTransaction(transaction, input));
  }

  /** For `runGuardedRelease`: the transaction already holds the gate (re-acquiring in the same session is a no-op). */
  async captureInTransaction(
    transaction: Prisma.TransactionClient,
    input: CaptureShowcaseBaselineInput,
  ): Promise<CaptureShowcaseBaselineResult> {
    assertCaptureInput(input);
    await this.gate.acquireExclusive(transaction);

    // Validate any existing seal and release identity BEFORE reading live quantities.
    const existing = await readShowcaseStockBaseline(transaction);
    if (existing) {
      assertSealIntegrity(existing);
      if (!sameIdentity(existing, input)) {
        throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.MISMATCH, "existing seal belongs to a different release identity");
      }
      return { ...summarizeSeal(existing), status: "existing" };
    }

    const rows = await readLiveRows(transaction, input.importedVariants);
    const digest = computeBaselineDigest(SHOWCASE_STOCK_BASELINE_VERSION, input, rows);
    await transaction.showcaseStockBaseline.create({
      data: {
        capturedAt: input.now ?? new Date(),
        crmEvidenceRef: input.crmEvidenceRef,
        digest,
        id: SHOWCASE_STOCK_BASELINE_ID,
        importEvidenceRef: input.importEvidenceRef,
        releaseRef: input.releaseRef,
        targetFingerprint: input.targetFingerprint,
        version: SHOWCASE_STOCK_BASELINE_VERSION,
      },
    });
    await transaction.showcaseStockBaselineRow.createMany({
      data: rows.map((row) => ({ ...row, baselineId: SHOWCASE_STOCK_BASELINE_ID })),
    });
    return { digest, rowCount: rows.length, status: "created", version: SHOWCASE_STOCK_BASELINE_VERSION };
  }
}

async function readLiveRows(
  transaction: Prisma.TransactionClient,
  imported: readonly ImportedTrackedVariant[],
): Promise<ShowcaseStockBaselineRow[]> {
  const live = await transaction.productVariant.findMany({
    select: { id: true, product: { select: { id: true, publicSlug: true } }, quantity: true, sku: true, stockMode: true },
    where: { sku: { in: imported.map(({ sku }) => sku) } },
  });
  const bySku = new Map(live.map((variant) => [variant.sku, variant]));
  const rows = imported.map(({ productPublicSlug, sku }): ShowcaseStockBaselineRow => {
    const variant = bySku.get(sku);
    if (!variant || variant.product.publicSlug !== productPublicSlug) {
      throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.MISMATCH, "an imported variant is missing or reparented");
    }
    if (variant.stockMode !== StockMode.TRACKED || variant.quantity === null || variant.quantity < 0) {
      throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.MISMATCH, "an imported variant is not tracked with a valid quantity");
    }
    return { productId: variant.product.id, quantity: variant.quantity, stockMode: StockMode.TRACKED, variantId: variant.id };
  });
  return sortBaselineRows(rows);
}

function assertCaptureInput(input: CaptureShowcaseBaselineInput): void {
  const references = [input.targetFingerprint, input.releaseRef, input.importEvidenceRef, input.crmEvidenceRef];
  if (references.some((value) => typeof value !== "string" || value.length === 0 || value !== value.trim())) {
    throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.UNAVAILABLE, "release identity references are required");
  }
  if (input.importedVariants.length === 0) {
    throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.UNAVAILABLE, "no imported tracked variants were supplied");
  }
  const skus = new Set(input.importedVariants.map(({ sku }) => sku));
  if (skus.size !== input.importedVariants.length) {
    throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.UNAVAILABLE, "imported variants contain duplicate SKUs");
  }
}

function sameIdentity(left: ShowcaseStockBaselineIdentity, right: ShowcaseStockBaselineIdentity): boolean {
  return left.targetFingerprint === right.targetFingerprint
    && left.releaseRef === right.releaseRef
    && left.importEvidenceRef === right.importEvidenceRef
    && left.crmEvidenceRef === right.crmEvidenceRef;
}
