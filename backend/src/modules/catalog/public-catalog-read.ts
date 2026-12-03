import { Prisma } from "../../generated/prisma/client";
import { slugify, type PublicProductListQuery } from "./catalog.schemas";
import {
  contributedSubcategorySlugs,
  publicRouteCategoryIds,
  subcategoryFacetVisible,
  type PublicListingFacet,
  type PublicListingMetadata,
  type PublicProductPageOracle,
} from "./public-listing";
import type { PublicCatalogCategory } from "./catalog.mapper";

export interface PublicCatalogSql {
  $queryRaw<T>(query: Prisma.Sql): Promise<T>;
}

interface BrandMatch {
  brands: string[];
  includeNull: boolean;
}

interface BrandAggregateRow {
  brand: string | null;
  count: number;
  firstId: string;
}

interface CountRow {
  total: number;
}

interface IdRow {
  id: string;
}

interface PriceBoundRow {
  maxPrice: unknown;
  minPrice: unknown;
}

interface FacetCountRow {
  count: number;
  label?: string;
  slug: string;
}

const EMPTY_METADATA: PublicListingMetadata = {
  facets: { brands: [], categories: [], subcategories: [] },
  priceBounds: { min: 0, max: 0 },
};

/**
 * Bounded public listing read.
 * Facets and price bounds cover the route scope (category and route brand) before facet filters.
 * Brand labels for one slug follow the product with the smallest id, because the previous full read had no order.
 */
export async function readPublicProductPage(
  db: PublicCatalogSql,
  categories: readonly PublicCatalogCategory[],
  query: PublicProductListQuery,
): Promise<PublicProductPageOracle> {
  const categoryIds = publicRouteCategoryIds(categories, query.categorySlug);
  if (!categoryIds || categoryIds.length === 0) return { ids: [], metadata: EMPTY_METADATA, total: 0 };

  const filterSlugs = new Set([...(query.brandSlug ? [query.brandSlug] : []), ...(query.brandSlugs ?? [])]);
  const distinctBrands = query.brandSlug || filterSlugs.size > 0 ? await listDistinctBrands(db, categoryIds) : [];
  const scopeBrand = query.brandSlug ? matchBrandStrings(distinctBrands, new Set([query.brandSlug])) : null;
  if (scopeBrand && !brandMatchSelects(scopeBrand)) return { ids: [], metadata: EMPTY_METADATA, total: 0 };
  const filterBrand = filterSlugs.size > 0 ? matchBrandStrings(distinctBrands, filterSlugs) : null;

  // The snapshot uses a single connection; do not queue concurrent queries on it.
  const bounds = await priceBounds(db, categoryIds, scopeBrand);
  const brandRows = await brandAggregates(db, categoryIds, scopeBrand);
  const categoryRows = await categoryFacets(db, categoryIds, scopeBrand, categories.map(({ id }) => id));
  const canonicalRows = await canonicalSubcategoryFacets(db, categoryIds, scopeBrand, categories, query.categorySlug);
  const legacyRows = await legacySubcategoryFacets(db, categoryIds, scopeBrand, categories);
  const countRows = await filteredCount(db, categoryIds, scopeBrand, categories, query, filterBrand);
  const idRows = await filteredIds(db, categoryIds, scopeBrand, categories, query, filterBrand);

  return {
    ids: idRows.map((row) => row.id),
    metadata: {
      facets: {
        brands: brandFacets(brandRows),
        categories: sortFacets(categoryRows.map((row) => ({ count: numberValue(row.count), label: row.label ?? row.slug, slug: row.slug }))),
        subcategories: subcategoryFacets(canonicalRows, legacyRows, categories, query.categorySlug),
      },
      priceBounds: toPriceBounds(bounds),
    },
    total: numberValue(countRows[0]?.total ?? 0),
  };
}

export const PUBLIC_RELATED_LIMIT = 4;

export interface PublicRelatedSource {
  brand: string | null;
  categoryIds: readonly string[];
  id: string;
}

/**
 * Ids of available related products in one bounded query, without facets or counts.
 * Products sharing a category (or its descendants) come first, then the same brand; best sellers first.
 */
