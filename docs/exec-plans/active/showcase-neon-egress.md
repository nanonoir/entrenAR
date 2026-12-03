# Restore the showcase and reduce Neon transfer

## Objective

Restore `entrenar.shop` without recurring cost or VPS usage. Keep public catalog traffic within Neon Free limits and prevent a database outage from taking down the storefront.

## Context

Neon reported that the EntrenAR project's 5 GB monthly transfer allowance was exhausted. Production and staging share that allowance. Vercel API logs show quota rejections; liveness stayed 200, readiness returned 503, and the public catalog returned 500. Neon did not expose query history while compute was suspended. The incident proves quota exhaustion, not the share attributable to any particular workload.

The Neon console displays the allowance reset as **January 1, 2027 at 12:00 am** (timezone not shown in the banner). No verified backup includes the post-release CRM and Sandbox state. Leave the exhausted project intact. Unless Neon grants temporary access or an export at no charge, wait for the reset and verify a full dump before changing any production database; a demo rebuild or paid access would require an explicit owner decision.

At deployed commit `a0524b6`, `HomePage` (`src/app/(shop)/page.tsx`) calls `getPublicProducts`, which requests every 100-item page with `cache: "no-store"` (`src/lib/api/catalog`). For each request, `CatalogQueryService.publicProducts` loads all products with category links, images and variants, then filters, sorts and slices in memory. With 686 public products, one home render can trigger seven full catalog reads. Product details, account and cart offers also call the all-pages adapter. A one-page category or search listing still triggers a full backend read. R2 image binaries are not downloaded from Neon by these queries.

## Scope & Non-Goals

Retain Vercel, R2 and QStash. Keep checkout Sandbox-only and preserve backend authority for prices, stock, authorization and payment transitions. Do not change billing or silently discard data. Do not rotate projects when they run out of quota.

## Execution Plan

1. **Preserve evidence and identify the recovery source.** Verify backup date, contents and restorability before cutover. Compare available production/staging request counts and operational timelines (imports, dumps, checks, reset and scheduled work). Treat missing historical attribution as an explicit limit. Reproduce the old code against a disposable copy of the same catalog and record database-to-API bytes and catalog query counts for a fixed, small set of requests.
2. **Restore the public storefront safely.** Use the frozen, approved catalog and existing R2 URLs for a last-known-good read-only storefront or a usable fallback. If live checkout cannot verify price and stock, show it as unavailable; never write against the snapshot. Leave the old database untouched.
3. **Remove full-catalog reads from public flows.** Serve a bounded list of available best sellers for home, bounded related products for detail pages, bounded offers for the cart, and only the product records needed by the account flow. Apply visibility, filters, stable ordering and pagination in PostgreSQL. Use dedicated public projections so admin and detail contracts do not change accidentally. Compute facets and price bounds over their existing complete scope, not from a page; compute public brand counts with a scoped aggregate instead of loading all products.
4. **Cache bounded public reads.** Cache only successful anonymous responses for normalized keys with a bounded revalidation interval. Cap page size and constrain cache misses for high-cardinality searches. Keep stock and price validation at checkout uncached. Public browse should fall back to the last verified snapshot or a clear unavailable state, not the generic site error; CRM and commerce remain unavailable if the live database is down.
5. **Recover live production.** Verify a complete fresh dump, role grants, stock seal and unresolved provider/scheduler work before reopening writes on the original target. Keep the read-only storefront as fallback. A separately quota-scoped production project is a later isolation option, not a workaround for this quota: first verify the current backup and review how to rebind the fingerprint-bound seal, CRM provenance and import evidence without recapturing live stock or losing post-release state.

## Decisions & Rationale

