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

## Progress Tracking

- [x] Confirm quota failure and reproduce the HTTP symptom.
- [x] Confirm full-catalog reads in the deployed code and identify user-facing callers.
- [x] Verify the pre-CRM backup SHA-256 and prior restore digest. This backup predates production CRM and subsequent Sandbox activity; it cannot be used as a current production cutover source without further recovery decisions.
- [x] Measure the deployed catalog path twice against the restored backup on disposable PostgreSQL 16.16. Home: 24,493,791 PostgreSQL-to-app bytes across 49 SELECTs; one 20-item category page: 3,499,113 bytes across 7 SELECTs; product detail plus related items: 24,514,074 bytes across 56 SELECTs. The single-product endpoint alone transferred 20,283 bytes. These stable loopback PostgreSQL protocol measurements exclude TLS, HTTP and images and do not establish historical Neon billing attribution.
- [x] Prepare an independent homepage mitigation (`d5eaba8`): one 12-item best-selling listing request and a scoped unavailable state that omits quick buy when the request fails. Lint, TypeScript and the focused rendered outage regression passed. The existing backend still materializes the full catalog for this one request; do not conflate reduced request count with a bounded database query.
- [x] Verify the Vercel candidate `dpl_W478qnmB5BbUgksEQVs7FxiLWzuT` before aliasing it. After promotion, both `entrenar.shop` and `www.entrenar.shop` returned HTTP 200, retaining the homepage and showing the featured-products unavailable message. API readiness still returned 503; the approved read-only browse fallback and live recovery remain separate.
- [x] Promote the approved read-only catalog fallback from `521bbaf` (`dpl_59Nb2f1szZPrhJkcXDqrUUY59V95`). Candidate and public checks passed: homepage links to the fallback, listing pages show 24 products, detail and empty search render, a sampled approved R2 image returns 200, and fallback product pages have no stock, variants or purchase controls. Node 22 harness and production build passed. Live API readiness is still 503.
- [x] Implement bounded public queries and caching on `fix/catalog-query-egress` (not deployed). Results below.
- [ ] Validate and cut over to the isolated production database; monitor transfer and verify scheduled recovery.

## Validation

- Run focused catalog repository/service tests against PostgreSQL and the frontend acceptance harness. Compare visibility, availability, search, sort ties, totals, facets, price bounds and empty results against the current public contract.
- With the same fixture and bounded request sequence, measure database-to-API transfer and query counts before/after for home, listing, detail, cart offers and account. Require no full-catalog materialization on these request paths and no database reads on a warm public cache hit. Report actual reduction and projected transfer with headroom before cutover.
- Simulate dependency unavailability outside production: browse remains usable or shows a scoped message; login and checkout never use static data as live authority. Test Sandbox payment, signature handling, stock validation, and automatic recovery/reset after restoring the live database.

## Query egress results (step 2 + 3)

Harness: `tests/egress/measure-db-egress.ts` from `chore/egress-measurement`, same synthetic catalog (686 products), disposable PostgreSQL 16, PostgreSQL protocol bytes without TLS. Before = `26e173d`, 2026-12-03.

| Flow | Before DB→API | After, uncached | After, repeat visit |
| --- | ---: | ---: | ---: |
| Home | 3,502,574 | 62,783 | 0 |
| Home as deployed (`a0524b6`, 7-page fan-out) | 24,522,288 | replaced by Home | |
| Category listing | 3,507,892 | 101,535 | 96,217 |
| Brand directory | 3,502,574 | 8,725 | 0 |
| Product detail + related | 24,531,488 | 181,443 | 181,443 |
| Cart offers | 24,518,018 | 114,993 | 0 |
| Quick-buy product | 13,470 | 13,470 | 13,470 |
| Mi cuenta (4 favorites) | 24,589,669 | 124,634 | 124,634 |

No storefront flow reads the full catalog. The harness still has a reference row that calls the all-pages adapter directly (about 3.0 MB); no storefront caller uses it, and a frontend harness enforces that.

Projection (assumed traffic, not measured): one uncached visit through home, a listing, a product and cart offers is about 461 KB, so 5 GB covers about 10,800 such visits per month; 100 per day is about 1.4 GB. Search, filtered listings and product pages are not cached, so crawler traffic is the main remaining risk: about 50,000 uncached listing views would use the whole allowance. Check the Neon transfer trend after cutover.

Caching: successful anonymous reads of categories, brands and a finite set of listing keys live for 60 seconds per Next.js server instance. Failures and expired entries are never replayed. Checkout, account and admin reads stay uncached.

Semantics: facets, price bounds, totals, ordering and items are compared with the previous in-memory implementation on PostgreSQL (`public-catalog-read.parity.spec.ts`, set `PUBLIC_CATALOG_READ_TEST_DATABASE_URL` to a disposable loopback database). Search casing now follows PostgreSQL ICU. Related products come from best-selling category, then brand, listings.
## Final Implementation Outcome

Pending. Query and caching changes are implemented on a branch; nothing from them is deployed.
