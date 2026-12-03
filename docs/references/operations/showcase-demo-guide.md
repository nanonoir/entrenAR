# EntrenAR showcase demo guide

The public showcase is live at [https://entrenar.shop](https://entrenar.shop). The API is [https://entrenar-api.vercel.app](https://entrenar-api.vercel.app). Checkout is Mercado Pago Sandbox only: a successful payment is a test charge, nothing is shipped, and a real card must never be entered. The card number, expiry, and security code are typed into Mercado Pago’s secure form. EntrenAR never receives or stores raw card data.

## Try a purchase

1. Open [https://entrenar.shop](https://entrenar.shop). Pick a product and variant, add it to the cart, and continue to checkout.
2. Use fictitious contact and shipping details.
3. In the Mercado Pago card form, use only an [official Sandbox test card](https://www.mercadopago.com.ar/developers/es/docs/checkout-api-orders/integration-test/cards). Use a future expiry date and any three-digit security code. The cardholder first name selects the Sandbox outcome; `APRO` approves the payment. The other names (`OTHE`, `FUND`, `CONT`, `CALL`) are listed in the [Mercado Pago runbook](mercadopago-runbook.md).
4. Submit once and wait for confirmation. Keep the order number for the demonstration. To show a rejection and a retry, repeat checkout with the matching scenario from the same Mercado Pago guide.

## Demo CRM login

Sign in at [https://entrenar.shop/admin/login](https://entrenar.shop/admin/login).

> **TODO (owner):** replace the two lines below with the public demo admin email and password. These placeholders are not credentials.

- **Email:** TODO — owner must supply the public demo admin email
- **Password:** TODO — owner must supply the public demo admin password