- Fix the query path before exposing another Free project to public traffic. Isolation keeps staging tests off the production allowance but does not reduce per-request transfer.
- Compare database-to-API bytes, not browser payload size. Pagination currently makes the response small without limiting bytes retrieved from PostgreSQL.
- Use measurement and the production transfer trend to set an operating budget below 5 GB/month, with headroom for checkout, CRM and maintenance. Check usage manually if the Free plan does not offer automated quota alerts.

## Isolated production database (prepared 2026-12-03, not cut over)

The owner authorized a new Neon Free project for production. This supersedes waiting for the quota reset for production only. The exhausted project `snowy-wind-27395331` was not modified and becomes staging-only. No Vercel variable or deployment changed.

| Item | Value |
|---|---|
| Project | `EntrenAR-prod`, `curly-firefly-05708638`, Free plan, PostgreSQL 16, AWS São Paulo |
| Branch / endpoint | `br-divine-feather-b6riq5a7` / `ep-wandering-violet-b6zcxygn`, database `neondb` |
| Direct target fingerprint | `e656b71942aef0d7d6da79c526956ea702a0df8690a548147c44a820baf257fa` |
| Import run | `run-20261203110746049-516d6b0a` (promoted from `run-20261203042356691-237d24f2`) |
| Release ref | `production-2026-12-03-r2` |
| CRM seed / reference date | `entrenar-production-r2-20261203` / `2026-12-03T00:00:00Z` |
| CRM manifest digest | `ee4b3ed784206e8360ec06fd4aa85ce2145a74344980678e0eff56fb578778cd` |
| Stock seal | version 1, 875 rows, `dcfdc8d28e7ea51eda52bf3b20307f54dca2767a202a74caeb00475e159340d2` |

Evidence:

- 22 migrations applied over the direct URL with strict TLS.
- A restored database has no import receipt for its own target, and the release guard requires one. So the empty target first ran the normal chain on a fresh run: R2 reconciliation (read-only, 4,254 objects), 60 categories, preflight and `catalog:import` (686 products, 1,169 variants, 4,254 images, 2,230 links). No run file was edited by hand.
- The pre-CRM dump (SHA-256 `78e4e514…`) then replaced those rows (`pg_restore --clean --if-exists --no-acl --single-transaction`). The baseline digest matched `747c3c8f…`, and a read-only reconciliation of the restored rows against the run manifest returned no mismatches. The receipt therefore records the import into this target; the current row IDs come from the dump.
- CRM generation: 20 customers, 80 orders, 3 suppliers, 4 purchases, 6 coupons, 8 abandonments (270 s); exact rerun returned `already-generated`. The CRM manifest reuses the earlier disposable-restore evidence for the same dump.
- Seal rerun returned `existing`; admin rerun returned `unchanged` (2 admins, existing emails and passwords).
- `runtime-role.sql` and `verify-runtime-role.sql` passed. `entrenar_runtime` has a new password and read the seal through the pooler over TLS 1.3 with `verify-full`.

Private artifacts in `%LOCALAPPDATA%\entrenar-ops`: `neon-prod2.dpapi.json` (direct URL, runtime password, pooled runtime URL), `release-inventory-prod2.json`, `manifest-prod2-*.json`, `prod2-seal.json`, `release-record-prod2.json`, `cutover-entrenar-api-prod2.json`.

Not recovered: orders, payments and other activity created in the old production database after the backup. Transfer used by this preparation was not measured (the Neon console reports usage with a delay).

### Cutover checklist (after the query-egress fix is reviewed)

1. If the reviewed fix adds a migration, apply it to `EntrenAR-prod` with `db:migrate:deploy`, then rerun both runtime-role scripts.
2. In Vercel `entrenar-api`, Production only, replace:
   - `DATABASE_URL`: secret, `runtimePooledUrl` from `neon-prod2.dpapi.json`.
   - `SHOWCASE_BASELINE_DB_FINGERPRINT`: `e656b71942aef0d7d6da79c526956ea702a0df8690a548147c44a820baf257fa`.
   - `SHOWCASE_BASELINE_SHA256`: `dcfdc8d28e7ea51eda52bf3b20307f54dca2767a202a74caeb00475e159340d2`.
   Keep every other variable (admin emails, auth secrets, CORS, QStash, Sandbox pins, scheduler and cron gates). Confirm `OWNER_ADMIN_EMAIL` and `DEMO_ADMIN_EMAILS` are present.
