import { CATALOG_LISTING_SORT, getCatalogRepository } from "@/lib/api/catalog/catalog.repository";
import type { QuickBuyProduct } from "@/types/product";

const OFFER_RESULT_LIMIT = 12;
const OFFER_CANDIDATE_LIMIT = 24;

export const QUICK_BUY_OFFERS_UNAVAILABLE_MESSAGE = "No pudimos cargar las ofertas sugeridas. Tu carrito y el pago siguen disponibles.";

export type QuickBuyOfferResult = {
  products: QuickBuyProduct[];
  unavailable: boolean;
};

function toQuickBuyProduct(product: QuickBuyProduct): QuickBuyProduct {
  return {
    id: product.id,
    slug: product.slug,
    name: product.name,
    brand: product.brand,
    imageTone: product.imageTone,
    price: product.price,
    compareAtPrice: product.compareAtPrice,
    stock: product.stock,
    images: product.images,
    variantOptions: product.variantOptions,
    variants: product.variants,
  };
}

export async function getQuickBuyProductBySlug(slug: string): Promise<QuickBuyProduct | null> {
  const result = await getCatalogRepository().getPublicProductBySlug(slug);

  if (result.status !== "success" || !result.data) {
    return null;
  }

  return toQuickBuyProduct(result.data);
}

/** Every current offer candidate, independent of the cart, so one cached read serves all visitors. */
export async function getQuickBuyOfferCandidates(): Promise<QuickBuyOfferResult> {
  const result = await getCatalogRepository().getPublicListing({
    limit: OFFER_CANDIDATE_LIMIT,
    offersOnly: true,
    page: 1,
    sort: CATALOG_LISTING_SORT.FEATURED,
  });
  if (result.status !== "success" && result.status !== "empty") {
    return { products: [], unavailable: true };
  }

  return {
    products: result.data.items
      .filter((product) => product.compareAtPrice !== undefined && product.compareAtPrice > product.price)
      .map(toQuickBuyProduct),
    unavailable: false,
  };
}

export function selectQuickBuyOffers(candidates: QuickBuyOfferResult, excludedProductIds?: string | string[]): QuickBuyOfferResult {
  const excludedIds = new Set(
    Array.isArray(excludedProductIds)
      ? excludedProductIds
      : excludedProductIds
        ? [excludedProductIds]
        : [],
  );

  return {
    products: candidates.products.filter((product) => !excludedIds.has(product.id)).slice(0, OFFER_RESULT_LIMIT),
    unavailable: candidates.unavailable,
  };
}

export async function getQuickBuyOfferProducts(excludedProductIds?: string | string[]): Promise<QuickBuyOfferResult> {
  return selectQuickBuyOffers(await getQuickBuyOfferCandidates(), excludedProductIds);
}
