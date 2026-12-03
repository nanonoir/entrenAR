/**
 * Server cache for anonymous public catalog reads.
 *
 * Next.js fetch revalidation serves a stale success while a refresh fails.
 * This store does not: an entry is readable only until its explicit TTL, and
 * a failed origin read is never written. After expiry the next read must
 * reach the API and surface an outage instead of replaying the last success.
 * Origin fetches stay `cache: "no-store"`.
 *
 * The cache runs only when Next.js sets `NEXT_RUNTIME` to `nodejs` or `edge`.
 * The shared adapter therefore stays uncached in the browser and in plain Node.
 *
 * Eligible reads:
 * - `GET /categories` and `GET /brands`
 * - `GET /products/{slug}` and `GET /products/{slug}/related`
 * - `GET /products` with only `page` (1..maxPage), `limit` (allowlist), `sort`,
 *   `offersOnly`, and the route scope: `categorySlug` (optionally with one
 *   `subcategorySlugs` value) or `brandSlug`
 *
 * Slugs make the key space open-ended, so only successful responses are stored
 * (a missing product is a 404; a scoped listing must have results) and the store
 * holds at most `maxEntries`, evicting the oldest.
 * Search, filters, prices, admin, account, checkout, and credentialed requests
 * are never cached.
 */
export const PUBLIC_CATALOG_READ_CACHE_POLICY = {
  collections: ["brands", "categories"],
  limits: [12, 20, 24],
  maxEntries: 1000,
  maxPage: 5,
  sorts: ["best-selling", "featured", "newest", "price-asc", "price-desc"],
  ttlSeconds: 300,
} as const;

const CACHE_KEY_VERSION = "public-catalog-read:v1";
const DEFAULT_LIMIT = 20;
const DEFAULT_PAGE = 1;
const DEFAULT_SORT = "featured";
const LISTING_PARAMS = new Set(["brandSlug", "categorySlug", "limit", "offersOnly", "page", "sort", "subcategorySlugs"]);
const SCOPE_PARAMS = ["brandSlug", "categorySlug", "subcategorySlugs"] as const;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SLUG_LENGTH = 160;
const PRIVATE_ROOTS = new Set([
  "account",
  "admin",
  "auth",
  "cart",
  "checkout",
  "customers",
  "inventory",
  "login",
  "mi-cuenta",
  "orders",
  "payments",
  "quotes",
  "sales",
  "session",
  "users",
]);

const limits = new Set<number>(PUBLIC_CATALOG_READ_CACHE_POLICY.limits);
const sorts = new Set<string>(PUBLIC_CATALOG_READ_CACHE_POLICY.sorts);

export type PublicCatalogCacheSkipReason = "credentials" | "malformed" | "private" | "unbounded";

export type PublicCatalogCacheDecision =
  | { cache: true; key: string; requiresItems?: boolean; ttlSeconds: number }
  | { cache: false; reason: PublicCatalogCacheSkipReason };

type CacheEntry = { body: unknown; expiresAt: number };

const entries = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<unknown>>();

export function publicCatalogReadCacheSize(): number {
  return entries.size;
}

export function clearPublicCatalogReadCache(): void {
  entries.clear();
  inflight.clear();
}

export function decidePublicCatalogReadCache(path: string, headers?: Headers): PublicCatalogCacheDecision {
  if (headers?.has("authorization") || headers?.has("cookie")) return { cache: false, reason: "credentials" };
  const url = parseCatalogPath(path);
  if (!url) return { cache: false, reason: "malformed" };
  const root = url.pathname.split("/").filter(Boolean)[0];
  if (root && PRIVATE_ROOTS.has(root)) return { cache: false, reason: "private" };

  const ttlSeconds = PUBLIC_CATALOG_READ_CACHE_POLICY.ttlSeconds;
  if (url.pathname === "/brands" || url.pathname === "/categories") {
    if ([...url.searchParams.keys()].length > 0) return { cache: false, reason: "unbounded" };
    return { cache: true, key: `${CACHE_KEY_VERSION}|${url.pathname.slice(1)}`, ttlSeconds };
  }

  const detail = /^\/products\/([^/]+)(\/related)?$/.exec(url.pathname);
  if (detail) {
    const [, slug = "", related] = detail;
    if (!isSlug(slug) || [...url.searchParams.keys()].length > 0) return { cache: false, reason: "unbounded" };
    return { cache: true, key: `${CACHE_KEY_VERSION}|${related ? "related" : "product"}|${slug}`, ttlSeconds };
  }

  const listing = url.pathname === "/products" ? normalizeListing(url.searchParams) : null;
  if (!listing) return { cache: false, reason: "unbounded" };
  return {
    cache: true,
    key: `${CACHE_KEY_VERSION}|products|${listing.key}`,
    ...(listing.scoped ? { requiresItems: true } : {}),
    ttlSeconds,
  };
}

