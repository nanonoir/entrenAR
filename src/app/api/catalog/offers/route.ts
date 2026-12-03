import { getQuickBuyOfferCandidates } from "@/lib/quick-buy-products";
import { isStorefrontReadOnly } from "@/lib/storefront-mode";

export const dynamic = "force-dynamic";

/**
 * Anonymous cart offers for display. It reads no request data, so the server cache is shared safely.
 * Checkout prices and stock are verified live by the backend.
 */
export async function GET(): Promise<Response> {
  const offers = isStorefrontReadOnly()
    ? { products: [], unavailable: false }
    : await getQuickBuyOfferCandidates();
  return Response.json(offers, {
    headers: { "Cache-Control": "no-store" },
    status: offers.unavailable ? 503 : 200,
  });
}
