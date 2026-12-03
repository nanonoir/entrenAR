import { Client } from "pg";

import { exportCatalogBundle } from "./catalog-migration";
import { loadCatalogBundleToStage } from "./catalog-migration.persistence";
import { MARKER_TABLE, parseStageUrl, readProtectedIdentity, stageTlsOptions, type ProtectedStageIdentity } from "./catalog-stage.guard";

jest.mock("pg", () => ({ Client: jest.fn() }));
const MockClient = jest.mocked(Client);
beforeEach(() => MockClient.mockReset());

const identity: ProtectedStageIdentity = { host: "db-stage.example.test", port: 5432, database: "entrenar_stage", role: "stage_loader", marker: "stage-marker-1" };
const url = "postgres://stage_loader:pw@db-stage.example.test:5432/entrenar_stage?sslmode=verify-full";
const load = (input: unknown) => loadCatalogBundleToStage(identity, url, "test CA", input);

const snapshot = {
  settings: { persistOrder: true, showOutOfStockAtEnd: false },
  categories: [
    { id: "child", name: "Child", slug: "child", parentId: "root", description: "Category", seoTitle: "Title", seoDescription: "SEO", visibility: "HIDDEN", sortOrder: 1 },
    { id: "root", name: "Root", slug: "root" },
  ],
  products: [{
    id: "p1", slug: "p1", publicSlug: "p1-web", name: "P1", price: "0000000010.5", compareAtPrice: "9999999999.99", promotionalPrice: 9.1,
    brand: "Brand", description: "<p>Product</p>", shortDescription: "Short", tags: ["tag"], highlightSections: ["highlight"],
    subcategorySlugs: ["child"], variantProperties: [
      { id: "color", name: "Color", values: [{ id: "red", label: "Red" }] },
      { id: "size", name: "Size", values: ["M"] },
    ],
    seoTitle: "Title", seoDescription: "SEO", shippingRequired: false, missingLogistics: true, weightGrams: 55,
    heightCm: 12, widthCm: 13, lengthCm: 14, manualOrder: 2, visibility: "HIDDEN", isFeatured: true, isBestSeller: true,
    categoryIds: ["child"],
    variants: [{ id: "v1", sku: "SKU1", name: "V1", attributes: { size: "m", color: "red" }, stockMode: "TRACKED", quantity: 3 }],
    images: [],
  }, {
    id: "p2", slug: "p2", publicSlug: "p2", name: "P2", price: 10,
    categoryIds: [],
    variants: [{ id: "v2", sku: "SKU2", name: "V2", stockMode: "INFINITE" }],
    images: [],
  }],
};
const bundle = () => exportCatalogBundle(snapshot);

interface Opts {
  db?: string; role?: string; ssl?: boolean; marker?: string | null; writable?: boolean; owner?: boolean;
  privileged?: boolean; nonEmpty?: string; failOn?: RegExp; locked?: boolean; connectFails?: boolean;
  change?: [table: string, field: string, value: unknown];
}