export async function readPublicRelatedIds(
  db: PublicCatalogSql,
  categories: readonly PublicCatalogCategory[],
  source: PublicRelatedSource,
): Promise<string[]> {
  const publicIds = categories.map(({ id }) => id);
  if (publicIds.length === 0) return [];
  const relatedIds = [...new Set(categories
    .filter((category) => source.categoryIds.includes(category.id))
    .flatMap((category) => publicRouteCategoryIds(categories, category.slug) ?? []))];
  const sameCategory = relatedIds.length === 0
    ? Prisma.sql`FALSE`
    : Prisma.sql`EXISTS (
        SELECT 1 FROM "ProductCategory" related_category
        WHERE related_category."productId" = p."id"
          AND related_category."categoryId" IN (${Prisma.join(relatedIds)})
      )`;
  const sameBrand = source.brand === null
    ? Prisma.sql`p."brand" IS NULL`
    : Prisma.sql`lower(p."brand") = lower(${source.brand})`;
  const rows = await db.$queryRaw<IdRow[]>(Prisma.sql`
    SELECT p."id" AS id
    FROM "Product" p
    WHERE ${scopeSql(publicIds, null)}
      AND p."id" <> ${source.id}
      AND ${availableSql()}
      AND (${sameCategory} OR ${sameBrand})
    ORDER BY ${sameCategory} DESC, p."isBestSeller" DESC, p."salesCount" DESC, p."id" ASC
    LIMIT ${PUBLIC_RELATED_LIMIT}
  `);
  return rows.map((row) => row.id);
}

export async function readPublicBrandDirectory(
  db: PublicCatalogSql,
  categories: readonly PublicCatalogCategory[],
): Promise<PublicListingFacet[]> {
  const categoryIds = categories.map(({ id }) => id);
  if (categoryIds.length === 0) return [];
  return brandFacets(await brandAggregates(db, categoryIds, null));
}

function listDistinctBrands(db: PublicCatalogSql, categoryIds: readonly string[]): Promise<Array<{ brand: string | null }>> {
  return db.$queryRaw(Prisma.sql`
    SELECT DISTINCT p."brand" AS brand
    FROM "Product" p
    WHERE ${scopeSql(categoryIds, null)}
  `);
}

function priceBounds(db: PublicCatalogSql, categoryIds: readonly string[], brand: BrandMatch | null): Promise<PriceBoundRow[]> {
  return db.$queryRaw(Prisma.sql`
    SELECT MIN(p."price") AS "minPrice", MAX(p."price") AS "maxPrice"
    FROM "Product" p
    WHERE ${scopeSql(categoryIds, brand)}
  `);
}

function brandAggregates(
  db: PublicCatalogSql,
  categoryIds: readonly string[],
  brand: BrandMatch | null,
): Promise<BrandAggregateRow[]> {
  return db.$queryRaw(Prisma.sql`
    SELECT p."brand" AS brand, COUNT(*)::int AS count, MIN(p."id") AS "firstId"
    FROM "Product" p
    WHERE ${scopeSql(categoryIds, brand)}
    GROUP BY p."brand"
  `);
}

function categoryFacets(
  db: PublicCatalogSql,
  categoryIds: readonly string[],
  brand: BrandMatch | null,
  publicCategoryIds: readonly string[],
): Promise<Array<FacetCountRow & { label: string }>> {
  return db.$queryRaw(Prisma.sql`
    SELECT c."slug" AS slug, c."name" AS label, COUNT(DISTINCT p."id")::int AS count
    FROM "Product" p
    INNER JOIN "ProductCategory" pc ON pc."productId" = p."id"
    INNER JOIN "Category" c ON c."id" = pc."categoryId"
    WHERE ${scopeSql(categoryIds, brand)}
      AND c."id" IN (${Prisma.join(publicCategoryIds)})
    GROUP BY c."slug", c."name"
  `);
}

async function canonicalSubcategoryFacets(
  db: PublicCatalogSql,
  categoryIds: readonly string[],
  brand: BrandMatch | null,
  categories: readonly PublicCatalogCategory[],
  categorySlug: string | undefined,
): Promise<FacetCountRow[]> {
  const pairs = categories.flatMap((category) => contributedSubcategorySlugs(category.id, categories)
    .filter((slug) => subcategoryFacetVisible(slug, categories, categorySlug))
    .map((slug) => ({ categoryId: category.id, slug })));
  if (pairs.length === 0) return [];
  const values = Prisma.join(pairs.map((pair) => Prisma.sql`(${pair.categoryId}, ${pair.slug})`));
  return db.$queryRaw(Prisma.sql`
    SELECT contrib.slug AS slug, COUNT(DISTINCT p."id")::int AS count
    FROM "Product" p
    INNER JOIN "ProductCategory" pc ON pc."productId" = p."id"
    INNER JOIN (VALUES ${values}) AS contrib(category_id, slug) ON contrib.category_id = pc."categoryId"
    WHERE ${scopeSql(categoryIds, brand)}
    GROUP BY contrib.slug
  `);
}

