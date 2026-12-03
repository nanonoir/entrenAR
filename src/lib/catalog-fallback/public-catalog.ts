import "server-only";

import rawSnapshot from "./public-catalog.snapshot.json";

export const PUBLIC_CATALOG_FALLBACK_RUN_ID = "run-20261203042356691-237d24f2";
export const PUBLIC_CATALOG_FALLBACK_PAGE_SIZE = 24;
export const PUBLIC_CATALOG_FALLBACK_PATH = "/catalogo-respaldo";

const QUERY_MAX_LENGTH = 80;
const PAGE_MAX = 10_000;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface FallbackCategory {
  slug: string;
  name: string;
}

export interface FallbackProduct {
  slug: string;
  name: string;
  brand: string;
  price: number;
  compareAtPrice?: number;
  categorySlugs: readonly string[];
  categories: readonly FallbackCategory[];
  imageKey: string;
  imageAlt: string;
  imageUrl: string | null;
}

export interface FallbackListing {
  available: boolean;
  items: readonly FallbackProduct[];
  page: number;
  pageCount: number;
  total: number;
  query: string;
  category: string;
  categoryInvalid: boolean;
  categories: readonly FallbackCategory[];
}

interface SnapshotProduct {
  slug: string;
  name: string;
  brand: string;
  price: number;
  compareAtPrice?: number;
  categorySlugs: readonly string[];
}

interface PublicSnapshot {
  categories: readonly FallbackCategory[];
  products: readonly SnapshotProduct[];
}

let cachedSnapshot: PublicSnapshot | null | undefined;

export function listFallbackProducts(input: {
  query?: string | string[];
  category?: string | string[];
  page?: string | string[];
} = {}): FallbackListing {
  const snapshot = loadSnapshot();
  if (!snapshot) {
    return {
      available: false,
      items: [],
      page: 1,
      pageCount: 0,
      total: 0,
      query: normalizeQuery(input.query),
      category: "",
      categoryInvalid: false,
      categories: [],
    };
  }

  const query = normalizeQuery(input.query);
  const requestedCategory = firstParam(input.category).trim();
  const categoryInvalid = requestedCategory.length > 0 && !snapshot.categories.some((category) => category.slug === requestedCategory);
  const category = categoryInvalid ? "" : requestedCategory;
  const foldedQuery = fold(query);
  const matched = snapshot.products.filter((product) => {
    if (category && !product.categorySlugs.includes(category)) return false;
    if (!foldedQuery) return true;
    return fold(`${product.name} ${product.brand}`).includes(foldedQuery);
  });
  const total = categoryInvalid ? 0 : matched.length;
  const pageCount = total === 0 ? 0 : Math.ceil(total / PUBLIC_CATALOG_FALLBACK_PAGE_SIZE);
  const requestedPage = readPage(input.page);
  const page = pageCount === 0 ? 1 : Math.min(requestedPage, pageCount);
  const start = (page - 1) * PUBLIC_CATALOG_FALLBACK_PAGE_SIZE;
  const items = categoryInvalid ? [] : matched.slice(start, start + PUBLIC_CATALOG_FALLBACK_PAGE_SIZE).map((product) => toProduct(product, snapshot.categories));

  return {
    available: true,
    items,
    page,
    pageCount,
    total,
    query,
    category,
    categoryInvalid,
    categories: snapshot.categories,
  };
}

export function getFallbackProduct(slug: string): FallbackProduct | null {
  if (!SLUG_PATTERN.test(slug)) return null;
  const snapshot = loadSnapshot();
  const product = snapshot?.products.find((entry) => entry.slug === slug);
  if (!snapshot || !product) return null;
  return toProduct(product, snapshot.categories);
}

export function fallbackCatalogHref(input: { page?: number; query?: string; category?: string } = {}): string {
  const params = new URLSearchParams();
  if (input.query) params.set("q", input.query);
  if (input.category) params.set("categoria", input.category);
  if (input.page && input.page > 1) params.set("page", String(input.page));
  const query = params.toString();
  return query ? `${PUBLIC_CATALOG_FALLBACK_PATH}?${query}` : PUBLIC_CATALOG_FALLBACK_PATH;
}

export function fallbackProductPath(slug: string): string {
  return `${PUBLIC_CATALOG_FALLBACK_PATH}/${slug}`;
}

function loadSnapshot(): PublicSnapshot | null {
  if (typeof window !== "undefined") {
    throw new Error("Public catalog fallback is server-only.");
  }
  if (cachedSnapshot !== undefined) return cachedSnapshot;
  cachedSnapshot = parseSnapshot(rawSnapshot);
  return cachedSnapshot;
}

