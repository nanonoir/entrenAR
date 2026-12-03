import { ReadOnlyCheckout } from "@/components/checkout/ReadOnlyCheckout";
import { isStorefrontReadOnly } from "@/lib/storefront-mode";
import { CartReview } from "@/components/checkout/CartReview";

export default function CheckoutCartPage() {
  return isStorefrontReadOnly() ? <ReadOnlyCheckout /> : <CartReview />;
}
