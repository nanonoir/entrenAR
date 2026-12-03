import { createHash } from "node:crypto";

import { canonicalJson, exportCatalogBundle, planCatalogImport, reconcileCounts, validateCatalogBundle, type CatalogBundle } from "./catalog-migration";

const mediaApproval = { scope: "public-catalog-media" } as const;

const snapshot = () => ({
  settings: { persistOrder: true, showOutOfStockAtEnd: false, createdAt: "x" },
  categories: [
    { id: "c1", name: "Running", slug: "running", visibility: "VISIBLE", sortOrder: 0, parentId: null, imageUrl: "https://cdn/x.png" },
    { id: "c2", name: "Shoes", slug: "shoes", visibility: "VISIBLE", sortOrder: 1, parentId: "c1" },
  ],
  products: [
    {
      id: "p1", slug: "shoe", publicSlug: "shoe", name: "Shoe", price: "10.00", legacySourceId: "secret", salesCount: 9,
      tags: ["Sport"], highlightSections: ["Durable"], subcategorySlugs: ["shoes"],
      variantProperties: [{ id: "size", name: "Size", values: [{ id: "42", label: "42" }] }],
      categories: [{ categoryId: "c2", productId: "p1" }],
      variants: [{ id: "v1", sku: "S-1", name: "42", quantity: 5, stockMode: "TRACKED", primaryImageId: "i1", productId: "p1", attributes: { size: "42" } }],
      images: [{ id: "i1", storageKey: "k/a.jpg", position: 0, productId: "p1" }],
      wishlistItems: [{ userId: "u1" }],
    },
  ],
  users: [{ email: "a@b.com", passwordHash: "x" }],
  refreshTokens: [{ token: "t" }],
});

function resign({ checksum: _checksum, ...body }: CatalogBundle) {
  return { ...body, checksum: createHash("sha256").update(canonicalJson(body)).digest("hex") };
}

