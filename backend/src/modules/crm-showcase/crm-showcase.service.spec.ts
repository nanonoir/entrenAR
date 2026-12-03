import type { PrismaService } from "../../common/prisma/prisma.service";
import { Prisma } from "../../generated/prisma/client";
import { MUTATION_GATE_LOCK_KEY } from "../../common/prisma/mutation-gate";
import { CrmShowcaseService, NeonShowcaseRelease, readBaseline } from "./crm-showcase.service";
import { digestGeneratedGraph, generatedGraph, HistoricalWriter } from "./historical-writer";
import { assembleScenario, COMPLETION_ID, digest, SHOWCASE_COUNTS, SHOWCASE_NAMESPACE } from "./scenario";
import { neonProvenance, type AuthorizedTarget, type NeonReleaseEvidence } from "./target-policy";
import type { AuthorizedReleaseTarget } from "../showcase-release/release-target";

describe("Neon release purpose", () => {
  const input = { seed: "release-seed", referenceDate: new Date("2026-12-03T12:00:00Z") };
  const fingerprint = "f".repeat(64);
  const target = { purpose: "crm-showcase-neon-release", fingerprint, inventory: { id: "staging", project: "p", branchId: "b", endpointId: "ep-x-1", database: "showcase", role: "owner_role" }, manifest: {}, importEvidence: { runId: "run-1", targetFingerprint: fingerprint, manifestSha256: "a".repeat(64), counts: { products: 1, variants: 1 } }, connection: {} } as unknown as AuthorizedReleaseTarget;
  const catalog = { Product: [{ id: "p1" }], ProductVariant: [{ id: "v1" }], ProductImage: [{ id: "i1" }], ProductCategory: [{ id: "c1" }], PaymentMethodConfig: [{ id: "mercado-pago", status: "ACTIVE", selectedOptionId: "mp-instant", bankConfig: null, options: [{ id: "mp-instant" }] }], ShippingProvider: [{ id: "andreani", status: "ACTIVE" }], PickupPoint: [{ id: "retiro-principal", status: "ACTIVE" }] };
  const counts = { products: 1, variants: 1, images: 1, categoryLinks: 1 };
  function evidenceFor(baselineDigest: string): NeonReleaseEvidence {
    return { releaseRef: "release-1", baselineDigest, backupSha256: "d".repeat(64), restoreEvidence: { verified: true, dumpSha256: "d".repeat(64), sourceBaselineDigest: baselineDigest, restoredBaselineDigest: baselineDigest, restoreFingerprint: "e".repeat(64), description: "restore" }, importEvidence: { runId: "run-1", targetFingerprint: fingerprint, manifestSha256: "a".repeat(64), counts } };
  }
  function harness(options: { rows?: Record<string, object[]>; marker?: object | null; extra?: number } = {}) {
    const rows: Record<string, object[]> = { ...catalog, ...options.rows };
    const sqlText = (strings: unknown) => (Array.isArray(strings) ? strings.join("") : String(strings));
    const writes: string[] = [];
    const tx = {
      $executeRawUnsafe: jest.fn(async (sql: string) => { if (/^SET TRANSACTION READ ONLY/.test(sql)) writes.push("read-only"); }),
      $executeRaw: jest.fn(),
      $queryRaw: jest.fn(async (strings: unknown, tableIdentifier?: Prisma.Sql) => {
        const sql = sqlText(strings);
        if (sql.includes("row_to_json")) {
          const table = /public\."(\w+)"/.exec(tableIdentifier!.text)![1]!;
          return ((rows[table] ?? []) as { id: string }[])
            .filter(({ id }) => id.startsWith(SHOWCASE_NAMESPACE) && id !== COMPLETION_ID).map((row) => ({ row }));
        }
        if (sql.includes("current_database")) return [{ database: "showcase", role: "owner_role", schema: "public", ssl: true }];
        if (sql.includes("pg_trigger")) return ["InventoryHistory_append_only", "Order_snapshot_immutable", "OrderItem_snapshot_immutable", "OrderPayment_snapshot_immutable"].map((name) => ({ name }));
        return ["Order_inventoryPolicy_inventoryEffectId_check", "OrderItem_line_subtotal_check", "ProductVariant_stockState_check", "InventoryHistory_compensatesMovementId_fkey"].map((name) => ({ name }));
      }),
      $queryRawUnsafe: jest.fn(async (sql: string) => {
        if (/count\(\*\)/.test(sql)) return [{ n: options.extra ?? 0 }];
        const table = /public\."(\w+)"/.exec(sql)![1]!;
        return (rows[table] ?? []).map((row) => ({ row }));
      }),
      orderHistory: { findUnique: jest.fn().mockResolvedValue(options.marker ?? null), create: jest.fn() },
      product: { count: jest.fn().mockResolvedValue((rows["Product"] ?? []).length) }, productVariant: { count: jest.fn().mockResolvedValue((rows["ProductVariant"] ?? []).length) },
    };
    const client = { $transaction: jest.fn(async (callback: (value: unknown) => unknown) => callback(tx)), $disconnect: jest.fn() };
    const release = new NeonShowcaseRelease(target, { createClient: () => client as never });
    return { tx, client, release, writes };
  }
  async function digestOf(rows?: Record<string, object[]>): Promise<string> {
    const { tx } = harness(rows ? { rows } : {});
    return digest(await readBaseline(tx as never));
  }
  const generated = { initialBalances: { v1: 3 }, manifestDigest: "c".repeat(64), graphDigest: "e".repeat(64) };

  afterEach(() => jest.restoreAllMocks());

  it("inspects read-only and emits only the digest and safe counts", async () => {
    const fixture = harness({ rows: { Order: [{ id: "visitor-order", customerEmail: "visitor@example.com" }] } });
    const result = await fixture.release.inspect();
    expect(fixture.writes).toContain("read-only");
    expect(result).toMatchObject({ status: "inspected", destinationFingerprint: fingerprint, completionMarker: "absent", prerequisites: ["sessions-or-commercial-data-present"], persistence: "satisfied" });
    expect(result.counts).toMatchObject({ Product: 1, Order: 1, ScheduledWork: 0 });
    expect(JSON.stringify(result)).not.toMatch(/visitor/);
    expect(fixture.tx.orderHistory.create).not.toHaveBeenCalled();
    expect(fixture.client.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ timeout: 900_000 }));
    expect(fixture.tx.$executeRawUnsafe).toHaveBeenCalledWith("SET LOCAL statement_timeout = '900s'");
  });

  it("binds generation to the post-import digest, then writes once with release provenance in the marker", async () => {
    const digestValue = await digestOf();
    const write = jest.spyOn(HistoricalWriter.prototype, "write").mockResolvedValue(generated);
    const fixture = harness();
    await expect(fixture.release.run(input, evidenceFor(digestValue))).resolves.toMatchObject({ status: "generated", destinationFingerprint: fingerprint });
    expect(write).toHaveBeenCalledTimes(1);
    const metadata = fixture.tx.orderHistory.create.mock.calls[0][0].data.metadata;
    expect(metadata.release).toMatchObject({ targetFingerprint: fingerprint, releaseRef: "release-1", backupSha256: "d".repeat(64), importEvidence: { runId: "run-1", manifestSha256: "a".repeat(64), counts } });
    expect(metadata.baselineDigest).toBe(digestValue);
    expect(metadata.graphDigest).toBe(generated.graphDigest);
    expect(JSON.stringify(metadata)).not.toMatch(/postgres(ql)?:\/\//);
  });

  it("rejects a wrong digest before any write", async () => {
    const write = jest.spyOn(HistoricalWriter.prototype, "write").mockResolvedValue(generated);
    const fixture = harness();
    await expect(fixture.release.run(input, evidenceFor("0".repeat(64)))).rejects.toThrow("digest");
    expect(write).not.toHaveBeenCalled();
    expect(fixture.tx.orderHistory.create).not.toHaveBeenCalled();
  });

  it.each([
    ["an existing user", { User: [{ id: "u", role: "ADMIN" }] }, "users-present"],
    ["a refresh token", { RefreshToken: [{ id: "t" }] }, "sessions-or-commercial-data-present"],
    ["a visitor cart", { Cart: [{ id: "cart" }] }, "sessions-or-commercial-data-present"],
    ["namespace residue", { Customer: [{ id: "crm-showcase:abc" }] }, "namespace-residue"],
    ["a bank transfer profile", { PaymentMethodConfig: [{ id: "bank-transfer", status: "ACTIVE" }] }, "payment-profile-mismatch"],
    ["a missing catalog", { ProductImage: [] }, "catalog-missing"],
  ])("rejects %s without writing", async (_name, rows, code) => {
    const write = jest.spyOn(HistoricalWriter.prototype, "write").mockResolvedValue(generated);
    const fixture = harness({ rows });
    await expect(fixture.release.run(input, evidenceFor(await digestOf(rows)))).rejects.toThrow(code);
    expect(write).not.toHaveBeenCalled();
  });

  it.each<[string, { rows?: Record<string, object[]>; extra?: number }]>([["provider state", { extra: 1 }], ["a mismatched import receipt", { rows: { Product: [{ id: "p1" }, { id: "p2" }] } }]])("rejects %s without writing", async (_name, options) => {
    const write = jest.spyOn(HistoricalWriter.prototype, "write").mockResolvedValue(generated);
    const fixture = harness(options);
    await expect(fixture.release.run(input, evidenceFor(await digestOf(options.rows)))).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
  });

  it("does not write the marker when graph generation fails after the ledger", async () => {
    jest.spyOn(HistoricalWriter.prototype, "write").mockRejectedValue(new Error("fault after ledger"));
    const fixture = harness();
    await expect(fixture.release.run(input, evidenceFor(await digestOf()))).rejects.toThrow("fault after ledger");
    expect(fixture.tx.orderHistory.create).not.toHaveBeenCalled();
  });

  describe("completion marker", () => {
    const evidence = evidenceFor("b".repeat(64));
    const dependencyTables = ["Order", "OrderItem", "OrderPayment", "OrderHistory", "CustomerAddress", "InventoryHistory", "CouponHistory", "CouponRedemption", "CheckoutSession", "CheckoutSessionHistory", "Cart", "CartItem", "PurchaseOrderItem"];
    const graphRows: Record<string, object[]> = { ...Object.fromEntries(dependencyTables.map((table) => [table, [{ id: `crm-showcase:${table}` }]])), Coupon: [{ id: "crm-showcase:coupon", usageCount: 2 }] };
    const markerFor = (release: unknown, graphDigest?: string) => ({ orderId: assembleScenario(input).id("order", 0), type: "NOTE_ADDED", title: "CRM showcase simulation complete", createdAt: input.referenceDate, metadata: { complete: true, version: "1", seed: input.seed, referenceInstant: input.referenceDate.toISOString(), baselineDigest: evidence.baselineDigest, manifestDigest: "c".repeat(64), graphDigest, counts: SHOWCASE_COUNTS, initialBalances: { v1: 3 }, release } });
    const sealedMarker = async () => markerFor(neonProvenance(fingerprint, evidence), digestGeneratedGraph(await generatedGraph(harness({ rows: graphRows }).tx as never)));
    it("makes a rerun write nothing even after the admin pair and visitor data exist", async () => {
      const write = jest.spyOn(HistoricalWriter.prototype, "write");
      const fixture = harness({ marker: await sealedMarker(), rows: { ...graphRows, User: [{ id: "owner" }], Order: [...graphRows["Order"]!, { id: "visitor" }], OrderHistory: [...graphRows["OrderHistory"]!, { id: COMPLETION_ID }], Coupon: [{ id: "crm-showcase:coupon", usageCount: 3, updatedAt: input.referenceDate }] } });
      await expect(fixture.release.run(input, evidence)).resolves.toEqual({ status: "already-generated", destinationFingerprint: fingerprint });
      expect(write).not.toHaveBeenCalled();
      expect(fixture.tx.orderHistory.create).not.toHaveBeenCalled();
    });
    it.each([
      ["a marker without release provenance", undefined],
      ["a marker for another release", { ...neonProvenance(fingerprint, evidence), releaseRef: "other" }],
      ["a marker for another target", neonProvenance("1".repeat(64), evidence)],
    ])("fails closed on %s", async (_name, release) => {
      const fixture = harness({ marker: markerFor(release) });
      await expect(fixture.release.run(input, evidence)).rejects.toThrow("release target");
    });
    it.each(dependencyTables)("fails closed when a generated %s row is missing", async (table) => {
      const fixture = harness({ marker: await sealedMarker(), rows: { ...graphRows, [table]: [] } });
      await expect(fixture.release.run(input, evidence)).rejects.toThrow("incomplete");
      expect(fixture.tx.orderHistory.create).not.toHaveBeenCalled();
    });
    it("rejects a change to a relationship even when row counts match", async () => {
      const fixture = harness({ marker: await sealedMarker(), rows: { ...graphRows, OrderItem: [{ id: "crm-showcase:OrderItem", orderId: "different-order" }] } });
      await expect(fixture.release.run(input, evidence)).rejects.toThrow("incomplete");
    });
    it("fails closed when completion evidence has no graph digest", async () => {
      const fixture = harness({ marker: markerFor(neonProvenance(fingerprint, evidence)), rows: graphRows });
      await expect(fixture.release.run(input, evidence)).rejects.toThrow("incomplete");
    });
  });
});

