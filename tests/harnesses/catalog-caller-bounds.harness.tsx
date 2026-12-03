import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

const ROOT = process.cwd();
const ALLOWED_ALL_PAGES_FILES = new Set([
  "src/lib/api/catalog/catalog-api.repository.ts",
  "src/lib/api/catalog/catalog-adapter.harness.ts",
  "src/lib/api/catalog/catalog.repository.ts",
  "src/lib/api/catalog/mock-catalog.repository.ts",
]);

type Capture<T> = { requests: URL[]; result: T };

async function main() {
  await assertProductionCallersDoNotWalkAllPages();
  delete process.env.NEXT_PUBLIC_DATA_SOURCE;

  const { getQuickBuyOfferProducts } = await import("../../src/lib/quick-buy-products");
  const { resolveShopRoute } = await import("../../src/lib/data/shop-routes");
  const { default: CatchAllShopPage } = await import("../../src/app/(shop)/[...segments]/page");
  const { default: AccountPage } = await import("../../src/app/(shop)/mi-cuenta/page");

  const offers = await capture(async (url) => {
    assert.equal(url.pathname, "/api/v1/products");
    assert.equal(url.searchParams.get("page"), "1");
    assert.equal(url.searchParams.get("limit"), "24");
    assert.equal(url.searchParams.get("offersOnly"), "true");
    assert.equal(url.searchParams.get("sort"), "featured");
    return json(listing([
      product("offer-kept", "offer-kept"),
      product("offer-excluded", "offer-excluded"),
      product("regular", "regular", { compareAtPrice: undefined }),
    ], 24));
  }, () => getQuickBuyOfferProducts(["offer-excluded"]));
  assert.equal(offers.requests.length, 1);
  assert.equal(offers.result.unavailable, false);
  assert.deepEqual(offers.result.products.map((item) => item.id), ["offer-kept"]);

  const unavailableOffers = await capture(
    async () => json({ code: "CATALOG_API_UNAVAILABLE" }, 503),
    () => getQuickBuyOfferProducts(),
  );
  assert.equal(unavailableOffers.requests.length, 1);
  assert.equal(unavailableOffers.result.unavailable, true);
  assert.deepEqual(unavailableOffers.result.products, []);

  const related = await capture(async (url) => {
    if (url.pathname.endsWith("/products/whey")) return json(product("current", "whey"));
    assert.equal(url.pathname, "/api/v1/products");
    assert.equal(url.searchParams.get("limit"), "8");
    assert.equal(url.searchParams.get("page"), "1");
    assert.equal(url.searchParams.get("sort"), "best-selling");
    assert.equal(url.searchParams.get("categorySlug"), "proteinas");
    assert.equal(url.searchParams.get("brandSlug"), null);
    return json(listing([
      product("current", "whey"),
      product("related-a", "related-a"),
      product("related-b", "related-b"),
      product("related-c", "related-c"),
      product("related-d", "related-d"),
      product("depleted", "depleted", {
        stock: 0,
        variants: [{ id: "depleted-v", label: "Default", optionValues: {}, price: 20, stock: 0, stockMode: "limited" }],
      }),
    ], 8));
  }, () => resolveShopRoute(["productos", "whey"]));
  assert.deepEqual(related.requests.map((url) => url.pathname), ["/api/v1/products/whey", "/api/v1/products"]);
  assert.equal(related.result.type, "product");
  if (related.result.type !== "product") return;
  assert.equal(related.result.relatedUnavailable, false);
  assert.deepEqual(related.result.related.map((item) => item.id), ["related-a", "related-b", "related-c", "related-d"]);

  const outage = await capture(async (url) => {
    if (url.pathname.endsWith("/products/whey")) return json(product("current", "whey", { name: "Whey Isolate" }));
    return json({ code: "CATALOG_API_UNAVAILABLE", message: "Unavailable" }, 503);
  }, async () => {
    const pageElement = await CatchAllShopPage({
      params: Promise.resolve({ segments: ["productos", "whey"] }),
      searchParams: Promise.resolve({}),
    });
    return renderToStaticMarkup(pageElement);
  });
  assert.equal(outage.requests.some((url) => url.searchParams.get("page") === "2"), false);
  assert.match(outage.result, /Whey Isolate/);
  assert.match(outage.result, /No pudimos cargar los productos relacionados/);
  assert.doesNotMatch(outage.result, /No pudimos cargar este producto/);

  const account = await capture(async () => json({ code: "ACCOUNT_API_UNAVAILABLE" }, 503), () => AccountPage());
  assert.equal(account.requests.some((url) => url.pathname.includes("/products")), false);

  console.log("catalog caller bounds: cart offers, related products, and account avoid all-pages reads");
}

async function assertProductionCallersDoNotWalkAllPages(): Promise<void> {
  const files = await sourceFiles(resolve(ROOT, "src"));
  const violations: string[] = [];
  for (const file of files) {
    const path = relative(ROOT, file).replaceAll("\\", "/");
    if (ALLOWED_ALL_PAGES_FILES.has(path)) continue;
    const source = await readFile(file, "utf8");
    if (source.includes("getPublicProducts(")) violations.push(path);
  }
  assert.deepEqual(violations, []);
}

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") ? [path] : [];
  }));
  return files.flat();
}

async function capture<T>(
  respond: (url: URL) => Promise<Response> | Response,
  run: () => Promise<T>,
): Promise<Capture<T>> {
  const originalFetch = globalThis.fetch;
  const requests: URL[] = [];
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : String(input));
    requests.push(url);
    return respond(url);
  };
  try {
    return { requests, result: await run() };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function product(id: string, slug: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    brand: "ENA",
    categories: [{ id: "proteinas", name: "Prote\u00ednas", slug: "proteinas" }],
    categoryName: "Prote\u00ednas",
    categorySlug: "proteinas",
    compareAtPrice: 30,
    id,
    name: slug,
    price: 20,
    slug,
    stock: 4,
    stockMode: "limited",
    variants: [{ id: `${id}-variant`, label: "Default", optionValues: {}, price: 20, stock: 4, stockMode: "limited" }],
    ...overrides,
  };
}

function listing(items: Record<string, unknown>[], limit: number): Record<string, unknown> {
  return {
    facets: { brands: [], categories: [], subcategories: [] },
    items,
    limit,
    page: 1,
    priceBounds: { max: 30, min: 0 },
    total: items.length,
    totalPages: Math.ceil(items.length / limit),
  };
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
