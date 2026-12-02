import { Client } from "pg";

import { canonicalJson, validateCatalogBundle, type CatalogBundle } from "./catalog-migration";
import { bundleSchema } from "./catalog-migration.schemas";
import { assertProtectedStage, parseStageUrl, stageTlsOptions, type ProtectedStageIdentity, type StageQueryClient } from "./catalog-stage.guard";

const TABLES = ["Category", "Product", "ProductImage", "ProductVariant", "ProductCategory", "CatalogSettings"] as const;

function money(value: string | number): string;
function money(value: string | number | null | undefined): string | null;
function money(value: string | number | null | undefined): string | null {
  if (value == null) return null;
  const [whole, fraction = ""] = String(value).split(".");
  return `${BigInt(whole!)}.${fraction.padEnd(2, "0")}`;
}

function acceptedBundle(input: unknown): CatalogBundle {
  const problems = validateCatalogBundle(input);
  if (problems.length) throw new Error(`Bundle rejected:\n- ${problems.join("\n- ")}`);
  const bundle = bundleSchema.parse(input);
  // Media stays disabled for loading until separate evidence is accepted.
  const hasMedia = bundle.media.included
    || bundle.categories.some((c) => c.imageUrl != null)
    || bundle.products.some((p) => p.images.length > 0 || p.variants.some((v) => v.primaryImageId != null));
  if (hasMedia) throw new Error("Bundle rejected: media loading is disabled.");
  return bundle;
}

async function writeBundle(client: StageQueryClient, bundle: CatalogBundle): Promise<void> {
  const run = (sql: string, values: unknown[]) => client.query(sql, values);
  if (bundle.settings) {
    await run(
      `INSERT INTO "CatalogSettings" ("id","persistOrder","showOutOfStockAtEnd","updatedAt") VALUES ('singleton',$1,$2,now())`,
      [bundle.settings.persistOrder, bundle.settings.showOutOfStockAtEnd],
    );
  }
  // Bundle order already guarantees parents precede children.
  for (const c of bundle.categories) {
    await run(
      `INSERT INTO "Category" ("id","name","slug","description","seoTitle","seoDescription","visibility","sortOrder","parentId","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7,'VISIBLE')::"CatalogVisibility",$8,$9,now())`,
      [c.id, c.name, c.slug, c.description ?? null, c.seoTitle ?? null, c.seoDescription ?? null, c.visibility ?? null, c.sortOrder ?? 0, c.parentId ?? null],
    );
  }
  for (const p of bundle.products) {
    await run(
      `INSERT INTO "Product" ("id","slug","publicSlug","name","brand","description","shortDescription","price","compareAtPrice","promotionalPrice",
         "tags","highlightSections","subcategorySlugs","variantProperties","seoTitle","seoDescription","shippingRequired","missingLogistics",
         "weightGrams","heightCm","widthCm","lengthCm","manualOrder","visibility","isFeatured","isBestSeller","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16,$17,$18,$19,$20,$21,$22,$23,
         COALESCE($24,'VISIBLE')::"CatalogVisibility",$25,$26,now())`,
      [
        p.id, p.slug, p.publicSlug, p.name, p.brand ?? null, p.description ?? null, p.shortDescription ?? null,
         money(p.price), money(p.compareAtPrice), money(p.promotionalPrice),
        JSON.stringify(p.tags ?? []), JSON.stringify(p.highlightSections ?? []), JSON.stringify(p.subcategorySlugs ?? []),
        JSON.stringify(p.variantProperties ?? []), p.seoTitle ?? null, p.seoDescription ?? null,
        p.shippingRequired ?? true, p.missingLogistics ?? false,
        p.weightGrams ?? null, p.heightCm ?? null, p.widthCm ?? null, p.lengthCm ?? null,
        p.manualOrder ?? 0, p.visibility ?? null, p.isFeatured ?? false, p.isBestSeller ?? false,
      ],
    );
  }
  // ProductImage rows are intentionally never written (media disabled).
  for (const p of bundle.products) {
    for (const v of p.variants) {
      await run(
        `INSERT INTO "ProductVariant" ("id","productId","sku","name","attributes","stockMode","quantity","updatedAt")
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::"StockMode",$7,now())`,
        [v.id, p.id, v.sku, v.name, JSON.stringify(v.attributes ?? {}), v.stockMode, v.quantity ?? null],
      );
    }
  }
  for (const p of bundle.products) {
    for (const categoryId of p.categoryIds) {
      await run(`INSERT INTO "ProductCategory" ("productId","categoryId") VALUES ($1,$2)`, [p.id, categoryId]);
    }
  }
}

async function assertEmptyDestination(client: StageQueryClient): Promise<void> {
  // Stable key ("ENTE", "CAT1"): serializes this loader without UPDATE/DELETE/TRUNCATE.
  // Other writers do not honor this lock.
  const lock = (await client.query("SELECT pg_try_advisory_xact_lock(1162761285, 1128354865) AS locked")).rows[0];
  if (lock?.locked !== true) throw new Error("Another staging catalog load holds the lock.");
  for (const table of TABLES) {
    const row = (await client.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0];
    if (!row || row.n !== 0) throw new Error(`Destination is not empty: ${table}.`);
  }
}