function legacySubcategoryFacets(
  db: PublicCatalogSql,
  categoryIds: readonly string[],
  brand: BrandMatch | null,
  categories: readonly PublicCatalogCategory[],
): Promise<FacetCountRow[]> {
  const contributingIds = categories
    .filter((category) => contributedSubcategorySlugs(category.id, categories).length > 0)
    .map((category) => category.id);
  const knownSlugs = categories.map((category) => category.slug);
  const withoutCanonical = contributingIds.length === 0
    ? Prisma.sql`TRUE`
    : Prisma.sql`NOT EXISTS (
        SELECT 1 FROM "ProductCategory" canonical
        WHERE canonical."productId" = p."id"
          AND canonical."categoryId" IN (${Prisma.join(contributingIds)})
      )`;
  const unknownSlug = knownSlugs.length === 0
    ? Prisma.sql`TRUE`
    : Prisma.sql`elem.slug NOT IN (${Prisma.join(knownSlugs)})`;
  return db.$queryRaw(Prisma.sql`
    SELECT elem.slug AS slug, COUNT(DISTINCT p."id")::int AS count
    FROM "Product" p
    CROSS JOIN LATERAL (
      SELECT entry.value #>> '{}' AS slug
      FROM jsonb_array_elements(${jsonbArray(Prisma.sql`p."subcategorySlugs"`)}) AS entry(value)
      WHERE jsonb_typeof(entry.value) = 'string'
    ) AS elem
    WHERE ${scopeSql(categoryIds, brand)}
      AND ${withoutCanonical}
      AND ${unknownSlug}
    GROUP BY elem.slug
  `);
}

function filteredCount(
  db: PublicCatalogSql,
  categoryIds: readonly string[],
  brand: BrandMatch | null,
  categories: readonly PublicCatalogCategory[],
  query: PublicProductListQuery,
  filterBrand: BrandMatch | null,
): Promise<CountRow[]> {
  return db.$queryRaw(Prisma.sql`
    SELECT COUNT(*)::int AS total
    FROM "Product" p
    WHERE ${scopeSql(categoryIds, brand)}
      ${filterSql(categories, query, filterBrand)}
  `);
}

function filteredIds(
  db: PublicCatalogSql,
  categoryIds: readonly string[],
  brand: BrandMatch | null,
  categories: readonly PublicCatalogCategory[],
  query: PublicProductListQuery,
  filterBrand: BrandMatch | null,
): Promise<IdRow[]> {
  const offset = (query.page - 1) * query.limit;
  return db.$queryRaw(Prisma.sql`
    SELECT p."id" AS id
    FROM "Product" p
    WHERE ${scopeSql(categoryIds, brand)}
      ${filterSql(categories, query, filterBrand)}
    ORDER BY ${orderSql(query.sort)}
    LIMIT ${query.limit} OFFSET ${offset}
  `);
}

function scopeSql(categoryIds: readonly string[], brand: BrandMatch | null): Prisma.Sql {
  const brandSql = brand ? Prisma.sql`AND (${brandPredicate(Prisma.sql`p."brand"`, brand)})` : Prisma.empty;
  return Prisma.sql`
    p."visibility" = 'VISIBLE'
    AND EXISTS (
      SELECT 1 FROM "ProductCategory" scope_category
      WHERE scope_category."productId" = p."id"
        AND scope_category."categoryId" IN (${Prisma.join(categoryIds)})
    )
    ${brandSql}
  `;
}