function parseSnapshot(value: unknown): PublicSnapshot | null {
  if (!isRecord(value)) return null;
  if (!hasExactKeys(value, ["runId", "categories", "products"])) return null;
  if (value.runId !== PUBLIC_CATALOG_FALLBACK_RUN_ID) return null;
  if (!Array.isArray(value.categories) || !Array.isArray(value.products)) return null;

  const categories: FallbackCategory[] = [];
  const categorySlugs = new Set<string>();
  for (const category of value.categories) {
    if (!isRecord(category) || !hasExactKeys(category, ["slug", "name"])) return null;
    if (typeof category.slug !== "string" || !SLUG_PATTERN.test(category.slug)) return null;
    if (typeof category.name !== "string" || category.name.length === 0 || category.name.length > 80) return null;
    if (categorySlugs.has(category.slug)) return null;
    categorySlugs.add(category.slug);
    categories.push({ slug: category.slug, name: category.name });
  }

  const products: SnapshotProduct[] = [];
  const productSlugs = new Set<string>();
  for (const product of value.products) {
    const parsed = parseProduct(product, categorySlugs);
    if (!parsed || productSlugs.has(parsed.slug)) return null;
    productSlugs.add(parsed.slug);
    products.push(parsed);
  }

  return { categories, products };
}

function parseProduct(value: unknown, categorySlugs: ReadonlySet<string>): SnapshotProduct | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  const allowed = new Set(["slug", "name", "brand", "price", "categorySlugs", "compareAtPrice"]);
  if (keys.some((key) => !allowed.has(key)) || !keys.includes("slug")) return null;
  if (typeof value.slug !== "string" || !SLUG_PATTERN.test(value.slug)) return null;
  if (typeof value.name !== "string" || value.name.length === 0 || value.name.length > 180) return null;
  if (typeof value.brand !== "string" || value.brand.length > 80) return null;
  if (!isMoney(value.price)) return null;
  if (!Array.isArray(value.categorySlugs) || value.categorySlugs.length === 0) return null;
  const productCategorySlugs = value.categorySlugs.filter((slug): slug is string => typeof slug === "string");
  if (productCategorySlugs.length !== value.categorySlugs.length || productCategorySlugs.some((slug) => !categorySlugs.has(slug))) return null;

  const product: SnapshotProduct = {
    slug: value.slug,
    name: value.name,
    brand: value.brand,
    price: value.price,
    categorySlugs: productCategorySlugs,
  };
  if ("compareAtPrice" in value) {
    if (!isMoney(value.compareAtPrice) || value.compareAtPrice <= value.price) return null;
    product.compareAtPrice = value.compareAtPrice;
  }
  return product;
}

function toProduct(product: SnapshotProduct, categories: readonly FallbackCategory[]): FallbackProduct {
  const bySlug = new Map(categories.map((category) => [category.slug, category]));
  return {
    slug: product.slug,
    name: product.name,
    brand: product.brand,
    price: product.price,
    ...(product.compareAtPrice !== undefined ? { compareAtPrice: product.compareAtPrice } : {}),
    categorySlugs: product.categorySlugs,
    categories: product.categorySlugs.flatMap((slug) => {
      const category = bySlug.get(slug);
      return category ? [category] : [];
    }),
    imageKey: `products/${product.slug}/1.webp`,
    imageAlt: product.name,
    imageUrl: publicImageUrl(`products/${product.slug}/1.webp`),
  };
}

function publicImageUrl(imageKey: string): string | null {
  const base = process.env.ASSETS_BASE_URL;
  if (!base || imageKey.includes("..") || imageKey.includes("\\")) return null;
  try {
    const url = new URL(base);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    const path = url.pathname.replace(/\/$/, "");
    return `${url.origin}${path}/${imageKey}`;
  } catch {
    return null;
  }
}

function normalizeQuery(value: string | string[] | undefined): string {
  return firstParam(value).replace(/\s+/g, " ").trim().slice(0, QUERY_MAX_LENGTH);
}

function readPage(value: string | string[] | undefined): number {
  const raw = firstParam(value).trim();
  if (!raw) return 1;
  if (!/^\d+$/.test(raw)) return 1;
  const page = Number(raw);
  if (!Number.isSafeInteger(page) || page < 1) return 1;
  return Math.min(page, PAGE_MAX);
}

function firstParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

function fold(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("es");
}

function isMoney(value: unknown): value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10_000_000) return false;
  const cents = Math.round(value * 100);
  return Math.abs(value - cents / 100) < 0.001;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}
