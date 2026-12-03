import { selectQuickBuyOffers, type QuickBuyOfferResult } from "@/lib/quick-buy-products";

export const CART_OFFERS_PATH = "/api/catalog/offers";

/** Browser read through the storefront server, where the anonymous catalog cache applies. */
export async function fetchCartOffers(excludedProductIds?: string | string[]): Promise<QuickBuyOfferResult> {
  try {
    const response = await fetch(CART_OFFERS_PATH, { cache: "no-store", credentials: "omit" });
    if (!response.ok) return { products: [], unavailable: true };
    return selectQuickBuyOffers(await response.json() as QuickBuyOfferResult, excludedProductIds);
  } catch {
    return { products: [], unavailable: true };
  }
}