function filterSql(
  categories: readonly PublicCatalogCategory[],
  query: PublicProductListQuery,
  brand: BrandMatch | null,
): Prisma.Sql {
  const parts: Prisma.Sql[] = [];
  if (brand) parts.push(Prisma.sql`(${brandPredicate(Prisma.sql`p."brand"`, brand)})`);
  if (query.categorySlugs && query.categorySlugs.length > 0) {
    const ids = categories.filter((category) => query.categorySlugs?.includes(category.slug)).map((category) => category.id);
    parts.push(ids.length === 0
      ? Prisma.sql`FALSE`
      : Prisma.sql`EXISTS (
          SELECT 1 FROM "ProductCategory" direct_category
          WHERE direct_category."productId" = p."id"
            AND direct_category."categoryId" IN (${Prisma.join(ids)})
        )`);
  }
  if (query.subcategorySlugs && query.subcategorySlugs.length > 0) parts.push(subcategoryPredicate(categories, query.subcategorySlugs));
  if (query.minPrice !== undefined) parts.push(Prisma.sql`p."price" >= ${query.minPrice}`);
  if (query.maxPrice !== undefined) parts.push(Prisma.sql`p."price" <= ${query.maxPrice}`);
  if (query.offersOnly) parts.push(Prisma.sql`p."compareAtPrice" IS NOT NULL AND p."compareAtPrice" > p."price"`);
  if (query.search) parts.push(searchPredicate(query.search));
  return parts.length === 0 ? Prisma.empty : Prisma.sql`AND ${Prisma.join(parts, " AND ")}`;
}

function subcategoryPredicate(categories: readonly PublicCatalogCategory[], slugs: readonly string[]): Prisma.Sql {
  const publicSlugs = new Set(categories.map((category) => category.slug));
  const known = [...new Set(slugs.filter((slug) => publicSlugs.has(slug)))];
  const unknown = [...new Set(slugs.filter((slug) => !publicSlugs.has(slug)))];
  const parts: Prisma.Sql[] = [];
  const closureIds = [...new Set(known.flatMap((slug) => publicRouteCategoryIds(categories, slug) ?? []))];
  if (closureIds.length > 0) {
    parts.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "ProductCategory" sub_category
      WHERE sub_category."productId" = p."id"
        AND sub_category."categoryId" IN (${Prisma.join(closureIds)})
    )`);
  }
  if (unknown.length > 0) {
    const contributingIds = categories
      .filter((category) => contributedSubcategorySlugs(category.id, categories).length > 0)
      .map((category) => category.id);
    const withoutCanonical = contributingIds.length === 0
      ? Prisma.sql`TRUE`
      : Prisma.sql`NOT EXISTS (
          SELECT 1 FROM "ProductCategory" canonical
          WHERE canonical."productId" = p."id"
            AND canonical."categoryId" IN (${Prisma.join(contributingIds)})
        )`;
    parts.push(Prisma.sql`(
      ${withoutCanonical}
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(${jsonbArray(Prisma.sql`p."subcategorySlugs"`)}) AS entry(value)
        WHERE jsonb_typeof(entry.value) = 'string'
          AND entry.value #>> '{}' IN (${Prisma.join(unknown)})
      )
    )`);
  }
  return parts.length === 0 ? Prisma.sql`FALSE` : Prisma.sql`(${Prisma.join(parts, " OR ")})`;
}

function searchPredicate(search: string): Prisma.Sql {
  // Root ICU handles full and contextual lowercase (e.g. İ and final sigma).
  // Fold both sides with the database's ICU version: mixed Node/PostgreSQL
  // Unicode versions could otherwise make a searchable string not match itself.
  // This follows root casing, not locale-specific Node defaults such as Turkish;
  // casing of newer Unicode characters depends on the PostgreSQL ICU version.
  const matches = (value: Prisma.Sql) => Prisma.sql`
    strpos(lower(${value} COLLATE pg_catalog."und-x-icu"),
      lower(${search}::text COLLATE pg_catalog."und-x-icu")) > 0`;
  return Prisma.sql`(
    ${matches(Prisma.sql`p."name"`)}
    OR ${matches(Prisma.sql`p."brand"`)}
    OR ${matches(Prisma.sql`p."description"`)}
    OR ${matches(Prisma.sql`p."shortDescription"`)}
    OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(${jsonbArray(Prisma.sql`p."tags"`)}) AS entry(value)
      WHERE jsonb_typeof(entry.value) = 'string'
        AND ${matches(Prisma.sql`(entry.value #>> '{}')`)}
    )
  )`;
}

function availableSql(): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM "ProductVariant" variant
    WHERE variant."productId" = p."id"
      AND (
        variant."stockMode" = 'INFINITE'
        OR (variant."stockMode" = 'TRACKED' AND variant."quantity" > 0)
      )
  )`;
}