export function readPublicCatalogJson<T>({
  headers,
  load,
  now = Date.now,
  path,
}: {
  headers?: Headers;
  load: () => Promise<T>;
  now?: () => number;
  path: string;
}): Promise<T> {
  if (!publicCatalogReadCacheEnabled()) return load();
  const decision = decidePublicCatalogReadCache(path, headers);
  if (!decision.cache) return load();

  const current = now();
  const hit = entries.get(decision.key);
  if (hit && hit.expiresAt > current) return Promise.resolve(cloneBody<T>(hit.body));
  if (hit) entries.delete(decision.key);

  const pending = inflight.get(decision.key);
  if (pending) return pending.then((body) => cloneBody<T>(body));

  const promise = load().then((body) => {
    if (decision.requiresItems && !hasItems(body)) return body;
    try {
      const stored = cloneBody<T>(body);
      storeEntry(decision.key, { body: stored, expiresAt: now() + decision.ttlSeconds * 1000 });
      return stored;
    } catch {
      return body;
    }
  }).finally(() => {
    inflight.delete(decision.key);
  });
  inflight.set(decision.key, promise);
  return promise.then((body) => cloneBody<T>(body));
}

function storeEntry(key: string, entry: CacheEntry): void {
  entries.delete(key);
  while (entries.size >= PUBLIC_CATALOG_READ_CACHE_POLICY.maxEntries) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
  entries.set(key, entry);
}

function hasItems(body: unknown): boolean {
  return typeof body === "object" && body !== null && "total" in body && typeof body.total === "number" && body.total > 0;
}

function isSlug(value: string): boolean {
  return value.length <= MAX_SLUG_LENGTH && SLUG.test(value);
}

function publicCatalogReadCacheEnabled(): boolean {
  return process.env.NEXT_RUNTIME === "nodejs" || process.env.NEXT_RUNTIME === "edge";
}

function parseCatalogPath(path: string): URL | null {
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  let url: URL;
  try {
    url = new URL(path, "http://catalog.invalid");
  } catch {
    return null;
  }
  if (url.origin !== "http://catalog.invalid" || url.username || url.password || url.hash) return null;
  if (url.pathname !== path.split("?")[0]) return null;
  return url;
}

function normalizeListing(params: URLSearchParams): { key: string; scoped: boolean } | null {
  const values = new Map<string, string>();
  for (const [key, value] of params) {
    if (!LISTING_PARAMS.has(key) || values.has(key)) return null;
    values.set(key, value);
  }

  const page = boundedInteger(values.get("page"), PUBLIC_CATALOG_READ_CACHE_POLICY.maxPage, DEFAULT_PAGE);
  const limit = boundedInteger(values.get("limit"), 100, DEFAULT_LIMIT);
  const sort = values.get("sort") ?? DEFAULT_SORT;
  const offers = values.get("offersOnly");
  if (page === null || limit === null || !limits.has(limit) || !sorts.has(sort)) return null;
  if (offers !== undefined && offers !== "true" && offers !== "false") return null;
  const scope = SCOPE_PARAMS.flatMap((name) => {
    const value = values.get(name);
    return value === undefined ? [] : [{ name, value }];
  });
  if (scope.some(({ value }) => !isSlug(value))) return null;
  if (values.has("brandSlug") && values.has("categorySlug")) return null;
  if (values.has("subcategorySlugs") && !values.has("categorySlug")) return null;
  const scopeKey = scope.map(({ name, value }) => `|${name}=${value}`).join("");
  return {
    key: `limit=${limit}|offers=${offers === "true" ? 1 : 0}|page=${page}|sort=${sort}${scopeKey}`,
    scoped: scope.length > 0,
  };
}

function boundedInteger(value: string | undefined, max: number, fallback: number): number | null {
  if (value === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) return null;
  return parsed;
}

function cloneBody<T>(body: unknown): T {
  return structuredClone(body) as T;
}
