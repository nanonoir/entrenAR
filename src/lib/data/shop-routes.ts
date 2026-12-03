import type { ProductDetail, ProductSummary } from "@/types/product";
import { getCatalogRepository, type CatalogRepository } from "@/lib/api/catalog/catalog.repository";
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

  const related = await catalog.getPublicRelatedProducts(slug);
  const relatedUnavailable = related.status !== "success" && related.status !== "empty";
  return {
    type: "product",
    product: productResult.data,
    related: relatedUnavailable ? [] : related.data,
    relatedUnavailable,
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

function listingDescription(type: "all" | "brand" | "category" | "offers" | "search" | "subcategory"): string {
  if (type === "offers") return "Productos con precio especial por tiempo limitado.";
  if (type === "brand") return "Productos disponibles de la marca seleccionada.";
  if (type === "search") return "Resultados de búsqueda.";
  return "Productos seleccionados para tu entrenamiento.";
}