function fakeClient(opts: Opts = {}) {
  const log: string[] = [];
  const data: Record<string, Record<string, unknown>[]> = {};
  const client = {
    log,
    connect: jest.fn(async () => {
      if (opts.connectFails) throw new Error("connection failed");
    }),
    end: jest.fn(async () => undefined),
    async query(text: string, values: unknown[] = []) {
      const sql = text.replace(/\s+/g, " ").trim();
      log.push(sql);
      if (opts.failOn?.test(sql)) throw new Error("boom");
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
      if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ locked: opts.locked ?? true }] };
      if (sql.includes("current_database()")) {
        return { rows: [{ db: opts.db ?? identity.database, role: opts.role ?? identity.role, ssl: opts.ssl ?? true, privileged: opts.privileged ?? false }] };
      }
      if (sql.startsWith(`SELECT marker FROM ${MARKER_TABLE}`)) {
        return { rows: opts.marker === null ? [] : [{ marker: opts.marker ?? identity.marker }] };
      }
      if (sql.includes("to_regclass")) return { rows: [{ owner: opts.owner ?? false, writable: opts.writable ?? false }] };
      const count = /SELECT count\(\*\)::int AS n FROM "(\w+)"/.exec(sql);
      if (count) return { rows: [{ n: opts.nonEmpty === count[1] ? 1 : (data[count[1]!]?.length ?? 0) }] };
      const insert = /^INSERT INTO "(\w+)" \(([^)]+)\)/.exec(sql);
      if (insert) {
        const table = insert[1]!;
        const columns = [...insert[2]!.matchAll(/"(\w+)"/g)].map((match) => match[1]!);
        const mapped = table === "CatalogSettings" ? ["singleton", ...values] : values;
        const row = Object.fromEntries(columns.map((key, index) => [key, mapped[index]]));
        for (const key of ["tags", "highlightSections", "subcategorySlugs", "variantProperties", "attributes"]) {
          if (typeof row[key] === "string") row[key] = JSON.parse(row[key]);
        }
        if ("visibility" in row) row.visibility ??= "VISIBLE";
        if (table === "Category") row.imageUrl = null;
        if (table === "ProductVariant") row.primaryImageId = null;
        (data[table] ??= []).push(row);
        return { rows: [] };
      }
      const select = /^SELECT (.+) FROM "(\w+)"$/.exec(sql);
      if (select) {
        const columns = select[1]!.split(",").map((col) => /"(\w+)"\s*$/.exec(col)?.[1] ?? "");
        const rows = (data[select[2]!] ?? []).map((row) =>
          Object.fromEntries(columns.map((key) => [key, row[key]])));
        const [table, field, changed] = opts.change ?? [];
        if (table === select[2] && field && rows[0]) rows[0][field] = changed;
        return { rows: rows.reverse() };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  MockClient.mockImplementation(() => client as unknown as Client);
  return { client, data };
}

describe("stage guard: URL vs independent identity", () => {
  it("accepts an exact match", () => {
    expect(parseStageUrl(url, identity)).toMatchObject({ host: identity.host, port: 5432, database: identity.database, role: identity.role });
  });

  it.each([
    ["other host", url.replace("db-stage", "db-prod")],
    ["other port", url.replace(":5432", ":5433")],
    ["pooler host", url.replace("db-stage", "db-stage-pooler")],
    ["other db", url.replace("entrenar_stage", "entrenar")],
    ["other role", url.replace("stage_loader", "owner")],
    ["no sslmode", url.replace("?sslmode=verify-full", "")],
    ["weak sslmode", url.replace("verify-full", "require")],
    ["extra param", `${url}&options=-c%20role%3Dx`],
    ["host list", url.replace("db-stage.example.test", "db-stage.example.test,db-other.example.test")],
    ["http scheme", url.replace("postgres://", "http://")],
    ["fragment", `${url}#fragment`],
    ["invalid credentials", url.replace(":pw@", ":%00@")],
  ])("rejects %s", (_, bad) => {
    expect(() => parseStageUrl(bad, identity)).toThrow();
  });

  it("requires every identity field with no fallback", () => {
    expect(() => readProtectedIdentity({ CATALOG_STAGE_PROTECTED_HOST: "h" })).toThrow(/incomplete/);
    expect(() => readProtectedIdentity({ CATALOG_STAGE_PROTECTED_PORT: "5432" })).toThrow(/incomplete/);
    expect(() => parseStageUrl(url, { ...identity, marker: "" })).toThrow(/incomplete/);
    expect(() => parseStageUrl(url, { ...identity, host: "x-pooler.example.test" })).toThrow(/direct host/);
  });

  it("forces verified TLS", () => {
    expect(stageTlsOptions("h", "CA")).toEqual({ ca: "CA", rejectUnauthorized: true, servername: "h" });
    expect(() => stageTlsOptions("h", " ")).toThrow();
  });
});

