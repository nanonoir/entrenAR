/**
 * Builds the read-only storefront snapshot from a frozen, approved catalog run.
 * Emits only the fields the public catalog API already serves (no SKUs, logistics,
 * or run metadata). Needs backend dependencies installed (the shared description sanitizer),
 * so it is excluded from the web type check. Usage:
 *   npx tsx scripts/generate-storefront-snapshot.ts <run-dir> <public-assets-base-url>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { normalizeCatalogImportManifest } from "../backend/src/modules/catalog-import/manifest-validator";
import { resolveVariantLabel } from "../backend/src/modules/catalog/variant-label";

const [runDir, assetsBaseUrl] = process.argv.slice(2);
if (!runDir || !assetsBaseUrl?.startsWith("https://")) throw new Error("Usage: <run-dir> <https assets base URL>");
const base = assetsBaseUrl.replace(/\/$/, "");
const readJson = (name: string) => JSON.parse(readFileSync(join(resolve(runDir), name), "utf8"));

type SourceCategory = { name: string; parentSlug?: string; slug: string; sortOrder: number; visibility: string };
const sourceCategories = readJson("categories.json") as SourceCategory[];
const bySlug = new Map(sourceCategories.map((category) => [category.slug, category]));
function isVisible(category: SourceCategory | undefined): boolean {
  if (!category || category.visibility !== "visible") return false;
  return !category.parentSlug || isVisible(bySlug.get(category.parentSlug));
}

const categories = sourceCategories
  .filter(isVisible)
  .sort((left, right) => left.sortOrder - right.sortOrder || left.slug.localeCompare(right.slug))
  .map(({ name, parentSlug, slug }) => ({ id: slug, name, ...(parentSlug ? { parentId: parentSlug } : {}), slug }));

const products = normalizeCatalogImportManifest(readJson("products.json")).products.map((product) => {
  const linked = product.categorySlugs
    .map((slug) => bySlug.get(slug))
    .filter((category): category is SourceCategory => category !== undefined)
    .sort((left, right) => left.sortOrder - right.sortOrder || left.slug.localeCompare(right.slug));
  const images = [...product.images].sort((left, right) => left.position - right.position).map((image) => ({
    ...(image.alt ? { alt: image.alt } : {}),
    id: `${product.publicSlug}-image-${image.position}`,
    position: image.position,
    storageKey: image.storageKey,
    url: `${base}/${image.storageKey}`,
  }));
  const variants = product.variants.map((variant, index) => {
    const primary = images.find((image) => image.storageKey === variant.primaryImageStorageKey);
    const infinite = variant.stockMode === "INFINITE";
    return {
      id: `${product.publicSlug}-variant-${index + 1}`,
      label: resolveVariantLabel({ ...variant, name: variant.name ?? product.name }, product.variantProperties),
      optionValues: variant.attributes,
      ...(primary ? { primaryImageId: primary.id } : {}),
      price: product.price,
      stock: infinite ? Number.MAX_SAFE_INTEGER : variant.quantity ?? 0,
    };
  });
  const description = product.descriptionHtml || product.shortDescription || product.name;
  return {
    brand: product.brand ?? "EntrenAR",
    categoryName: linked[0]?.name ?? "Uncategorized",
    categorySlug: linked[0]?.slug ?? "uncategorized",
    categorySlugs: linked.map(({ slug }) => slug),
    categories: linked.map(({ name, slug }) => ({ id: slug, name, slug })),
    ...(product.compareAtPrice ? { compareAtPrice: product.compareAtPrice } : {}),
    description,
    id: product.publicSlug,
    images,
    isBestSeller: false,
    isFeatured: false,
    name: product.name,
    price: product.price,
    shortDescription: product.shortDescription || description,
    slug: product.publicSlug,
    stock: variants.some(({ stock }) => stock === Number.MAX_SAFE_INTEGER)
      ? Number.MAX_SAFE_INTEGER
      : variants.reduce((total, { stock }) => total + stock, 0),
    subcategorySlugs: [] as string[],
    tags: product.tags,
    variants,
    variantProperties: product.variantProperties,
  };
}).sort((left, right) => left.slug.localeCompare(right.slug));

// The import carries no sales ranking: feature one in-stock product per brand on the home page.
const featuredBrands = new Set<string>();
for (const product of products) {
  if (featuredBrands.size === 12) break;
  if (product.stock === 0 || featuredBrands.has(product.brand)) continue;
  featuredBrands.add(product.brand);
  product.isBestSeller = true;
}

const target = resolve("src/lib/api/catalog/storefront-snapshot.json");
writeFileSync(target, `${JSON.stringify({ categories, products })}\n`);
console.log(`snapshot: ${products.length} products, ${categories.length} categories -> ${target}`);
