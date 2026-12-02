import type { PrismaService } from "../../common/prisma/prisma.service";
import { Prisma } from "../../generated/prisma/client";
import { InventoryMovementKind, InventoryOperation, InventoryReferenceType, OrderInventoryPolicy, StockMode } from "../../generated/prisma/enums";
import { INVENTORY_ORIGIN } from "../inventory/inventory.constants";
import { InventoryRepository } from "../inventory/inventory.repository";
import { CATALOG_PRODUCTS } from "./fixtures/catalog-commerce-baseline";
import { ShowcaseInventoryReconciler } from "./inventory-reconciler";
import { ShowcaseResetReport } from "./showcase-reset.report";

const TARGET = { productId: "p-creatine", variantId: "sin-sabor-300" };
const OTHER = { productId: "p-whey-pro", variantId: "chocolate-900" };
const DECREASED = 21;
const BASELINE = 24;
const DEDUCTION = { ...TARGET, delta: -3, id: "deduction-1" };

describe("ShowcaseInventoryReconciler", () => {
  it("uses negative, uncompensated deductions of current effect owners regardless of order or payment status", async () => {
    const harness = createHarness();
    await harness.reset();

    const [strings, ...values] = harness.queryRaw.mock.calls[0]!;
    const query = Prisma.sql(strings, ...values);
    expect(query.values).toEqual(expect.arrayContaining([TARGET.variantId, InventoryOperation.SUBTRACT, OrderInventoryPolicy.LEDGER_MANAGED]));
    expect(query.sql).toContain('deduction."variantId" IN (');
    expect(query.sql).toContain('deduction."operation" = ?::"InventoryOperation"');
    expect(query.sql).toContain('deduction."delta" < 0');
    expect(query.sql).toContain('owner."inventoryEffectId" = deduction."inventoryEffectId"');
    expect(query.sql).toContain('owner."inventoryPolicy" = ?::"OrderInventoryPolicy"');
    expect(query.sql).toMatch(/NOT EXISTS\s+\(\s+SELECT 1 FROM "InventoryHistory" AS restoration/);
    expect(query.sql).toContain('restoration."compensatesMovementId" = deduction."id"');
    expect(query.sql).not.toMatch(/OrderItem|payment|status|isArchived/i);
  });

  it("defers the paid order's target and later admin compensation restores exactly the baseline", async () => {
    const harness = createHarness();
    harness.queryRaw.mockResolvedValueOnce([TARGET]);
    harness.setTrackedStock(TARGET.variantId, DECREASED);
    harness.setTrackedStock(OTHER.variantId, 10);
    const report = await harness.reset();

    expect(harness.stock.get(TARGET.variantId)?.quantity).toBe(DECREASED);
    expect(harness.stock.get(OTHER.variantId)?.quantity).toBe(18);
    expect(harness.createHistory).toHaveBeenCalledTimes(1);
    expect(harness.createHistory).toHaveBeenCalledWith({ data: expect.objectContaining({
      operation: InventoryOperation.REPLACE, variantId: OTHER.variantId,
    }) });
    expect(report).toEqual([{ created: 0, deferred: 1, name: "inventory", preserved: harness.stock.size - 2, updated: 1 }]);

    harness.findDeductions.mockResolvedValueOnce([DEDUCTION]);
    await harness.inventory.restoreUncompensatedDeductions(harness.transaction, {
      inventoryEffectId: "paid-effect",
      movementKind: InventoryMovementKind.SALE_CANCELLATION_RESTORATION,
      operationId: "cancel",
      origin: INVENTORY_ORIGIN.ADMIN_SALES_CANCELLATION,
      referenceId: "paid-order",
      referenceType: InventoryReferenceType.ORDER,
    });
    expect(harness.stock.get(TARGET.variantId)?.quantity).toBe(BASELINE);
    expect(harness.createHistory).toHaveBeenLastCalledWith({ data: expect.objectContaining({
      compensatesMovementId: DEDUCTION.id, delta: 3, resultingQuantity: BASELINE,
    }) });
    await expect(harness.reset()).resolves.toEqual([{ created: 0, deferred: 0, name: "inventory", preserved: harness.stock.size, updated: 0 }]);
    expect(harness.createHistory).toHaveBeenCalledTimes(2);
  });

  it("retries a deferred target that still differs after its final deduction is compensated", async () => {
    const harness = createHarness();
    harness.setTrackedStock(TARGET.variantId, DECREASED);
    harness.queryRaw.mockResolvedValueOnce([TARGET]).mockResolvedValueOnce([]);

    await harness.reset();
    expect(harness.stock.get(TARGET.variantId)?.quantity).toBe(DECREASED);
    await expect(harness.reset()).resolves.toEqual([{ created: 0, deferred: 0, name: "inventory", preserved: harness.stock.size - 1, updated: 1 }]);
    expect(harness.stock.get(TARGET.variantId)?.quantity).toBe(BASELINE);
    expect(harness.createHistory).toHaveBeenCalledTimes(1);
  });

  it("counts a target already at baseline as preserved even if it has a deduction", async () => {
    const harness = createHarness();
    harness.queryRaw.mockResolvedValueOnce([TARGET]);

    await expect(harness.reset()).resolves.toEqual([{ created: 0, deferred: 0, name: "inventory", preserved: harness.stock.size, updated: 0 }]);
    expect(harness.createHistory).not.toHaveBeenCalled();
  });
});

function createHarness() {
  const stock = new Map<string, { id: string; productId: string; quantity: number | null; stockMode: StockMode }>(
    CATALOG_PRODUCTS.flatMap((product) => product.variants.map((variant) => [variant.id, {
      id: variant.id,
      productId: product.id,
      quantity: variant.stock.kind === "tracked" ? variant.stock.quantity ?? 0 : null,
      stockMode: variant.stock.kind === "tracked" ? StockMode.TRACKED : StockMode.INFINITE,
    }] as const)),
  );
  const queryRaw = jest.fn<Promise<typeof TARGET[]>, Parameters<typeof Prisma.sql>>().mockResolvedValue([]);
  const findDeductions = jest.fn<Promise<typeof DEDUCTION[]>, []>().mockResolvedValue([]);
  const createHistory = jest.fn().mockResolvedValue({ id: "movement" });
  const productVariant = {
    findFirst: async ({ where }: { where: { id: string; productId: string } }) => {
      const variant = stock.get(where.id);
      return variant?.productId === where.productId ? { ...variant } : null;
    },
    update: async ({ where, data }: { where: { id: string }; data: { quantity: number | null; stockMode: StockMode } }) => {
      Object.assign(stock.get(where.id)!, data);
    },
    updateMany: async ({ where, data }: { where: { id: string }; data: { quantity: { increment: number } } }) => {
      const target = stock.get(where.id)!;
      target.quantity = target.quantity! + data.quantity.increment;
      return { count: 1 };
    },
  };
  const transaction = { $queryRaw: queryRaw, inventoryHistory: { create: createHistory, findMany: findDeductions }, productVariant } as unknown as Prisma.TransactionClient;
  const inventory = new InventoryRepository({} as PrismaService);
  const reconciler = new ShowcaseInventoryReconciler(inventory);
  return {
    createHistory, findDeductions, inventory, queryRaw, stock, transaction,
    setTrackedStock(variantId: string, quantity: number) {
      Object.assign(stock.get(variantId)!, { quantity, stockMode: StockMode.TRACKED });
    },
    async reset() {
      const report = new ShowcaseResetReport("run");
      await reconciler.reconcile(transaction, report, "run");
      return report.complete("succeeded").families;
    },
  };
}