3. Redeploy the reviewed commit. Keep the previous deployment ID; it points at the old database, so rolling back restores the outage, not data.
4. Verify liveness, readiness and database health, 686 products, one R2 image, owner and demo login, and 401 on unauthenticated admin routes.
5. Verify one Sandbox purchase with its webhook and scheduled expiry. Messages queued before cutover reference rows absent from the new database; check QStash for retries.
6. Return the storefront from the read-only fallback to live data, then check Neon transfer after one hour and after one day.
## Progress Tracking

- [x] Confirm quota failure and reproduce the HTTP symptom.
- [x] Confirm full-catalog reads in the deployed code and identify user-facing callers.
- [x] Verify the pre-CRM backup SHA-256 and prior restore digest. This backup predates production CRM and subsequent Sandbox activity; it cannot be used as a current production cutover source without further recovery decisions.
- [x] Measure the deployed catalog path twice against the restored backup on disposable PostgreSQL 16.16. Home: 24,493,791 PostgreSQL-to-app bytes across 49 SELECTs; one 20-item category page: 3,499,113 bytes across 7 SELECTs; product detail plus related items: 24,514,074 bytes across 56 SELECTs. The single-product endpoint alone transferred 20,283 bytes. These stable loopback PostgreSQL protocol measurements exclude TLS, HTTP and images and do not establish historical Neon billing attribution.
- [x] Prepare an independent homepage mitigation (`d5eaba8`): one 12-item best-selling listing request and a scoped unavailable state that omits quick buy when the request fails. Lint, TypeScript and the focused rendered outage regression passed. The existing backend still materializes the full catalog for this one request; do not conflate reduced request count with a bounded database query.
- [x] Verify the Vercel candidate `dpl_W478qnmB5BbUgksEQVs7FxiLWzuT` before aliasing it. After promotion, both `entrenar.shop` and `www.entrenar.shop` returned HTTP 200, retaining the homepage and showing the featured-products unavailable message. API readiness still returned 503; the approved read-only browse fallback and live recovery remain separate.
- [x] Promote the approved read-only catalog fallback from `521bbaf` (`dpl_59Nb2f1szZPrhJkcXDqrUUY59V95`). Candidate and public checks passed: homepage links to the fallback, listing pages show 24 products, detail and empty search render, a sampled approved R2 image returns 200, and fallback product pages have no stock, variants or purchase controls. Node 22 harness and production build passed. Live API readiness is still 503.
- [x] Implement bounded public queries and caching on `fix/catalog-query-egress`. Results below.
- [x] Prepare the isolated production database `EntrenAR-prod` (see above).
- [x] Cut over to the isolated production database `EntrenAR-prod` (2026-12-03, commit `f9812ca`). Evidence under "Cutover".
- [ ] Monitor transfer and verify scheduled recovery; resolve the UNKNOWN attempt on `EN-20261203-1785C4B0`.

## Validation