function orderSql(sort: PublicProductListQuery["sort"]): Prisma.Sql {
  const availability = Prisma.sql`(${availableSql()}) DESC`;
  const id = Prisma.sql`p."id" ASC`;
  if (sort === "price-asc") return Prisma.sql`${availability}, p."price" ASC, ${id}`;
  if (sort === "price-desc") return Prisma.sql`${availability}, p."price" DESC, ${id}`;
  if (sort === "newest") return Prisma.sql`${availability}, date_trunc('milliseconds', p."createdAt") DESC, ${id}`;
  if (sort === "best-selling") return Prisma.sql`${availability}, p."isBestSeller" DESC, p."salesCount" DESC, ${id}`;
  return Prisma.sql`${availability}, p."isFeatured" DESC, p."manualOrder" ASC, ${id}`;
}

function brandPredicate(column: Prisma.Sql, match: BrandMatch): Prisma.Sql {
  const parts: Prisma.Sql[] = [];
  if (match.brands.length > 0) parts.push(Prisma.sql`${column} IN (${Prisma.join(match.brands)})`);
  if (match.includeNull) parts.push(Prisma.sql`${column} IS NULL`);
  return parts.length === 0 ? Prisma.sql`FALSE` : Prisma.join(parts, " OR ");
}

function matchBrandStrings(rows: readonly { brand: string | null }[], slugs: ReadonlySet<string>): BrandMatch {
  const brands = new Set<string>();
  let includeNull = false;
  for (const row of rows) {
    if (!slugs.has(slugify(row.brand ?? "entrenar"))) continue;
    if (row.brand === null) includeNull = true;
    else brands.add(row.brand);
  }
  return { brands: [...brands], includeNull };
}

function brandMatchSelects(match: BrandMatch): boolean {
  return match.brands.length > 0 || match.includeNull;
}

function jsonbArray(column: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`CASE WHEN jsonb_typeof(${column}::jsonb) = 'array' THEN ${column}::jsonb ELSE '[]'::jsonb END`;
}

function brandFacets(rows: readonly BrandAggregateRow[]): PublicListingFacet[] {
  const ordered = [...rows].sort((left, right) => left.firstId.localeCompare(right.firstId));
  const facets = new Map<string, PublicListingFacet>();
  for (const row of ordered) {
    const label = row.brand?.trim() || "EntrenAR";
    const slug = slugify(label);
    const count = numberValue(row.count);
    const existing = facets.get(slug);
    if (existing) existing.count += count;
    else facets.set(slug, { count, label, slug });
  }
  return sortFacets(facets.values());
}

function subcategoryFacets(
  canonical: readonly FacetCountRow[],
  legacy: readonly FacetCountRow[],
  categories: readonly PublicCatalogCategory[],
  categorySlug: string | undefined,
): PublicListingFacet[] {
  const counts = new Map<string, number>();
  for (const row of [...canonical, ...legacy]) {
    if (!subcategoryFacetVisible(row.slug, categories, categorySlug)) continue;
    counts.set(row.slug, (counts.get(row.slug) ?? 0) + numberValue(row.count));
  }
  return sortFacets([...counts].map(([slug, count]) => ({
    count,
    label: categories.find((category) => category.slug === slug)?.name ?? slug,
    slug,
  })));
}

function sortFacets(facets: Iterable<PublicListingFacet>): PublicListingFacet[] {
  return [...facets].sort((left, right) => left.label.localeCompare(right.label) || left.slug.localeCompare(right.slug));
}

function toPriceBounds(rows: readonly PriceBoundRow[]): PublicListingMetadata["priceBounds"] {
  const row = rows[0];
  if (!row || row.minPrice === null || row.minPrice === undefined || row.maxPrice === null || row.maxPrice === undefined) {
    return { min: 0, max: 0 };
  }
  return { min: finiteMoney(row.minPrice), max: finiteMoney(row.maxPrice) };
}

function finiteMoney(value: unknown): number {
  const amount = Number(value);
  if (!Number.isFinite(amount)) throw new Error("Catalog price bound is not finite.");
  return amount;
}

function numberValue(value: unknown): number {
  const amount = Number(value);
  if (!Number.isFinite(amount)) throw new Error("Catalog aggregate is not finite.");
  return amount;
}
