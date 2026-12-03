import { InventoryMovementKind, InventoryOperation, InventoryReferenceType, OrderInventoryPolicy, StockMode } from "../../generated/prisma/enums";
import { INVENTORY_ORIGIN } from "../inventory/inventory.constants";
import { INVENTORY_TARGET_KIND, InventoryRepository, type InventoryTarget } from "../inventory/inventory.repository";
import { Prisma } from "../../generated/prisma/client";
import { CATALOG_PRODUCTS } from "./fixtures/catalog-commerce-baseline";
import type { ShowcaseResetReport } from "./showcase-reset.report";
import { SHOWCASE_BASELINE_ERROR, ShowcaseBaselineError, type ShowcaseStockBaselineRow } from "./showcase-stock-baseline";

interface CanonicalInventoryState {
  quantity: number | null;
  stockMode: StockMode;
}

interface CanonicalInventoryTarget extends CanonicalInventoryState {
  productId: string;
  variantId: string;
}

export class ShowcaseInventoryReconciler {
  constructor(private readonly inventoryRepository: InventoryRepository) {}

  async reconcile(
    transaction: Prisma.TransactionClient,
    report: ShowcaseResetReport,
    runId: string,
  ): Promise<void> {
    let deferred = 0;
    let updated = 0;
    const targets = canonicalInventoryTargets();
    const outstanding = await findOutstandingDeductionTargets(transaction, targets);

    for (const baseline of targets) {
      const current = await this.inventoryRepository.findTarget(transaction, baseline.productId, baseline.variantId);
      if (!current) throw new Error(`Showcase inventory target ${baseline.productId}/${baseline.variantId} was not found.`);
      if (sameInventoryState(current, baseline)) continue;
      if (outstanding.has(targetKey(baseline))) {
        deferred++;
        continue;
      }

      await this.inventoryRepository.replaceState(transaction, current, baseline);
      await this.inventoryRepository.createHistory(transaction, {
        delta: stockDelta(current, baseline),
        movementKind: movementKindFor(current, baseline),
        operation: InventoryOperation.REPLACE,
        origin: INVENTORY_ORIGIN.SHOWCASE_RESET,
        productId: baseline.productId,
        quantity: baseline.quantity,
        referenceId: runId,
        referenceType: InventoryReferenceType.RECONCILIATION,
        stockMode: baseline.stockMode,
        variantId: baseline.variantId,
      });
      updated++;
    }

    report.recordFamily("inventory", { created: 0, deferred, preserved: targets.length - updated - deferred, updated });
  }

  /**
   * Hosted reconciliation against a validated sealed baseline. Targets are validated in one batch (missing,
   * reparented or mode-changed captured identities are rejected, never recreated or converted), deferral is
   * looked up in one query for divergent targets only, and no-ops write nothing.
   */
  async reconcileSealed(
    transaction: Prisma.TransactionClient,
    report: ShowcaseResetReport,
    runId: string,
    rows: readonly ShowcaseStockBaselineRow[],
  ): Promise<void> {
    const current = new Map((await transaction.productVariant.findMany({
      select: { id: true, productId: true, quantity: true, stockMode: true },
      where: { id: { in: rows.map(({ variantId }) => variantId) } },
    })).map((variant) => [variant.id, variant]));

    const divergent: { baseline: ShowcaseStockBaselineRow; live: InventoryTarget }[] = [];
    for (const baseline of rows) {
      const live = current.get(baseline.variantId);
      if (!live || live.productId !== baseline.productId) {
        throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.MISMATCH, "a captured target is missing or reparented");
      }
      if (live.stockMode !== baseline.stockMode) {
        throw new ShowcaseBaselineError(SHOWCASE_BASELINE_ERROR.MISMATCH, "a captured target changed stock mode");
      }
      if (live.quantity !== baseline.quantity) {
        divergent.push({
          baseline,
          live: { kind: INVENTORY_TARGET_KIND.VARIANT, productId: live.productId, quantity: live.quantity, stockMode: live.stockMode, variantId: live.id },
        });
      }
    }

