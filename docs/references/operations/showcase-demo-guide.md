# EntrenAR showcase demo guide

The showcase does not charge you or ship orders. Use fictitious contact details and only Mercado Pago’s [official test cards](https://www.mercadopago.com.ar/developers/es/docs/checkout-api-orders/integration-test/cards). Never enter your own card or another person’s details.

## Try a purchase

1. Open `https://entrenar.shop` once the showcase is announced as ready. Pick a product and variant, add it to your cart, and continue to checkout.
2. Use fictitious checkout details. In the Mercado Pago form, enter the official test card details and use the cardholder name listed for the approved scenario.
3. Submit once and wait for confirmation. Keep the order number for the demonstration. To demonstrate a rejection and retry, use the corresponding test scenarios from the same Mercado Pago guide.

The storefront is not yet available for a verified showcase purchase. The deployment operator must verify the Sandbox credentials against the exact storefront build before enabling checkout, following the [Mercado Pago runbook](mercadopago-runbook.md).
