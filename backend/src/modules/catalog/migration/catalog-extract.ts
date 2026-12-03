import { writeFileSync } from "node:fs";

import { sanitizeDescription } from "../description-sanitizer";
import { exportCatalogBundle, type CatalogBundle } from "./catalog-migration";

/** Minimal surface of a `pg` client, so tests can inject a mock or an ephemeral database. */
export interface CatalogExtractClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

// Explicit column allowlists. Never `SELECT *`: operational columns (legacySourceId, salesCount,
// googleShoppingCategory, timestamps) and anything added to the tables later stay out by default.
// Media columns (imageUrl, primaryImageId, ProductImage) are intentionally absent.
const SETTINGS_SQL = `SELECT "persistOrder", "showOutOfStockAtEnd" FROM "CatalogSettings" WHERE "id" = 'singleton'`;
const CATEGORIES_SQL = `SELECT "id", "name", "slug", "description", "seoTitle", "seoDescription",
  "visibility"::text AS "visibility", "sortOrder", "parentId" FROM "Category" ORDER BY "id"`;
const PRODUCTS_SQL = `SELECT "id", "slug", "publicSlug", "name", "brand", "description", "shortDescription",
  "price"::text AS "price", "compareAtPrice"::text AS "compareAtPrice", "promotionalPrice"::text AS "promotionalPrice",
  "tags", "highlightSections", "subcategorySlugs", "variantProperties", "seoTitle", "seoDescription",
  "shippingRequired", "missingLogistics", "weightGrams", "heightCm", "widthCm", "lengthCm", "manualOrder",
  "visibility"::text AS "visibility", "isFeatured", "isBestSeller" FROM "Product" ORDER BY "id"`;
const VARIANTS_SQL = `SELECT "id", "productId", "sku", "name", "attributes", "stockMode"::text AS "stockMode", "quantity"
  FROM "ProductVariant" ORDER BY "productId", "id"`;
const LINKS_SQL = `SELECT "productId", "categoryId" FROM "ProductCategory" ORDER BY "productId", "categoryId"`;

export { sanitizeDescription };

function cleanText(value: unknown): unknown {
  // Plain-text fields pass through untouched so `&` is not turned into an entity.
  return typeof value === "string" && value.includes("<") ? sanitizeDescription(value) : value;
}

function withDescriptions<T extends Record<string, unknown>>(row: T, keys: string[]): T {
  const copy: Record<string, unknown> = { ...row };
  for (const key of keys) copy[key] = cleanText(copy[key]);
  return copy as T;
}

export interface CatalogSnapshot {
  settings: Record<string, unknown> | null;
  categories: Record<string, unknown>[];
  products: Record<string, unknown>[];
}

/**
 * Reads the catalog inside a REPEATABLE READ READ ONLY transaction (opened before any query) so all
 * tables come from one consistent snapshot and nothing can be written. Always ends the transaction.
 * The returned snapshot has no media; it is not a raw dump.
 */
export async function extractCatalogSnapshot(client: CatalogExtractClient): Promise<CatalogSnapshot> {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const settings = (await client.query(SETTINGS_SQL)).rows[0] ?? null;
    const categories = (await client.query(CATEGORIES_SQL)).rows;
    const products = (await client.query(PRODUCTS_SQL)).rows;
    const variants = (await client.query(VARIANTS_SQL)).rows;
    const links = (await client.query(LINKS_SQL)).rows;
    await client.query("COMMIT");

    const variantsByProduct = new Map<string, Record<string, unknown>[]>();
    for (const { productId, ...variant } of variants) {
      const list = variantsByProduct.get(String(productId)) ?? [];
      list.push(variant);
      variantsByProduct.set(String(productId), list);
    }
    const categoriesByProduct = new Map<string, string[]>();
    for (const { productId, categoryId } of links) {
      const list = categoriesByProduct.get(String(productId)) ?? [];
      list.push(String(categoryId));
      categoriesByProduct.set(String(productId), list);
    }
    return {
      settings,
      categories: categories.map((row) => withDescriptions(row, ["description"])),
      products: products.map((row) => ({
        ...withDescriptions(row, ["description", "shortDescription"]),
        categoryIds: categoriesByProduct.get(String(row["id"])) ?? [],
        variants: variantsByProduct.get(String(row["id"])) ?? [],
        // Media is never read; the export projection requires the key and then discards it.
        images: [],
      })),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/** Extracts and validates a media-free sanitized bundle. */
export async function extractCatalogBundle(client: CatalogExtractClient): Promise<CatalogBundle> {
  return exportCatalogBundle(await extractCatalogSnapshot(client));
}

/** Never overwrites: fails if the output already exists. */
export function writeBundleFile(path: string, bundle: CatalogBundle): void {
  writeFileSync(path, `${JSON.stringify(bundle, null, 2)}\n`, { flag: "wx" });
}

export interface ExtractDeps {
  connect(connectionString: string): Promise<CatalogExtractClient & { end(): Promise<void> }>;
  write(path: string, bundle: CatalogBundle): void;
}

/**
 * The connection string must come from an explicitly named environment variable. There is no
 * DATABASE_URL (or any other) fallback, and the string is never printed.
 */
export async function runCatalogExtract(
  args: { connectionEnv?: string; out?: string },
  env: Record<string, string | undefined>,
  deps: ExtractDeps,
): Promise<CatalogBundle["counts"]> {
  if (!args.connectionEnv || !args.out) {
    throw new Error("Usage: --connection-env <ENV_VAR_NAME> --out <bundle.json>");
  }
  const connectionString = env[args.connectionEnv];
  if (!connectionString) throw new Error("The named connection environment variable is not set.");
  const client = await deps.connect(connectionString);
  try {
    const bundle = await extractCatalogBundle(client);
    deps.write(args.out, bundle);
    return bundle.counts;
  } finally {
    await client.end().catch(() => undefined);
  }
}
