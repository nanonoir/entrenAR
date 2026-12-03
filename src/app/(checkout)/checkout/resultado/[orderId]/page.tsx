import { ReadOnlyCheckout } from "@/components/checkout/ReadOnlyCheckout";
import { isStorefrontReadOnly } from "@/lib/storefront-mode";
import { PaymentResult } from "@/components/checkout/PaymentResult";

export default async function CheckoutResultPage({ params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await params;

  return isStorefrontReadOnly() ? <ReadOnlyCheckout /> : <PaymentResult orderId={orderId} />;
}