- Run focused catalog repository/service tests against PostgreSQL and the frontend acceptance harness. Compare visibility, availability, search, sort ties, totals, facets, price bounds and empty results against the current public contract.
- With the same fixture and bounded request sequence, measure database-to-API transfer and query counts before/after for home, listing, detail, cart offers and account. Require no full-catalog materialization on these request paths and no database reads on a warm public cache hit. Report actual reduction and projected transfer with headroom before cutover.
- Simulate dependency unavailability outside production: browse remains usable or shows a scoped message; login and checkout never use static data as live authority. Test Sandbox payment, signature handling, stock validation, and automatic recovery/reset after restoring the live database.
- Egress harness (`npx tsx tests/egress/measure-db-egress.ts`, see `tests/egress/README.md`), baseline before query fixes at `26e173d`, 2026-12-03, synthetic catalog of production size on disposable PostgreSQL 16. PostgreSQL protocol bytes without TLS; repeat visits with the Next server runtime were the same within a few kB, because no read cache exists at this commit.

  | Flow | API requests | SELECTs | DB→API bytes |
  | --- | ---: | ---: | ---: |
  | Home (current page) | 1 | 7 | 3,502,574 |
  | Home (deployed `a0524b6`, 7-page fan-out) | 7 | 49 | 24,522,288 |
  | Category listing | 2 | 8 | 3,507,892 |
  | Brand directory | 1 | 7 | 3,502,574 |
  | Product detail + related | 8 | 56 | 24,531,488 |
  | Cart offers | 7 | 49 | 24,518,018 |
  | Quick-buy product | 1 | 7 | 13,470 |
  | Mi cuenta (4 favorites) | 8 | 66 | 24,589,669 |
  | Total | 35 | 249 | 108,687,973 |

## Query egress results (step 2 + 3)

Harness: `tests/egress/measure-db-egress.ts` from `chore/egress-measurement`, same synthetic catalog (686 products), disposable PostgreSQL 16, PostgreSQL protocol bytes without TLS. Before = `26e173d`, 2026-12-03.

| Flow | Before DB→API | After, uncached | After, repeat visit |
| --- | ---: | ---: | ---: |
| Home | 3,502,574 | 62,783 | 0 |
| Home as deployed (`a0524b6`, all-pages fan-out) | 24,522,288 | replaced by Home | |
| Category listing | 3,507,892 | 101,535 | 0 |
| Brand directory | 3,502,574 | 8,725 | 0 |
| Product detail + related | 24,531,488 | 37,577 | 0 |
| Cart offers | 24,518,018 | 114,993 | 0 |
| Quick-buy product | 13,470 | 13,470 | 0 |
| Mi cuenta (4 favorites) | 24,589,669 | 124,633 | 71,650 |

Detail plus related was 181,443 bytes and 55 SELECTs before the review fixes; it is now 37,577 bytes and 16 SELECTs. Repeat figures apply to server-side reads on a warm instance. Quick-buy and Mi cuenta favorite reads run in the browser in production, where this cache does not apply; budget their uncached figures. The harness's "deployed" reference row calls the all-pages adapter, which no storefront caller uses (enforced by a frontend harness).

Projection (assumed traffic, not measured; decimal GB):

| Scenario | Transfer | Against 5 GB/month |
| --- | ---: | --- |
| Fully uncached visit: home, listing, detail, cart offers | about 317 KB | about 15,700 visits |
| 100 such visits per day | about 0.95 GB/month | about 19% |
| Compliant crawler, daily: 686 details (25.8 MB) plus about 90 category/brand pages (about 9 MB at the category figure) | about 1.05 GB/month | about 21% |
| Crawler ignoring `robots.txt`, filtered or search pages (about 100 KB each) | 5 GB per about 49,000 views | exhausts the allowance |

Remaining risk: the 300-second TTL (raised from 60 seconds before cutover, accepting up to five minutes of staler displayed price and stock) bounds repeat reads per key and per server instance, not per month. One instance refreshing a single key every five minutes for 30 days transfers about 1.0 GB for cart offers, 0.9 GB for a category listing, or 0.5 GB for home. Monitor the Neon transfer trend from cutover. `robots.txt` is advisory and search and filtered listings stay uncached, so edge rate limiting remains the control for hostile traffic.

Caching: successful anonymous reads of categories, brands, product detail, related products, and unsearched, unfiltered listings (all, offers, category, route subcategory, brand; pages 1–5) live for 300 seconds per Next.js server instance, at most 1,000 entries. Failures, 404s, empty scoped listings and expired entries are never stored or replayed. Cart offers reach this cache through `GET /api/catalog/offers`. Checkout, account and admin reads stay uncached, and checkout prices and stock are verified live by the backend.