describe("CRM showcase transaction boundary", () => {
  const input = { seed: "demo", referenceDate: new Date("2026-10-09T15:00:00Z") };
  const target = { identity: { fingerprint: "destination", database: "entrenar_crm_demo_test" }, authorization: { serverAddress: "172.20.0.2" } } as AuthorizedTarget;
  function harness(metadata: unknown) {
    const tx = { $executeRawUnsafe: jest.fn(), $executeRaw: jest.fn(), $queryRaw: jest.fn().mockResolvedValue([{ database: target.identity.database, schema: "public", address: target.authorization.serverAddress }]), orderHistory: { findUnique: jest.fn().mockResolvedValue({ orderId: assembleScenario({ ...input, seed: "original-seed" }).id("order", 0), type: "NOTE_ADDED", title: "CRM showcase simulation complete", metadata, createdAt: input.referenceDate }), create: jest.fn() } };
    const prisma = { $transaction: jest.fn(async (callback: (value: unknown) => unknown) => callback(tx)) } as unknown as PrismaService;
    return { tx, prisma, service: new CrmShowcaseService(prisma, target) };
  }
  it("acquires existing exclusive gate before identity/marker reads with bounded READ COMMITTED transaction", async () => {
    const fixture = harness({ complete: true, version: "1", seed: "original-seed", referenceInstant: input.referenceDate.toISOString(), baselineDigest: "a".repeat(64), manifestDigest: "b".repeat(64), counts: SHOWCASE_COUNTS, initialBalances: { imported: 7 } });
    await expect(fixture.service.run({ ...input, seed: "a-new-seed" })).resolves.toEqual({ status: "already-generated", destinationFingerprint: "destination" });
    expect(fixture.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 120_000, maxWait: 15_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    expect(fixture.tx.$executeRawUnsafe).toHaveBeenNthCalledWith(1, "SET LOCAL lock_timeout = '10s'");
    expect(fixture.tx.$executeRaw.mock.calls[0][1]).toBe(MUTATION_GATE_LOCK_KEY);
    expect(fixture.tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(fixture.tx.orderHistory.findUnique.mock.invocationCallOrder[0]!);
    expect(fixture.tx.orderHistory.create).not.toHaveBeenCalled();
    expect(fixture.prisma.$transaction).toHaveBeenCalledTimes(1);
  });
  it("rejects malformed marker without any history inserts", async () => {
    const fixture = harness({ complete: false });
    await expect(fixture.service.run(input)).rejects.toThrow("Malformed");
    expect(fixture.tx.orderHistory.create).not.toHaveBeenCalled();
  });
  it("checks actual connected identity before accepting even a valid marker", async () => {
    const fixture = harness({});
    fixture.tx.$queryRaw.mockResolvedValue([{ database: "entrenar", schema: "public", address: target.authorization.serverAddress }]);
    await expect(fixture.service.run(input)).rejects.toThrow("Connected showcase");
    expect(fixture.tx.orderHistory.findUnique).not.toHaveBeenCalled();
  });
});
