# PostgreSQL → API egress harness

Measures the bytes PostgreSQL sends to the NestJS API for each storefront flow.

```powershell
npx tsx tests/egress/measure-db-egress.ts                 # builds the backend, then measures
npx tsx tests/egress/measure-db-egress.ts --no-build      # reuse backend/dist
npx tsx tests/egress/measure-db-egress.ts --json out.json # also write raw numbers
```

Requires Docker (`postgres:16`) and installed root and `backend/` dependencies. The run creates its own container, applies the migrations, loads a synthetic catalog (686 products, 1,169 variants, 4,254 images, 2,230 category links, 30 categories, 60 brands) and removes the container afterwards. It never reads an application database URL.

## What is measured

- A local TCP proxy between the API and PostgreSQL counts protocol bytes in both directions and the SELECT statements. TLS overhead is excluded.
- Flows call the checked-out frontend code (route resolvers, listing, quick-buy and catalog adapters). Home and Mi cuenta page components are replicated; Mi cuenta follows the page source (full catalog read while it calls `getPublicProducts`, otherwise one detail read per favorite).
- "Deployed a0524b6" home keeps calling `getPublicProducts` as a fixed reference.
- The cold pass has no frontend cache. The repeat pass sets `NEXT_RUNTIME=nodejs` and primes each flow, so a server-side public read cache shows as lower bytes.

Keep the harness and fixture unchanged between before/after runs. To measure another tree, copy `tests/egress/` into it and run the same command.

Limits: synthetic text is calibrated to approximate the real catalog (about 3.5 MB per full read), so compare ratios rather than billing. Browser-side wishlist bootstrapping beyond `GET /wishlist`, layout and auth requests are not included.
