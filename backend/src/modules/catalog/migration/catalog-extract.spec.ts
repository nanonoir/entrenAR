import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  extractCatalogBundle, runCatalogExtract, sanitizeDescription, writeBundleFile, type CatalogExtractClient,
} from "./catalog-extract";
import { validateCatalogBundle } from "./catalog-migration";

function mockClient(overrides: { fail?: RegExp } = {}) {
  const calls: string[] = [];
  const client: CatalogExtractClient = {
    async query(text) {
      calls.push(text);
      if (overrides.fail?.test(text)) throw new Error("boom");
      if (text.includes('FROM "CatalogSettings"')) return { rows: [{ persistOrder: true, showOutOfStockAtEnd: false }] };
      if (text.includes('FROM "Category"')) {
        return { rows: [{ id: "c1", name: "Run", slug: "run", description: "<p onclick=x>Hi</p><script>alert(1)</script>", seoTitle: null, seoDescription: null, visibility: "VISIBLE", sortOrder: 0, parentId: null }] };
      }
      if (text.includes('FROM "Product"')) {
        return { rows: [{
          id: "p1", slug: "shoe", publicSlug: "shoe", name: "Shoe", brand: null, description: '<img src="https://x/y.png"><b>Good</b>',
          shortDescription: null, price: "10.00", compareAtPrice: null, promotionalPrice: null, tags: [], highlightSections: [],
          subcategorySlugs: [], variantProperties: [], seoTitle: null, seoDescription: null, shippingRequired: true,
          missingLogistics: false, weightGrams: null, heightCm: null, widthCm: null, lengthCm: null, manualOrder: 0,
          visibility: "VISIBLE", isFeatured: false, isBestSeller: false,
        }] };
      }
      if (text.includes('FROM "ProductVariant"')) {
        return { rows: [{ id: "v1", productId: "p1", sku: "S-1", name: "42", attributes: {}, stockMode: "TRACKED", quantity: 3 }] };
      }
      if (text.includes('FROM "ProductCategory"')) return { rows: [{ productId: "p1", categoryId: "c1" }] };
      return { rows: [] };
    },
  };
  return { client, calls };
}

describe("catalog extraction", () => {
  it("opens a repeatable read, read only transaction before any query and commits", async () => {
    const { client, calls } = mockClient();
    await extractCatalogBundle(client);
    expect(calls[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(calls.at(-1)).toBe("COMMIT");
  });

  it("uses allowlisted selects and never touches media", async () => {
    const { client, calls } = mockClient();
    await extractCatalogBundle(client);
    const sql = calls.join("\n");
    expect(sql).not.toMatch(/SELECT\s+\*/i);
    expect(sql).not.toMatch(/ProductImage|imageUrl|primaryImageId|legacySourceId|salesCount/);
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER)\b/i);
  });

  it("produces a valid media-free bundle with sanitized descriptions", async () => {
    const bundle = await extractCatalogBundle(mockClient().client);
    expect(validateCatalogBundle(bundle)).toEqual([]);
    expect(bundle.media).toEqual({ included: false, authorization: null });
    expect(bundle.products[0]?.images).toEqual([]);
    expect(bundle.products[0]?.categoryIds).toEqual(["c1"]);
    expect(bundle.products[0]?.description).toBe("<b>Good</b>");
    expect(bundle.categories[0]?.description).toBe("<p>Hi</p>");
    expect(bundle.counts).toMatchObject({ categories: 1, products: 1, variants: 1, images: 0, stockUnits: 3 });
  });

  it("rolls back and rethrows when a query fails", async () => {
    const { client, calls } = mockClient({ fail: /FROM "Product"/ });
    await expect(extractCatalogBundle(client)).rejects.toThrow("boom");
    expect(calls.at(-1)).toBe("ROLLBACK");
  });

  it.each([
    ["<script>alert(1)</script>x", "x"],
    ["<scr<script>x</script>ipt>alert(1)</script>ok", "xipt&gt;alert(1)ok"],
    ['<a href="javascript:x" onclick="y">link</a>', "link"],
    ['<img src=x onerror=alert(1)>t', "t"],
    ["<!-- c --><p>a</p>", "<p>a</p>"],
    ["<iframe src=//e></iframe>z", "z"],
    ['<p style="background:url(x)">k</p>', "<p>k</p>"],
    ["a <script src=x", "a"],
  ])("sanitizes %s", (input, expected) => {
    expect(sanitizeDescription(input)).toBe(expected);
  });

  it("sanitizer output never contains active markup", () => {
    const out = sanitizeDescription('<svg onload=x><p>1</p></svg><link rel=stylesheet href=//e><object data=x></object><b>2</b>');
    expect(out).not.toMatch(/<(svg|link|object|script|img|iframe)|on\w+=|href|src/i);
  });

  describe("command", () => {
    const deps = (written: string[]) => ({
      connect: async () => ({ ...mockClient().client, end: async () => undefined }),
      write: (path: string) => { written.push(path); },
    });

    it("requires an explicit connection variable and does not fall back to DATABASE_URL", async () => {
      const env = { DATABASE_URL: "postgresql://u:p@h/db" };
      await expect(runCatalogExtract({ out: "o.json" }, env, deps([]))).rejects.toThrow("Usage");
      await expect(runCatalogExtract({ connectionEnv: "CATALOG_SRC", out: "o.json" }, env, deps([]))).rejects.toThrow("not set");
    });

    it("connects with the named variable and writes the bundle", async () => {
      const written: string[] = [];
      const counts = await runCatalogExtract({ connectionEnv: "CATALOG_SRC", out: "o.json" }, { CATALOG_SRC: "postgresql://x" }, deps(written));
      expect(counts.products).toBe(1);
      expect(written).toEqual(["o.json"]);
    });

    it("does not overwrite an existing output file", async () => {
      const dir = mkdtempSync(join(tmpdir(), "extract-"));
      try {
        const path = join(dir, "bundle.json");
        writeFileSync(path, "keep");
        const bundle = await extractCatalogBundle(mockClient().client);
        expect(() => writeBundleFile(path, bundle)).toThrow(/EEXIST/);
        expect(readFileSync(path, "utf8")).toBe("keep");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
