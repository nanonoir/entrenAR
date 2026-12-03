import { ReadOnlyCheckout } from "@/components/checkout/ReadOnlyCheckout";
import { isStorefrontReadOnly } from "@/lib/storefront-mode";
import { CheckoutSteps } from "@/components/checkout/CheckoutSteps";

export default function CheckoutPage() {
  return isStorefrontReadOnly() ? <ReadOnlyCheckout /> : <CheckoutSteps />;
}
