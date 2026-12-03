import type { PrismaService } from "../../common/prisma/prisma.service";
import { Prisma } from "../../generated/prisma/client";
import { InventoryOperation, InventoryReferenceType, StockMode } from "../../generated/prisma/enums";
import { InventoryRepository } from "../inventory/inventory.repository";
import type { AuthorizedReleaseTarget } from "../showcase-release/release-target";
import { runCaptureBaselineCommand } from "./capture-baseline.command";
import { ShowcaseBaselineCaptureService } from "./showcase-baseline-capture.service";
import { ShowcaseInventoryReconciler } from "./inventory-reconciler";
import { SHOWCASE_RESET_PROFILE, readHostedBaselineBinding, resolveShowcaseResetProfile } from "./showcase-reset.profile";
import { ShowcaseResetReport } from "./showcase-reset.report";
import {
  SHOWCASE_BASELINE_ERROR,
  ShowcaseBaselineError,
  assertSealIntegrity,
  computeBaselineDigest,
  type ShowcaseStockBaselineIdentity,
  type ShowcaseStockBaselineRow,
  type ShowcaseStockBaselineSeal,
} from "./showcase-stock-baseline";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const IDENTITY: ShowcaseStockBaselineIdentity = { crmEvidenceRef: "crm-1", importEvidenceRef: "import-1", releaseRef: "release-1", targetFingerprint: HASH_A };
const ROWS: ShowcaseStockBaselineRow[] = [
  { productId: "p1", quantity: 5, stockMode: StockMode.TRACKED, variantId: "v1" },
  { productId: "p1", quantity: 0, stockMode: StockMode.TRACKED, variantId: "v2" },
  { productId: "p2", quantity: 9, stockMode: StockMode.TRACKED, variantId: "v3" },
];

describe("resolveShowcaseResetProfile", () => {
  it.each([
    [{}, SHOWCASE_RESET_PROFILE.LEGACY],
    [{ NODE_ENV: "test" }, SHOWCASE_RESET_PROFILE.LEGACY],
    [{ NODE_ENV: "development", SHOWCASE_MODE: "false" }, SHOWCASE_RESET_PROFILE.LEGACY],
    [{ NODE_ENV: "test", SHOWCASE_MODE: "true" }, SHOWCASE_RESET_PROFILE.HOSTED],
    [{ NODE_ENV: "development", SHOWCASE_MODE: "yes" }, SHOWCASE_RESET_PROFILE.HOSTED],
    [{ NODE_ENV: "production" }, SHOWCASE_RESET_PROFILE.HOSTED],
    [{ NODE_ENV: "production", SHOWCASE_MODE: "false" }, SHOWCASE_RESET_PROFILE.HOSTED],
    [{ NODE_ENV: "staging" }, SHOWCASE_RESET_PROFILE.HOSTED],
    [{ NODE_ENV: "test", VERCEL: "1" }, SHOWCASE_RESET_PROFILE.HOSTED],
  ])("selects %j -> %s (fail closed)", (environment, expected) => {
    expect(resolveShowcaseResetProfile(environment)).toBe(expected);
  });

  it("requires well-formed binding variables", () => {
    expect(readHostedBaselineBinding({ SHOWCASE_BASELINE_DB_FINGERPRINT: HASH_A, SHOWCASE_BASELINE_SHA256: HASH_B })).toEqual({ fingerprint: HASH_A, sha256: HASH_B });
    for (const environment of [{}, { SHOWCASE_BASELINE_DB_FINGERPRINT: HASH_A }, { SHOWCASE_BASELINE_DB_FINGERPRINT: "x", SHOWCASE_BASELINE_SHA256: HASH_B }, { SHOWCASE_BASELINE_DB_FINGERPRINT: HASH_A, SHOWCASE_BASELINE_SHA256: "A".repeat(64) }]) {
      expect(() => readHostedBaselineBinding(environment)).toThrow(ShowcaseBaselineError);
    }
  });
});

describe("baseline digest and seal integrity", () => {
  const seal = (overrides: Partial<ShowcaseStockBaselineSeal> = {}): ShowcaseStockBaselineSeal => ({
    ...IDENTITY, capturedAt: new Date(), digest: computeBaselineDigest(1, IDENTITY, ROWS), rows: ROWS, version: 1, ...overrides,
  });

  it("is canonical regardless of row order and binds identity and quantities", () => {
    const digest = computeBaselineDigest(1, IDENTITY, ROWS);
    expect(computeBaselineDigest(1, IDENTITY, [...ROWS].reverse())).toBe(digest);
    expect(computeBaselineDigest(1, { ...IDENTITY, releaseRef: "other" }, ROWS)).not.toBe(digest);
    expect(computeBaselineDigest(1, IDENTITY, [{ ...ROWS[0]!, quantity: 6 }, ...ROWS.slice(1)])).not.toBe(digest);
  });

  it("accepts a consistent seal and rejects tampering, unsupported versions and empty seals", () => {
    expect(() => assertSealIntegrity(seal())).not.toThrow();
    expect(() => assertSealIntegrity(seal({ rows: [{ ...ROWS[0]!, quantity: 6 }, ...ROWS.slice(1)] }))).toThrow(ShowcaseBaselineError);
    expect(() => assertSealIntegrity(seal({ version: 2, digest: computeBaselineDigest(2, IDENTITY, ROWS) }))).toThrow(/unsupported seal version/);
    expect(() => assertSealIntegrity(seal({ rows: [], digest: computeBaselineDigest(1, IDENTITY, []) }))).toThrow(ShowcaseBaselineError);
  });
});