describe("catalog migration bundle", () => {
  it("keeps only allowlisted fields and omits media by default", () => {
    const b = exportCatalogBundle(snapshot());
    const text = JSON.stringify(b);
    expect(text).not.toMatch(/passwordHash|refreshTokens|legacySourceId|salesCount|wishlist|imageUrl|primaryImageId|a@b\.com/);
    expect(b.products[0]!.images).toEqual([]);
    expect(b.products[0]!.variantProperties).toEqual(snapshot().products[0]!.variantProperties);
    expect(b.products[0]!.variants[0]!.attributes).toEqual({ size: "42" });
    expect(b.media.included).toBe(false);
    expect(b.counts).toMatchObject({ categories: 2, products: 1, variants: 1, images: 0, productCategories: 1, stockUnits: 5 });
    expect(validateCatalogBundle(b)).toEqual([]);
  });

  it("preserves media references and only accepts a fixed authorization scope", () => {
    expect(() => exportCatalogBundle(snapshot(), { ...mediaApproval, approvedBy: "owner", evidence: { private: "case" } })).toThrow(/Media authorization.*not allowlisted/);
    const b = exportCatalogBundle(snapshot(), mediaApproval);
    expect(b.media).toEqual({ included: true, authorization: mediaApproval });
    expect(b.categories[0]!.imageUrl).toBe("https://cdn/x.png");
    expect(b.products[0]!.images).toEqual([{ id: "i1", storageKey: "k/a.jpg", position: 0 }]);
    expect(b.products[0]!.variants[0]!.primaryImageId).toBe("i1");
    expect(validateCatalogBundle(b)).toEqual([]);
  });

  it.each(["categories", "variants", "images"] as const)("rejects a mismatched productId on a snapshot %s row", (child) => {
    const s = snapshot();
    s.products[0]![child][0]!.productId = "wrong";
    expect(() => exportCatalogBundle(s, mediaApproval)).toThrow(/productId does not match/);
  });

  it("rejects cross-product references and unauthorized media even with a valid checksum", () => {
    const b = exportCatalogBundle(snapshot(), mediaApproval);
    const p = b.products[0]!;
    b.products.push({ ...p, id: "p2", slug: "other", publicSlug: "other", variants: [] });
    p.images = [];
    expect(validateCatalogBundle(resign(b))).toEqual(expect.arrayContaining([expect.stringMatching(/image of the same product/)]));
    b.media = { included: false, authorization: null };
    expect(validateCatalogBundle(resign(b))).toEqual(expect.arrayContaining([
      expect.stringMatching(/imageUrl present/), expect.stringMatching(/primaryImageId present/),
      expect.stringMatching(/images present/),
    ]));
    const s = snapshot();
    s.categories[0]!.imageUrl = "https://cdn/x.png?token=private";
    expect(() => exportCatalogBundle(s, mediaApproval)).toThrow(/public HTTP/);
    expect(() => exportCatalogBundle(s)).not.toThrow();
    s.categories[0]!.imageUrl = "https://[";
    expect(() => exportCatalogBundle(s, mediaApproval)).toThrow(/imageUrl/);
  });

  it("rejects arbitrary nested JSON, dynamic attributes and additional bundle fields", () => {
    const s = snapshot();
    Object.assign(s.products[0]!.variantProperties[0]!.values[0]!, { evidence: { note: "private" } });
    expect(() => exportCatalogBundle(s)).toThrow(/variantProperties.*Invalid input/);
    const other = snapshot();
    Object.assign(other.products[0]!.variants[0]!.attributes, { author: "private" });
    expect(() => exportCatalogBundle(other)).toThrow(/attributes must use declared/);
    const b = exportCatalogBundle(snapshot(), mediaApproval);
    for (const row of [b, b.media, b.media.authorization!, b.counts, b.products[0]!, b.products[0]!.variants[0]!.attributes!]) {
      Object.assign(row, { internal: { note: "private" } });
      expect(validateCatalogBundle(resign(b)).join()).toMatch(/not allowlisted|attributes/);
      Reflect.deleteProperty(row, "internal");
    }
    Object.defineProperty(b.media.authorization!, "__proto__", { enumerable: true, value: { note: "private" } });
    expect(validateCatalogBundle(b).join()).toMatch(/not allowlisted/);
  });

  it("rejects PII or credential-looking text", () => {
    const s = snapshot();
    s.products[0]!.name = "Contact juan@example.com";
    expect(() => exportCatalogBundle(s)).toThrow(/personal data/);
  });

  it("detects tampering and unknown references", () => {
    const b = exportCatalogBundle(snapshot());
    const tampered = JSON.parse(JSON.stringify(b));
    tampered.products[0]!.name = "Other";
    expect(validateCatalogBundle(tampered).join()).toMatch(/Checksum/);
    const s = snapshot();
    s.products[0]!.categories = [{ categoryId: "nope", productId: "p1" }];
    expect(() => exportCatalogBundle(s)).toThrow(/unknown category/);
  });

  it.each([
    ["id", undefined], ["price", { amount: 10 }], ["price", "10.001"], ["publicSlug", false],
    ["shippingRequired", 1], ["tags", [{ label: "Sport" }]], ["highlightSections", [null]], ["variants", [null]],
    ["categoryIds", [17]], ["images", {}],
  ])("rejects malformed product %s without a runtime TypeError", (key, value) => {
    const b = exportCatalogBundle(snapshot(), mediaApproval);
    Object.assign(b.products[0]!, { [key]: value });
    expect(validateCatalogBundle(resign(b)).join()).toContain(`.${key}`);
  });

  it("rejects missing tracked quantity and invalid visibility or stock mode", () => {
    const b = exportCatalogBundle(snapshot());
    const v = b.products[0]!.variants[0]!;
    delete v.quantity;
    expect(validateCatalogBundle(resign(b)).join()).toMatch(/tracked stock requires quantity/);
    Object.assign(v, { stockMode: "OTHER" });
    Object.assign(b.categories[0]!, { visibility: true });
    expect(validateCatalogBundle(resign(b)).join()).toMatch(/visibility.*stockMode/);
  });

  it("enforces global variant/image IDs and per-product link and gallery uniqueness", () => {
    const b = exportCatalogBundle(snapshot(), mediaApproval);
    const p = b.products[0]!;
    p.categoryIds.push(p.categoryIds[0]!);
    p.images.push({ ...p.images[0]!, id: "i2" });
    b.products.push({ ...p, id: "p2", slug: "two", publicSlug: "two", variants: [{ ...p.variants[0]!, sku: "S-2" }] });
    expect(validateCatalogBundle(resign(b))).toEqual(expect.arrayContaining([
      expect.stringMatching(/variant id: duplicate/), expect.stringMatching(/image id: duplicate/),
      expect.stringMatching(/category link: duplicate/), expect.stringMatching(/image position: duplicate/),
      expect.stringMatching(/image storageKey: duplicate/),
    ]));
  });

  it("sorts category parents before their descendants and rejects incorrect order, cycles and missing parents", () => {
    const s = snapshot();
    s.categories.reverse();
    const b = exportCatalogBundle(s);
    expect(b.categories.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(planCatalogImport(b)).toContainEqual({ entity: "category", rows: 2, ids: ["c1", "c2"] });
    b.categories.reverse();
    expect(validateCatalogBundle(resign(b)).join()).toMatch(/parent must precede child/);
    for (const parentId of ["c1", "c2", "missing"]) {
      s.categories[1]!.parentId = parentId;
      expect(() => exportCatalogBundle(s)).toThrow(parentId === "missing" ? /unknown parentId/ : /cycle/);
    }
  });

  it("plans in dependency order and reconciles counts", () => {
    const b = exportCatalogBundle(snapshot());
    expect(planCatalogImport(b).map((s) => s.entity)).toEqual(["settings", "category", "product", "image", "variant", "productCategory"]);
    expect(reconcileCounts(b, b.counts)).toEqual([]);
    expect(reconcileCounts(b, { ...b.counts, products: 0 })).toEqual(["products: expected 1, target has 0."]);
    expect(() => reconcileCounts(b, { ...b.counts, products: "1" })).toThrow(/Target counts\.products/);
    expect(() => planCatalogImport({ ...b, categories: [null] })).toThrow(/Bundle\.categories/);
    expect(() => reconcileCounts({ ...b, checksum: "0".repeat(64) }, b.counts)).toThrow(/Checksum/);
  });
});