function expectedState(bundle: CatalogBundle) {
  return {
    settings: bundle.settings ? [{ id: "singleton", ...bundle.settings }] : [],
    categories: bundle.categories.map((c) => ({
      id: c.id, name: c.name, slug: c.slug, description: c.description ?? null,
      seoTitle: c.seoTitle ?? null, seoDescription: c.seoDescription ?? null,
      visibility: c.visibility ?? "VISIBLE", sortOrder: c.sortOrder ?? 0,
      parentId: c.parentId ?? null, imageUrl: null,
    })),
    products: bundle.products.map((p) => ({
      id: p.id, slug: p.slug, publicSlug: p.publicSlug, name: p.name, brand: p.brand ?? null,
      description: p.description ?? null, shortDescription: p.shortDescription ?? null,
      price: money(p.price), compareAtPrice: money(p.compareAtPrice), promotionalPrice: money(p.promotionalPrice),
      tags: p.tags ?? [], highlightSections: p.highlightSections ?? [], subcategorySlugs: p.subcategorySlugs ?? [],
      variantProperties: p.variantProperties ?? [], seoTitle: p.seoTitle ?? null, seoDescription: p.seoDescription ?? null,
      shippingRequired: p.shippingRequired ?? true, missingLogistics: p.missingLogistics ?? false,
      weightGrams: p.weightGrams ?? null, heightCm: p.heightCm ?? null, widthCm: p.widthCm ?? null, lengthCm: p.lengthCm ?? null,
      manualOrder: p.manualOrder ?? 0, visibility: p.visibility ?? "VISIBLE",
      isFeatured: p.isFeatured ?? false, isBestSeller: p.isBestSeller ?? false,
    })),
    variants: bundle.products.flatMap((p) => p.variants.map((v) => ({
      id: v.id, productId: p.id, sku: v.sku, name: v.name, attributes: v.attributes ?? {},
      stockMode: v.stockMode, quantity: v.quantity ?? null, primaryImageId: null,
    }))),
    links: bundle.products.flatMap((p) => p.categoryIds.map((categoryId) => ({ productId: p.id, categoryId }))),
    images: 0,
  };
}

/** Reads the destination back inside the transaction and returns differences from the bundle. */
async function reconcileDestination(client: StageQueryClient, bundle: CatalogBundle): Promise<string[]> {
  const rows = async (sql: string) => (await client.query(sql)).rows;
  const actual = {
    settings: await rows(`SELECT "id","persistOrder","showOutOfStockAtEnd" FROM "CatalogSettings"`),
    categories: await rows(`SELECT "id","name","slug","description","seoTitle","seoDescription",
                                   "visibility"::text AS "visibility","sortOrder","parentId","imageUrl" FROM "Category"`),
    products: await rows(`SELECT "id","slug","publicSlug","name","brand","description","shortDescription",
                                 "price"::text AS "price","compareAtPrice"::text AS "compareAtPrice","promotionalPrice"::text AS "promotionalPrice",
                                 "tags","highlightSections","subcategorySlugs","variantProperties","seoTitle","seoDescription",
                                 "shippingRequired","missingLogistics","weightGrams","heightCm","widthCm","lengthCm","manualOrder",
                                 "visibility"::text AS "visibility","isFeatured","isBestSeller" FROM "Product"`),
    variants: await rows(`SELECT "id","productId","sku","name","attributes","stockMode"::text AS "stockMode",
                                 "quantity","primaryImageId" FROM "ProductVariant"`),
    links: await rows(`SELECT "productId","categoryId" FROM "ProductCategory"`),
    images: (await rows(`SELECT count(*)::int AS n FROM "ProductImage"`))[0]?.n ?? -1,
  };
  const expected = expectedState(bundle);
  // Compare every row regardless of SQL return order or JSONB object key order.
  const canonical = (value: unknown) => canonicalJson(Array.isArray(value) ? value.map(canonicalJson).sort() : value);
  return (Object.keys(expected) as Array<keyof typeof expected>)
    .filter((key) => canonical(actual[key]) !== canonical(expected[key]))
    .map((key) => `Reconciliation mismatch: ${key}.`);
}

export interface StageLoadResult {
  counts: CatalogBundle["counts"];
}

/**
 * Loads a validated, media-free bundle into an empty protected staging database.
 * One transaction: guard -> emptiness gate -> ordered writes -> read-back reconciliation -> commit.
 * The loader owns its verified TLS connection; no external client may perform writes.
 * Operator precondition: use an isolated staging database with a read-only marker and
 * grant the loader SELECT on the six catalog tables and INSERT on the five it writes.
 * Stop apps, jobs, migrations and manual writers, and drain in-flight writes before
 * loading. Keep them disabled until the transaction ends; the lock only coordinates loaders.
 */
export async function loadCatalogBundleToStage(
  identity: ProtectedStageIdentity,
  url: string,
  ca: string,
  input: unknown,
): Promise<StageLoadResult> {
  const bundle = acceptedBundle(input);
  const { host, port, database, role, password } = parseStageUrl(url, identity);
  // Snapshot the verified policy before yielding, including the independently supplied marker.
  const verifiedIdentity = { host, port, database, role, marker: identity.marker };
  const client = new Client({
    host, port, database, user: role, password,
    ssl: stageTlsOptions(host, ca),
    options: "-c search_path=pg_catalog,public,pg_temp",
    connectionTimeoutMillis: 10_000,
  });
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE");
    try {
      await assertProtectedStage(client, verifiedIdentity);
      await assertEmptyDestination(client);
      await writeBundle(client, bundle);
      const diffs = await reconcileDestination(client, bundle);
      if (diffs.length) throw new Error(`Staging reconciliation failed:\n- ${diffs.join("\n- ")}`);
      await client.query("COMMIT");
      return { counts: bundle.counts };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}