describe("ShowcaseInventoryReconciler.reconcileSealed", () => {
  it("restores divergent targets with one REPLACE each, defers owned deductions and writes nothing for no-ops", async () => {
    const harness = createHarness({ v1: 2, v2: 0, v3: 4 });
    harness.queryRaw.mockResolvedValueOnce([{ productId: "p2", variantId: "v3" }]);

    await harness.run();

    expect(harness.stock.get("v1")?.quantity).toBe(5);
    expect(harness.stock.get("v3")?.quantity).toBe(4);
    expect(harness.createHistory).toHaveBeenCalledTimes(1);
    expect(harness.createHistory).toHaveBeenCalledWith({ data: expect.objectContaining({
      delta: 3, operation: InventoryOperation.REPLACE, origin: "showcase-reset", referenceId: "run", referenceType: InventoryReferenceType.RECONCILIATION, resultingQuantity: 5, variantId: "v1",
    }) });
    expect(harness.counts()).toEqual({ created: 0, deferred: 1, name: "inventory", preserved: 1, updated: 1 });
    // Deferral lookup is one batched query limited to divergent targets.
    expect(harness.queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = harness.queryRaw.mock.calls[0]!;
    expect(Prisma.sql(strings, ...values).values).toEqual(expect.arrayContaining(["v1", "v3"]));
    expect(Prisma.sql(strings, ...values).values).not.toContain("v2");
  });

  it("makes a converged run a no-op with zero history and no deferral query", async () => {
    const harness = createHarness({ v1: 5, v2: 0, v3: 9 });
    await harness.run();
    expect(harness.createHistory).not.toHaveBeenCalled();
    expect(harness.queryRaw).not.toHaveBeenCalled();
    expect(harness.counts()).toEqual({ created: 0, deferred: 0, name: "inventory", preserved: 3, updated: 0 });
  });

  it.each([
    ["missing target", (h: Harness) => h.stock.delete("v1")],
    ["reparented target", (h: Harness) => { h.stock.get("v1")!.productId = "other"; }],
    ["mode change", (h: Harness) => { h.stock.get("v1")!.stockMode = StockMode.INFINITE; }],
  ])("rejects a %s without writing", async (_name, mutate) => {
    const harness = createHarness({ v1: 2, v2: 0, v3: 9 });
    mutate(harness);
    await expect(harness.run()).rejects.toMatchObject({ category: SHOWCASE_BASELINE_ERROR.MISMATCH });
    expect(harness.createHistory).not.toHaveBeenCalled();
    expect(harness.update).not.toHaveBeenCalled();
  });
});

describe("ShowcaseBaselineCaptureService", () => {
  const imported = [{ productPublicSlug: "slug-1", sku: "sku-1" }, { productPublicSlug: "slug-2", sku: "sku-2" }];
  const variants = [
    { id: "v1", product: { id: "p1", publicSlug: "slug-1" }, quantity: 5, sku: "sku-1", stockMode: StockMode.TRACKED },
    { id: "v2", product: { id: "p2", publicSlug: "slug-2" }, quantity: 0, sku: "sku-2", stockMode: StockMode.TRACKED },
  ];

  it("creates the sealed rows sorted, including zero quantities", async () => {
    const tx = captureTransaction(variants);
    const result = await service().captureInTransaction(tx.client, { ...IDENTITY, importedVariants: imported });
    expect(result).toMatchObject({ rowCount: 2, status: "created", version: 1 });
    expect(result.digest).toBe(computeBaselineDigest(1, IDENTITY, tx.created.rows));
    expect(tx.created.rows).toEqual([
      { baselineId: "singleton", productId: "p1", quantity: 5, stockMode: "TRACKED", variantId: "v1" },
      { baselineId: "singleton", productId: "p2", quantity: 0, stockMode: "TRACKED", variantId: "v2" },
    ]);
  });

  it("returns the existing seal on exact rerun without reading live quantities", async () => {
    const created = captureTransaction(variants);
    await service().captureInTransaction(created.client, { ...IDENTITY, importedVariants: imported });
    const rerun = captureTransaction(variants, created.header, created.created.rows);
    await expect(service().captureInTransaction(rerun.client, { ...IDENTITY, importedVariants: imported })).resolves.toMatchObject({ status: "existing", rowCount: 2 });
    expect(rerun.findVariants).not.toHaveBeenCalled();
    expect(rerun.insertHeader).not.toHaveBeenCalled();
  });

  it("rejects identity conflict, tampered seals, and reparented or untracked imports", async () => {
    const created = captureTransaction(variants);
    await service().captureInTransaction(created.client, { ...IDENTITY, importedVariants: imported });
    const conflict = captureTransaction(variants, created.header, created.created.rows);
    await expect(service().captureInTransaction(conflict.client, { ...IDENTITY, releaseRef: "other", importedVariants: imported })).rejects.toMatchObject({ category: "baseline_mismatch" });
    expect(conflict.findVariants).not.toHaveBeenCalled();
    const tampered = captureTransaction(variants, created.header, created.created.rows.map((row) => ({ ...row, quantity: row.quantity + 1 })));
    await expect(service().captureInTransaction(tampered.client, { ...IDENTITY, importedVariants: imported })).rejects.toMatchObject({ category: "baseline_mismatch" });

    await expect(service().captureInTransaction(captureTransaction([{ ...variants[0]!, product: { id: "p1", publicSlug: "moved" } }, variants[1]!]).client, { ...IDENTITY, importedVariants: imported })).rejects.toMatchObject({ category: "baseline_mismatch" });
    await expect(service().captureInTransaction(captureTransaction([{ ...variants[0]!, stockMode: StockMode.INFINITE, quantity: null } as never, variants[1]!]).client, { ...IDENTITY, importedVariants: imported })).rejects.toMatchObject({ category: "baseline_mismatch" });
    await expect(service().captureInTransaction(captureTransaction(variants).client, { ...IDENTITY, importedVariants: [] })).rejects.toMatchObject({ category: "baseline_unavailable" });
  });

  it("reports only status and digest from the command, with static failure categories", async () => {
    const tx = captureTransaction(variants);
    const target = { fingerprint: HASH_A } as AuthorizedReleaseTarget;
    const evidence = { crmEvidenceRef: "crm-1", importEvidenceRef: "import-1", importedVariants: imported, releaseRef: "release-1" };
    const ok = await runCaptureBaselineCommand(target, evidence, { runGuarded: (_target, callback) => callback(tx.client) as never, service: service() });
    expect(ok).toMatchObject({ exitCode: 0, report: { rowCount: 2, status: "created", version: 1 } });
    const failed = await runCaptureBaselineCommand(target, evidence, { runGuarded: () => Promise.reject(new Error("postgres://user:secret@host")) });
    expect(failed).toEqual({ exitCode: 1, report: { failureCategory: "unexpected", status: "failed" } });
    expect(JSON.stringify(failed)).not.toContain("secret");
  });

  function service(): ShowcaseBaselineCaptureService {
    return new ShowcaseBaselineCaptureService({ acquireExclusive: async () => undefined } as never);
  }
});

type Harness = ReturnType<typeof createHarness>;

function createHarness(quantities: Record<string, number>) {
  const stock = new Map(ROWS.map((row) => [row.variantId, { id: row.variantId, productId: row.productId, quantity: quantities[row.variantId] as number | null, stockMode: StockMode.TRACKED as StockMode }]));
  const queryRaw = jest.fn<Promise<{ productId: string; variantId: string }[]>, Parameters<typeof Prisma.sql>>().mockResolvedValue([]);
  const createHistory = jest.fn().mockResolvedValue({ id: "movement" });
  const update = jest.fn(async ({ where, data }: { where: { id: string }; data: { quantity: number; stockMode: StockMode } }) => {
    Object.assign(stock.get(where.id)!, data);
  });
  const transaction = {
    $queryRaw: queryRaw,
    inventoryHistory: { create: createHistory },
    productVariant: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.flatMap((id) => stock.has(id) ? [{ ...stock.get(id)! }] : []),
      update,
    },
  } as unknown as Prisma.TransactionClient;
  const reconciler = new ShowcaseInventoryReconciler(new InventoryRepository({} as PrismaService));
  const report = new ShowcaseResetReport("run");
  return {
    counts: () => report.complete("succeeded").families[0],
    createHistory, queryRaw, stock, update,
    run: () => reconciler.reconcileSealed(transaction, report, "run", ROWS),
  };
}

function captureTransaction(
  variants: readonly unknown[],
  header?: { digest: string } & ShowcaseStockBaselineIdentity & { id: string; version: number; capturedAt: Date },
  rows: readonly (ShowcaseStockBaselineRow & { baselineId?: string })[] = [],
) {
  const state = { header, rows: [...rows] };
  const created: { rows: (ShowcaseStockBaselineRow & { baselineId: string })[] } = { rows: [] };
  const insertHeader = jest.fn(async ({ data }: { data: NonNullable<typeof header> }) => { state.header = data; });
  const findVariants = jest.fn(async ({ where }: { where: { sku: { in: string[] } } }) => (variants as { sku: string }[]).filter((variant) => where.sku.in.includes(variant.sku)));
  const client = {
    productVariant: { findMany: findVariants },
    showcaseStockBaseline: { create: insertHeader, findUnique: async () => state.header ?? null },
    showcaseStockBaselineRow: {
      createMany: async ({ data }: { data: (ShowcaseStockBaselineRow & { baselineId: string })[] }) => { created.rows = data; state.rows = data; },
      findMany: async () => state.rows,
    },
  } as unknown as Prisma.TransactionClient;
  return { client, created, findVariants, get header() { return state.header!; }, insertHeader };
}
