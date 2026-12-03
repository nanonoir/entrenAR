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
 * Eligible keys are finite:
 * - `GET /categories`
 * - `GET /brands`
 * - `GET /products` with only `page` (1..maxPage), `limit` (allowlist),
 *   `sort` (the public sort enum), and `offersOnly`
 *
 * Cardinality = collections + maxPage * limits * sorts * 2 offer states.
 * Search, taxonomy slugs, prices, product slugs, admin, account, checkout,
 * and credentialed requests are skipped because they are private or their
 * normalized key space is not bounded.
 */
export const PUBLIC_CATALOG_READ_CACHE_POLICY = {
  collections: ["brands", "categories"],
  limits: [12, 20, 24],
  maxPage: 5,
  sorts: ["best-selling", "featured", "newest", "price-asc", "price-desc"],
  ttlSeconds: 60,
} as const;

const CACHE_KEY_VERSION = "public-catalog-read:v1";
const DEFAULT_LIMIT = 20;
const DEFAULT_PAGE = 1;
const DEFAULT_SORT = "featured";
const LISTING_PARAMS = new Set(["limit", "offersOnly", "page", "sort"]);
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
  | { cache: true; key: string; ttlSeconds: number }
  | { cache: false; reason: PublicCatalogCacheSkipReason };

type CacheEntry = { body: unknown; expiresAt: number };

const entries = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<unknown>>();

export function publicCatalogReadCacheCardinality(): number {
  const { collections, limits: pageSizes, maxPage, sorts: sortValues } = PUBLIC_CATALOG_READ_CACHE_POLICY;
  return collections.length + maxPage * pageSizes.length * sortValues.length * 2;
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

  const listing = url.pathname === "/products" ? normalizeListing(url.searchParams) : null;
  if (!listing) return { cache: false, reason: "unbounded" };
  return { cache: true, key: `${CACHE_KEY_VERSION}|products|${listing}`, ttlSeconds };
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
    try {
      const stored = cloneBody<T>(body);
      entries.set(decision.key, { body: stored, expiresAt: now() + decision.ttlSeconds * 1000 });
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

function normalizeListing(params: URLSearchParams): string | null {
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
  return `limit=${limit}|offers=${offers === "true" ? 1 : 0}|page=${page}|sort=${sort}`;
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