    const outstanding = await findOutstandingDeductionTargets(transaction, divergent.map(({ baseline }) => baseline));
    let deferred = 0;
    let updated = 0;
    for (const { baseline, live } of divergent) {
      if (outstanding.has(targetKey(baseline))) {
        deferred++;
        continue;
      }
      await this.inventoryRepository.replaceState(transaction, live, baseline);
      await this.inventoryRepository.createHistory(transaction, {
        delta: stockDelta(live, baseline),
        movementKind: movementKindFor(live, baseline),
        operation: InventoryOperation.REPLACE,
        origin: INVENTORY_ORIGIN.SHOWCASE_RESET,
        productId: baseline.productId,
        quantity: baseline.quantity,
        referenceId: runId,
        referenceType: InventoryReferenceType.RECONCILIATION,
        stockMode: baseline.stockMode,
        variantId: baseline.variantId,
      });
      updated++;
    }

    report.recordFamily("inventory", { created: 0, deferred, preserved: rows.length - updated - deferred, updated });
  }
}

type VariantTarget = Pick<CanonicalInventoryTarget, "productId" | "variantId">;

async function findOutstandingDeductionTargets(
  transaction: Prisma.TransactionClient,
  targets: readonly VariantTarget[],
): Promise<ReadonlySet<string>> {
  if (targets.length === 0) return new Set();

  // Match the ledger restoration predicate, using current effect ownership rather than order items
  // or payment status. Payment approval, cancellation without restoration, and archive are not
  // reliable deadlines for compensation. This query and reset run inside the exclusive mutation gate.
  const deductions = await transaction.$queryRaw<VariantTarget[]>`
    SELECT DISTINCT deduction."productId", deduction."variantId"
    FROM "InventoryHistory" AS deduction
    WHERE deduction."variantId" IN (${Prisma.join(targets.map(({ variantId }) => variantId))})
      AND deduction."operation" = ${InventoryOperation.SUBTRACT}::"InventoryOperation"
      AND deduction."delta" < 0
      AND EXISTS (
        SELECT 1 FROM "Order" AS owner
        WHERE owner."inventoryEffectId" = deduction."inventoryEffectId"
          AND owner."inventoryPolicy" = ${OrderInventoryPolicy.LEDGER_MANAGED}::"OrderInventoryPolicy"
      )
      AND NOT EXISTS (
        SELECT 1 FROM "InventoryHistory" AS restoration
        WHERE restoration."compensatesMovementId" = deduction."id"
      )
  `;
  return new Set(deductions.map(targetKey));
}

function targetKey({ productId, variantId }: VariantTarget): string {
  return `${productId}:${variantId}`;
}

function canonicalInventoryTargets(): readonly CanonicalInventoryTarget[] {
  return CATALOG_PRODUCTS.flatMap((product) => product.variants.map((variant) => toCanonicalTarget(product.id, variant.id, variant.stock)));
}

function toCanonicalTarget(
  productId: string,
  variantId: string,
  stock: { kind: string; quantity?: number },
): CanonicalInventoryTarget {
  return stock.kind === "tracked"
    ? { productId, quantity: stock.quantity ?? 0, stockMode: StockMode.TRACKED, variantId }
    : { productId, quantity: null, stockMode: StockMode.INFINITE, variantId };
}

function sameInventoryState(current: InventoryTarget, baseline: CanonicalInventoryState): boolean {
  return current.quantity === baseline.quantity && current.stockMode === baseline.stockMode;
}

function stockDelta(current: InventoryTarget, baseline: CanonicalInventoryState): number | undefined {
  return current.quantity === null || baseline.quantity === null ? undefined : baseline.quantity - current.quantity;
}

function movementKindFor(current: InventoryTarget, baseline: CanonicalInventoryState): InventoryMovementKind | undefined {
  const delta = stockDelta(current, baseline);
  if (delta === undefined || delta === 0) return undefined;
  return delta > 0
    ? InventoryMovementKind.RECONCILIATION_BASELINE_RESTORATION
    : InventoryMovementKind.RECONCILIATION_BASELINE_DEDUCTION;
}
