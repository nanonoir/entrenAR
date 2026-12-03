import type { ProductDetail, ProductSummary } from "@/types/product";
import {
  CATALOG_LISTING_SORT,
  getCatalogRepository,
  type CatalogListingQuery,
  type CatalogRepository,
} from "@/lib/api/catalog/catalog.repository";
import { isProductAvailable } from "@/lib/product-discovery";
import { resolveProductListing } from "@/lib/product-listing";

type ProductRoute = {
  type: "product";
  product: ProductDetail;
  related: ProductSummary[];
  relatedUnavailable: boolean;
};

type ListingRoute = {
  type: "listing";
  title: string;
  description: string;
  badgeLabel: string;
  products: ProductSummary[];
};

type NotFoundRoute = {
  type: "not-found";
};

type CatalogErrorRoute = {
  type: "catalog-error";
  message: string;
};

export type ShopRouteResolution = ProductRoute | ListingRoute | NotFoundRoute | CatalogErrorRoute;

const RELATED_RESULT_LIMIT = 4;
const RELATED_CANDIDATE_LIMIT = 8;

export function isLegacyShakerRoute(segments: readonly string[]): boolean {
  return segments.includes("shakers-y-botellas");
}

export async function resolveShopRoute(segments: string[]): Promise<ShopRouteResolution> {
  const [section, firstSlug, secondSlug] = segments;
  const catalog = getCatalogRepository();

  if (section === "productos" && firstSlug && !secondSlug) {
    return resolveProductDetail(catalog, firstSlug);
  }

  return resolveBoundedListing(segments);
}

async function resolveProductDetail(catalog: CatalogRepository, slug: string): Promise<ShopRouteResolution> {
  const productResult = await catalog.getPublicProductBySlug(slug);
  if (productResult.status === "error") return { type: "catalog-error", message: productResult.error.message };
  if (productResult.status === "loading") return { type: "catalog-error", message: "El producto todavía se está cargando." };
  if (!productResult.data) return { type: "not-found" };

  const related = await loadRelatedProducts(catalog, productResult.data);
  return {
    type: "product",
    product: productResult.data,
    related: related.products,
    relatedUnavailable: related.unavailable,
  };
}

async function resolveBoundedListing(segments: string[]): Promise<ShopRouteResolution> {
  const listing = await resolveProductListing(segments);
  if (!listing || (listing.context.type === "brand" && (listing.status !== "success" || listing.totalCount === 0))) {
    return { type: "not-found" };
  }
  if (listing.status === "error") {
    return { type: "catalog-error", message: listing.error?.message ?? "No pudimos cargar el catálogo." };
  }

  return {
    type: "listing",
    title: listing.context.title,
    description: listingDescription(listing.context.type),
    badgeLabel: `${listing.totalCount} productos`,
    products: listing.products,
  };
}

async function loadRelatedProducts(
  catalog: CatalogRepository,
  product: ProductDetail,
): Promise<{ products: ProductDetail[]; unavailable: boolean }> {
  const categoryReads = await Promise.all(relatedCategorySlugs(product).map((categorySlug) => readRelatedListing(catalog, {
    categorySlug,
    limit: RELATED_CANDIDATE_LIMIT,
    sort: CATALOG_LISTING_SORT.BEST_SELLING,
  })));
  if (categoryReads.some((read) => read.failed)) return { products: [], unavailable: true };

  const categoryMatches = takeRelated(product.id, categoryReads.flatMap((read) => read.items));
  if (categoryMatches.length >= RELATED_RESULT_LIMIT) {
    return { products: categoryMatches.slice(0, RELATED_RESULT_LIMIT), unavailable: false };
  }

  const brandSlug = relatedBrandSlug(product.brand);
  if (!brandSlug) return { products: categoryMatches, unavailable: false };

  const brandRead = await readRelatedListing(catalog, {
    brandSlug,
    limit: RELATED_CANDIDATE_LIMIT,
    sort: CATALOG_LISTING_SORT.BEST_SELLING,
  });
  if (brandRead.failed) return { products: [], unavailable: true };
  return {
    products: takeRelated(product.id, [...categoryMatches, ...brandRead.items]).slice(0, RELATED_RESULT_LIMIT),
    unavailable: false,
  };
}

async function readRelatedListing(
  catalog: CatalogRepository,
  query: CatalogListingQuery,
): Promise<{ failed: boolean; items: ProductDetail[] }> {
  const result = await catalog.getPublicListing(query);
  if (result.status === "success" || result.status === "empty") return { failed: false, items: result.data.items };
  return { failed: true, items: [] };
}

function relatedCategorySlugs(product: ProductDetail): string[] {
  const slugs = [
    ...(product.categories?.map((category) => category.slug) ?? []),
    ...(product.categorySlugs ?? []),
    product.categorySlug,
  ];
  return [...new Set(slugs.map((slug) => slug.trim()).filter(Boolean))];
}

function relatedBrandSlug(brand: string): string | undefined {
  const slug = brand
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || undefined;
}

function takeRelated(currentId: string, products: readonly ProductDetail[]): ProductDetail[] {
  const seen = new Set<string>([currentId]);
  return products.filter((product) => {
    if (seen.has(product.id) || !isProductAvailable(product)) return false;
    seen.add(product.id);
    return true;
  });
}

function listingDescription(type: "all" | "brand" | "category" | "offers" | "search" | "subcategory"): string {
  if (type === "offers") return "Productos con precio especial por tiempo limitado.";
  if (type === "brand") return "Productos disponibles de la marca seleccionada.";
  if (type === "search") return "Resultados de búsqueda.";
  return "Productos seleccionados para tu entrenamiento.";
}