Limits and crawling: public `limit` above 48 is served as 48 (above 100 is still rejected). `/robots.txt` disallows search, filter, sort and page query strings, checkout, account, admin and `/api/`.

Rollout: deploy the backend before the frontend, because product pages call the new `GET /products/:publicSlug/related`; until then related products show as unavailable.

Semantics: facets, price bounds, totals, ordering and items are compared with the previous in-memory implementation on PostgreSQL (`public-catalog-read.parity.spec.ts`, set `PUBLIC_CATALOG_READ_TEST_DATABASE_URL` to a disposable loopback database). Search casing now follows PostgreSQL ICU. Related products are up to four available products from one query without facets: shared categories (including descendants) first, then the same brand ignoring case, each ordered by best-selling.
## Cutover (2026-12-03)

Deployed commit `f9812ca` from `fix/catalog-query-egress`. No pending migrations (`prisma migrate status`: 22 applied, up to date), so the runtime-role scripts were not rerun.

- Neon `EntrenAR-prod` (`curly-firefly-05708638`): production compute autoscaling capped at 0.25 ↔ 0.25 CU.
- `entrenar-api` Production: `DATABASE_URL` set to the `entrenar_runtime` pooled URL; `SHOWCASE_BASELINE_DB_FINGERPRINT` and `SHOWCASE_BASELINE_SHA256` set; `OWNER_ADMIN_EMAIL` and `DEMO_ADMIN_EMAILS` present. Deployment `dpl_BHLNRvAcvmopFMvTNBcB9kKdoB8g` (previous `dpl_FRbjuxW1Tsj5frMut6NU8uAdxPoA`). `/api/v1/health/live`, `/ready` and `/health` (database up) returned 200. Products total 686, `/products/:slug/related` returned 200 with 4 items, an R2 image returned 200 `image/webp`, anonymous admin routes 401, owner and demo admin logins 200 with an authorized probe, unsigned webhook 401.
- `entrenar-web` Production: `NEXT_PUBLIC_CATALOG_SOURCE` removed. Deployment `dpl_SPpja3AWS6k7JPf7mVDkoXGK33ZE` (previous, read-only fallback: `dpl_C57d4wF6MRb7WQcsRYMpC1GrsgUv`). `entrenar.shop`, `www.entrenar.shop`, `/productos`, a product page with related products, `/robots.txt` and `/api/catalog/offers` returned 200, and purchase controls are present.
- Sandbox purchase `EN-20261203-BF03D9BD`: approved; order `CONFIRMED`, payment `PAID`, ARS 21,999. Signed webhook returned 200 at 12:02:03Z. QStash had 22 messages for the day, with no retry storm.
- Earlier attempt `EN-20261203-1785C4B0` (11:50Z): payment create returned `provider_transient` and the attempt is `UNKNOWN`. A Mercado Pago search by external reference returns no order, so nothing was charged. Reconciliation keeps polling (about every 30 seconds via QStash), and the order holds one unit of stock until expiry or admin resolution.
- Neon transfer reading at 2026-12-03T12:03:19Z: 106.65 kB network transfer, 0.08 CU-hrs, 34.39 MB storage.

## Final Implementation Outcome

Cut over to `EntrenAR-prod` with bounded catalog queries and a 300-second public read cache. Monitoring of transfer and scheduled recovery remains open.
- 2026-12-03T14:41Z: Resolved stuck order EN-20261203-1785C4B0 via owner `POST /admin/sales/:id/payment/resolve-unknown` (provider re-check found no order): attempt 1 CANCELLED, order CANCELLED, unresolvedReconciliation=false; stock-ledger entry and post-resolution log cadence still pending verification (admin login rate-limited).
