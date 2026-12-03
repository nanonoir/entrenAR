import assert from "node:assert/strict";
import { CatalogApiError, FetchCatalogApiClient } from "../../src/lib/api/catalog/client";
import { CATALOG_LISTING_SORT } from "../../src/lib/api/catalog/catalog.repository";
import { catalogApiConfig } from "../../src/lib/api/config";
import {
  clearPublicCatalogReadCache,
  decidePublicCatalogReadCache,
  PUBLIC_CATALOG_READ_CACHE_POLICY,
  publicCatalogReadCacheSize,
  readPublicCatalogJson,
} from "../../src/lib/api/catalog/public-catalog-read-cache";

const HOME_LISTING = "/products?limit=12&page=1&sort=best-selling";

async function main(): Promise<void> {
  const previousRuntime = process.env.NEXT_RUNTIME;
  try {
    clearPublicCatalogReadCache();
    assertPolicy();
    await assertStore();
    await assertScopedAndDetail();
    await assertCartOffersRoute();
    await assertClient();
  } finally {
    clearPublicCatalogReadCache();
    if (previousRuntime === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = previousRuntime;
  }
  console.log("public catalog read cache: passed; warm eligible reads skip the API and failures stay uncached");
}

function assertPolicy(): void {
  const { sorts, ttlSeconds } = PUBLIC_CATALOG_READ_CACHE_POLICY;
  assert.equal(ttlSeconds, 300);
  assert.deepEqual([...sorts].sort(), Object.values(CATALOG_LISTING_SORT).sort());

  assert.equal(decidePublicCatalogReadCache("/categories").cache, true);
  assert.equal(decidePublicCatalogReadCache("/brands").cache, true);
  assert.equal(decidePublicCatalogReadCache("/categories?page=1").cache, false);
  const home = decidePublicCatalogReadCache(HOME_LISTING);
  const reordered = decidePublicCatalogReadCache("/products?sort=best-selling&limit=12&page=1");
  assert.equal(home.cache && reordered.cache && home.key === reordered.key, true);
  const defaults = decidePublicCatalogReadCache("/products");
  const explicitDefaults = decidePublicCatalogReadCache("/products?limit=20&offersOnly=false&page=1&sort=featured");
  assert.equal(defaults.cache && explicitDefaults.cache && defaults.key === explicitDefaults.key, true);

  for (const path of [
    "/products?search=creatina",
    "/products?categorySlug=creatina&brandSlug=ena",
    "/products?subcategorySlugs=creatina",
    "/products?categorySlug=creatina&subcategorySlugs=a,b",
    "/products?categorySlug=creatina&categorySlugs=vitaminas",
    "/products?brandSlugs=ena",
    "/products/whey-protein?preview=1",
    "/products/Whey%20Protein",
    "/products/whey-protein/other",
    "/products?minPrice=10&limit=20&page=1",
    "/products?limit=100&page=1&sort=featured",
    "/products?limit=12&page=6&sort=featured",
    "/admin/products?page=1&limit=12",
    "/checkout/quote",
    "/account/orders",
  ]) {
    const decision = decidePublicCatalogReadCache(path);
    assert.equal(decision.cache, false, path);
  }
  const credentialed = decidePublicCatalogReadCache("/categories", new Headers({ cookie: "session=1" }));
  assert.deepEqual(credentialed, { cache: false, reason: "credentials" });
  const admin = decidePublicCatalogReadCache("/admin/products");
  const search = decidePublicCatalogReadCache("/products?search=shoe");
  assert.equal(admin.cache, false);
  assert.equal(search.cache, false);
  if (!admin.cache) assert.equal(admin.reason, "private");
  if (!search.cache) assert.equal(search.reason, "unbounded");
}

async function assertStore(): Promise<void> {
  process.env.NEXT_RUNTIME = "nodejs";
  clearPublicCatalogReadCache();
  let now = 0;
  let loads = 0;
  const load = async () => {
    loads += 1;
    if (loads === 1) return { name: "cached" };
    throw new Error("origin unavailable");
  };
  const first = await readPublicCatalogJson({ load, now: () => now, path: "/brands" });
  const second = await readPublicCatalogJson({ load, now: () => now, path: "/brands" });
  assert.equal(loads, 1);
  assert.deepEqual(second, { name: "cached" });
  first.name = "mutated";
  const third = await readPublicCatalogJson<{ name: string }>({ load, now: () => now, path: "/brands" });
  assert.equal(third.name, "cached");

  now = PUBLIC_CATALOG_READ_CACHE_POLICY.ttlSeconds * 1000;
  await assert.rejects(readPublicCatalogJson({ load, now: () => now, path: "/brands" }), /origin unavailable/);
  assert.equal(loads, 2);
  await assert.rejects(readPublicCatalogJson({ load, now: () => now, path: "/brands" }), /origin unavailable/);
  assert.equal(loads, 3);

  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let concurrentLoads = 0;
  const concurrent = readPublicCatalogJson({
    load: async () => {
      concurrentLoads += 1;
      await gate;
      return { ok: true };
    },
    now: () => 0,
    path: "/categories",
  });
  const waiter = readPublicCatalogJson({
    load: async () => {
      concurrentLoads += 1;
      return { ok: false };
    },
    now: () => 0,
    path: "/categories",
  });
  release();
  const [left, right] = await Promise.all([concurrent, waiter]);
  assert.equal(concurrentLoads, 1);
  assert.deepEqual(left, { ok: true });
  assert.deepEqual(right, { ok: true });
}

async function assertScopedAndDetail(): Promise<void> {
  process.env.NEXT_RUNTIME = "nodejs";
  clearPublicCatalogReadCache();
  for (const path of [
    "/products/whey-protein",
    "/products/whey-protein/related",
    "/products?categorySlug=creatina&limit=20&page=1&sort=featured",
    "/products?brandSlug=ena&limit=20&page=1&sort=featured",
    "/products?categorySlug=creatina&subcategorySlugs=polvo&limit=20&page=1&sort=featured",
  ]) {
    let loads = 0;
    const load = async () => { loads += 1; return { total: 1 }; };
    await readPublicCatalogJson({ load, path });
    await readPublicCatalogJson({ load, path });
    assert.equal(loads, 1, path);
    await readPublicCatalogJson({ headers: new Headers({ authorization: "Bearer x" }), load, path });
    assert.equal(loads, 2, path);
  }

  let emptyLoads = 0;
  const empty = async () => { emptyLoads += 1; return { total: 0 }; };
  await readPublicCatalogJson({ load: empty, path: "/products?categorySlug=unknown" });
  await readPublicCatalogJson({ load: empty, path: "/products?categorySlug=unknown" });
  assert.equal(emptyLoads, 2);

  let missingLoads = 0;
  const missing = async () => { missingLoads += 1; throw new CatalogApiError({ code: "NOT_FOUND", message: "missing", status: 404 }); };
  await assert.rejects(readPublicCatalogJson({ load: missing, path: "/products/missing" }));
  await assert.rejects(readPublicCatalogJson({ load: missing, path: "/products/missing" }));
  assert.equal(missingLoads, 2);

  clearPublicCatalogReadCache();
  for (let index = 0; index <= PUBLIC_CATALOG_READ_CACHE_POLICY.maxEntries; index += 1) {
    await readPublicCatalogJson({ load: async () => ({}), path: `/products/p-${index}` });
  }
  assert.equal(publicCatalogReadCacheSize(), PUBLIC_CATALOG_READ_CACHE_POLICY.maxEntries);
}

async function assertCartOffersRoute(): Promise<void> {
  process.env.NEXT_RUNTIME = "nodejs";
  delete process.env.NEXT_PUBLIC_DATA_SOURCE;
  clearPublicCatalogReadCache();
  const { GET } = await import("../../src/app/api/catalog/offers/route");
  const originalFetch = globalThis.fetch;
  let originCalls = 0;
  let available = false;
  globalThis.fetch = async () => {
    originCalls += 1;
    return available
      ? json({ facets: {}, items: [], limit: 24, page: 1, priceBounds: {}, total: 0, totalPages: 0 })
      : json({}, 503);
  };
  try {
    assert.equal((await GET()).status, 503);
    available = true;
    assert.equal((await GET()).status, 200);
    assert.equal((await GET()).status, 200);
    assert.equal(originCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function assertClient(): Promise<void> {
  delete process.env.NEXT_RUNTIME;
  clearPublicCatalogReadCache();
  let uncachedCalls = 0;
  const outsideNext = new FetchCatalogApiClient(async () => {
    uncachedCalls += 1;
    return json({ items: [] });
  });
  await outsideNext.get("/categories");
  await outsideNext.get("/categories");
  assert.equal(uncachedCalls, 2);

  process.env.NEXT_RUNTIME = "nodejs";
  clearPublicCatalogReadCache();
  const calls: Array<{ cache: RequestCache | undefined; url: string }> = [];
  const client = new FetchCatalogApiClient(async (input, init) => {
    calls.push({ cache: init?.cache, url: String(input) });
    const url = String(input);
    if (url.endsWith("/categories")) {
      return calls.filter((call) => call.url.endsWith("/categories")).length === 1
        ? json({ name: "Categorías" }, 500)
        : json([{ id: "creatina", name: "Creatina", slug: "creatina" }]);
    }
    if (url.includes("search=")) return json({ items: [], limit: 12, page: 1, total: 0, totalPages: 0 });
    if (url.includes("/admin/")) return json([{ id: "admin-product" }]);
    if (url.includes("/checkout/")) return json({ ok: true });
    return json({ items: [{ id: "best" }], limit: 12, page: 1, total: 1, totalPages: 1 });
  });

  await assert.rejects(client.get("/categories"), (error: unknown) => error instanceof CatalogApiError && error.status === 500);
  const categories = await client.get<Array<{ slug: string }>>("/categories");
  const cachedCategories = await client.get<Array<{ slug: string }>>("/categories");
  assert.equal(categories[0]?.slug, "creatina");
  assert.equal(cachedCategories[0]?.slug, "creatina");
  assert.equal(calls.filter((call) => call.url === `${catalogApiConfig.baseUrl}/categories`).length, 2);

  await client.get(HOME_LISTING);
  await client.get("/products?sort=best-selling&page=1&limit=12");
  assert.equal(calls.filter((call) => call.url.includes("sort=best-selling")).length, 1);

  await client.get("/products?limit=12&page=1&search=creatina");
  await client.get("/products?search=creatina&limit=12&page=1");
  assert.equal(calls.filter((call) => call.url.includes("search=")).length, 2);

  await client.get("/admin/products?limit=12&page=1", { admin: true });
  await client.get("/admin/products?limit=12&page=1", { admin: true });
  assert.equal(calls.filter((call) => call.url.includes("/admin/")).length, 2);

  await client.get("/checkout/quote");
  await client.get("/checkout/quote");
  assert.equal(calls.filter((call) => call.url.includes("/checkout/")).length, 2);
  assert.ok(calls.every((call) => call.cache === "no-store"));

  const signal = Object.assign(new Error("Synthetic Next request-time rendering signal"), { digest: "DYNAMIC_SERVER_USAGE" });
  const signaling = new FetchCatalogApiClient(async () => { throw signal; });
  await assert.rejects(signaling.get("/products?limit=100&page=1&sort=featured"), (error: unknown) => error === signal);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