describe("loadCatalogBundleToStage", () => {
  it("loads in dependency order, reconciles and commits", async () => {
    const { client, data } = fakeClient();
    const result = await load(bundle());
    expect(MockClient).toHaveBeenCalledWith({
      host: identity.host, port: identity.port, database: identity.database, user: identity.role, password: "pw",
      ssl: { ca: "test CA", rejectUnauthorized: true, servername: identity.host },
      options: expect.any(String), connectionTimeoutMillis: expect.any(Number),
    });
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(client.end).toHaveBeenCalledTimes(1);
    expect(result.counts).toMatchObject({ categories: 2, products: 2, variants: 2, images: 0 });
    expect(client.log[0]).toBe("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE");
    expect(client.log.at(-1)).toBe("COMMIT");
    expect(client.log.findIndex((l) => l.includes("pg_try_advisory_xact_lock"))).toBe(client.log.findIndex((l) => l.includes("SELECT count")) - 1);
    expect((data.Category ?? []).map((v) => v.id)).toEqual(["root", "child"]);
    expect(data.Product?.find((row) => row.id === "p1")).toMatchObject({ price: "10.50", compareAtPrice: "9999999999.99", promotionalPrice: "9.10" });
    expect(data.ProductImage).toBeUndefined();
    const order = client.log.filter((l) => l.startsWith("INSERT INTO")).map((l) => l.split(" ")[2]);
    expect(order).toEqual(['"CatalogSettings"', '"Category"', '"Category"', '"Product"', '"Product"', '"ProductVariant"', '"ProductVariant"', '"ProductCategory"']);
  });

  it.each<[string, Opts]>([
    ["wrong database", { db: "other" }],
    ["wrong role", { role: "other" }],
    ["no TLS", { ssl: false }],
    ["privileged role", { privileged: true }],
    ["missing marker", { marker: null }],
    ["wrong marker", { marker: "nope" }],
    ["writable marker", { writable: true }],
    ["marker owner", { owner: true }],
    ["loader lock busy", { locked: false }],
    ["non-empty destination", { nonEmpty: "Product" }],
  ])("writes nothing when %s", async (_, opts) => {
    const { client } = fakeClient(opts);
    await expect(load(bundle())).rejects.toThrow();
    expect(client.log.some((l) => l.startsWith("INSERT"))).toBe(false);
    expect(client.log.at(-1)).toBe("ROLLBACK");
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  it("closes the connection even if connecting fails", async () => {
    const { client } = fakeClient({ connectFails: true });
    await expect(load(bundle())).rejects.toThrow("connection failed");
    expect(client.log).toEqual([]);
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  it("rolls back on write failure", async () => {
    const { client } = fakeClient({ failOn: /^INSERT INTO "ProductVariant"/ });
    await expect(load(bundle())).rejects.toThrow("boom");
    expect(client.log.at(-1)).toBe("ROLLBACK");
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  it.each<[string, string, unknown]>([
    ["CatalogSettings", "id", "other"],
    ["Category", "seoTitle", "changed"],
    ["Category", "imageUrl", "https://media.example.test/new.png"],
    ["Product", "promotionalPrice", "9.11"],
    ["Product", "tags", ["changed"]],
    ["Product", "shippingRequired", true],
    ["Product", "weightGrams", 56],
    ["ProductVariant", "attributes", { size: "L" }],
    ["ProductVariant", "primaryImageId", "image"],
    ["ProductCategory", "categoryId", "root"],
  ])("rolls back when %s.%s does not match", async (table, field, changed) => {
    const { client } = fakeClient({ change: [table, field, changed] });
    await expect(load(bundle())).rejects.toThrow(/reconciliation failed/);
    expect(client.log).not.toContain("COMMIT");
    expect(client.log.at(-1)).toBe("ROLLBACK");
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  it("rejects media and invalid bundles before connecting", async () => {
    const withMedia = exportCatalogBundle({
      ...snapshot,
      products: [{ ...snapshot.products[0]!, images: [{ id: "i1", storageKey: "a/b.jpg", position: 0 }] }],
    }, { scope: "public-catalog-media" });
    await expect(load(withMedia)).rejects.toThrow(/media loading is disabled/);
    await expect(load({ ...bundle(), checksum: "0".repeat(64) })).rejects.toThrow(/rejected/);
    expect(MockClient).not.toHaveBeenCalled();
  });

  it("rejects invalid coordinates and missing CA before constructing pg", async () => {
    await expect(loadCatalogBundleToStage(identity, url.replace("db-stage", "db-other"), "CA", bundle())).rejects.toThrow(/host/);
    await expect(loadCatalogBundleToStage(identity, url, " ", bundle())).rejects.toThrow(/CA certificate/);
    expect(MockClient).not.toHaveBeenCalled();
  });
});
