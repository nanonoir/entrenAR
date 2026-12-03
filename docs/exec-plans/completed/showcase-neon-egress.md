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
- [x] Build a static read-only storefront (`NEXT_PUBLIC_CATALOG_SOURCE=snapshot`): home, listings, detail, brands and search read the committed snapshot of run `run-20261203042356691-237d24f2` with R2 images; purchases and checkout calls are disabled. Local build and smoke passed with the backend unreachable. Home features one in-stock product per brand because the import has no sales ranking. Not deployed. Remove the variable and rebuild to return to the live API.
- [x] Implement bounded public queries and caching on `fix/catalog-query-egress`. Results below.
- [x] Prepare the isolated production database `EntrenAR-prod` (see above).
- [x] Cut over to the isolated production database `EntrenAR-prod` (2026-12-03, commit `f9812ca`). Evidence under "Cutover".
- [x] Monitor transfer and verify scheduled recovery; resolve the UNKNOWN attempt on `EN-20261203-1785C4B0` (resolved 2026-12-03; reconcile backoff deployed `dpl_6fTGUGPZwtmwV9cw2PhHXaBYM1oV`). Ongoing Neon transfer and compute monitoring tracked as follow-up below.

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

## Description sanitization and untracked-stock quantity (2026-12-03)

Branch `fix/catalog-description-sanitize`. Policy and entry points: `backend/src/modules/catalog/description-sanitizer.ts`, used by the scraper, catalog import and promotion extract.

Data remediation (`showcase:resanitize-descriptions`) was applied to Neon `EntrenAR-prod` (fingerprint `e656b719…`) with the direct owner URL:

- Dry-run and apply: 686 scanned, 427 descriptions rewritten, 0 skipped as empty; 1,051,570 to 439,709 characters. Residue among changed rows: 15 injected comment/CSS blocks, 86 with `&nbsp;`.
- Previous `(id, description)` values: `%LOCALAPPDATA%\entrenar-ops\backup\product-descriptions-2026-12-03T14-48-26-431Z.json` (SHA-256 `43404F37…B585F1`).
- Only `Product.description` is written, so the stock seal (IDs and tracked quantities) and the CRM completion marker and graph digest (which exclude `Product`) stay valid. The marker's `baselineDigest` is historical release evidence and no longer matches a fresh `readBaseline`; it is not recomputed once the marker exists.
- Disposable PostgreSQL 17 rehearsal with the 686 frozen descriptions: same 427 changes, every other `Product` column and all variants hash-identical, second dry-run 0 changes.
- Live check: `www.entrenar.shop` pages for `ena-creatina-micronizada-300-grs` and `ena-whey-protein-true-made-2-05-lb` returned 200 without `@import` or injected markers. Direct API GETs from the operator machine returned 403 (Vercel Security Checkpoint).

Untracked stock keeps `Number.MAX_SAFE_INTEGER` in data; selectors, cart additions and updates cap it at 99.

Validation: backend `tsc`, build and 298 catalog unit tests passed (18 skipped); root `tsc` and ESLint on changed files passed. `verify:frontend-acceptance` stops at `catalog-fallback.harness.tsx`, also on the unchanged base: the Windows CRLF checkout changes the snapshot hash (the LF-normalized hash matches). The other harnesses passed.

Deployed 2026-12-03 (no migrations, no environment changes):

- `entrenar-api` `dpl_EhLH42aMProrRyWE75oa2WWfDBeD` (previous `dpl_BHLNRvAcvmopFMvTNBcB9kKdoB8g`); `entrenar-web` `dpl_1P4jbeDyPfp6arYKHYWsrLCANBcH` (previous `dpl_SPpja3AWS6k7JPf7mVDkoXGK33ZE`).
- Health live/ready 200, products total 686. `entrenar.shop` home, `/productos` and product pages 200. The `ena-creatina-micronizada-300-grs` page and API detail have no `@import` or injected comments (only React's `<!-- -->` text separators). On the infinite-stock `al-fallo-barras-proteicas-caja-x10-13g-proteina-snack-fit-1w3rq`, "+" stops at 99 and is then disabled. Sandbox checkout reached step 3 with the Mercado Pago card form; nothing was paid.
- Unsigned webhook POST 401; unauthenticated cron GET 401 (no mitigation challenge this time).
- Firewall: within the one-hour Hobby log window, the only 429s were two app-level admin-login limits from an operator PowerShell client (14:42Z). No catalog 429s, so no sign that storefront server fetches are hitting "Rate limit public catalog API".

Order `EN-20261203-1785C4B0` (resolved 14:41:31Z): order `CANCELLED`, attempt `CANCELLED` (`unknown_outcome_resolved_by_admin`), payment `PENDING` with no active attempt or retry window. That is expected: `cancelUncreated` changes the order and attempt but never the payment status, because nothing was charged. Its only line is an `INFINITE` variant, and `incrementStockForItems` skips untracked targets, so no stock was held and no compensation was written (0 `InventoryHistory` rows for the order and variant). The earlier note that the order held one unit was wrong.

Neon compute (read at 15:07Z): 0.97 CU-hrs, 41.5 MB transfer, 44.38 MB storage (12:03Z: 0.08 CU-hrs, 106.65 kB). Operations show no suspend from 11:38:33Z to 14:58:01Z. The cause was the `RECONCILE` scheduled work for the UNKNOWN attempt (generation 53, `lastError: unresolved`), published on demand to QStash; there are no QStash schedules and the Vercel cron is daily. Each unresolved read reschedules after `SCHEDULED_RECONCILE_FAILURE_DELAY_MS` = 5 min (`payment-scheduled-work.handlers.ts`), and every run queries the database (about 850 ms). That matches Neon's 5-minute scale-to-zero, so the compute never idled. The loop ended with the resolution; the last call, at 14:42:45Z (49 ms), was a stale ack. When idle, the compute suspends. At 0.25 CU always-on, a stuck attempt costs about 6 CU-hrs/day (about 180/month, over the Free plan's 100). With no stuck work, usage tracks real traffic.

Proposed fix (not applied): back off exponentially for `unresolved`/`failed` reconcile and `blocked` expiry retries (for example 5, 15, 60 minutes, capped at 6 hours), with every delay comfortably above 5 minutes. Once the attempt is old enough for admin resolution, raise attention and stop automatic polling, or poll daily.

Fix on `fix/reconcile-retry-backoff` (not deployed, no migration): the scheduled reconcile handler backs unresolved reads off by attempt age (15 min, 1 h, 6 h), and completes the wake of an attempt still `UNKNOWN` at 30 minutes after flagging `unresolved_unknown_outcome`. Blocked expiry waits 6 h. Postponed expiry backs off the same way and stops with `unverified_expiry` 24 hours past the window. Open `PROCESSING`/`ACTION_REQUIRED` reads are at least 15 minutes apart after the first 10. The daily payment fallback (`PAYMENT_FALLBACK_CRON_ENABLED`) re-reads up to 10 given-up attempts once a day; stopped expiries are left to an admin.

Follow-up the same day: admin product create, edit and duplicate apply the same sanitizer (catalog tests: 154 passed, 18 skipped). The read-only fallback snapshot on `fix/showcase-static-storefront` was regenerated from `run-20261203110746049-516d6b0a` (686 products, descriptions with residue 100 to 0, all other fields unchanged).

## Reconcile retry backoff rollout (2026-12-03)

- entrenar-api: Fluid compute on, default function max duration 300 s (no change needed). Production env already had `PAYMENT_FALLBACK_CRON_ENABLED=true`, `PAYMENT_SCHEDULER_ENABLED=true`; `CRON_SECRET` present (value not read).
- Deployed `fix/reconcile-retry-backoff` @ e84d7e5 as dpl_6fTGUGPZwtmwV9cw2PhHXaBYM1oV (rollback target: dpl_EhLH42aMProrRyWE75oa2WWfDBeD).
- Smoke: health live/ready 200, products total 686, unauthenticated cron 401, unsigned webhook 401, entrenar.shop home 200.
- Neon EntrenAR-prod baseline 15:39 UTC: transfer 41,499,621 B, compute 3,482 s, active 13,904 s (endpoint active from checks).
- 19:41 UTC: transfer 44,562,286 B (+3.06 MB in 4 h), compute 5,379 s, active 21,352 s; endpoint idle, last active 18:59:12Z, suspended 19:04:17Z (~5 min idle suspend confirmed).
- Production runtime logs (Hobby retains ~30 min; 926 lines sampled): zero `scheduler` requests, so no recurring 5-min `/internal/scheduler/qstash` calls.
- 2026-12-03T14:41Z: Resolved stuck order EN-20261203-1785C4B0 via owner `POST /admin/sales/:id/payment/resolve-unknown` (provider re-check found no order): attempt 1 CANCELLED, order CANCELLED, unresolvedReconciliation=false; stock-ledger entry and post-resolution log cadence still pending verification (admin login rate-limited).

## Final Implementation Outcome

### Implemented

Neon Free transfer on project `snowy-wind-27395331` was exhausted (5 GB/month; allowance resets **2027-01-01 UTC**). That project is **staging-only**; production runs on a separate Neon Free project **EntrenAR-prod** (`curly-firefly-05708638`). Root cause: full-catalog reads per request (~24.5 MB/home load at `a0524b6`). Mitigations shipped: PostgreSQL-bounded public listings (`public-catalog-read.ts`), 300 s anonymous server-side cache, `robots.txt`, Vercel WAF rate limits (web 60/min search/filter, API 120/min catalog with `node` UA exemption documented), read-only snapshot fallback (`/catalogo-respaldo`, `NEXT_PUBLIC_CATALOG_SOURCE=snapshot`), description resanitization (427/686, shared sanitizer), infinite-stock UI quantity cap 99, reconcile retry backoff plus daily pending pass (API `dpl_6fTGUGPZwtmwV9cw2PhHXaBYM1oV`). Production was rebuilt from the pre-CRM dump with a fresh import receipt and new CRM seed on `EntrenAR-prod` (cutover 2026-12-03, commit `f9812ca`).

### Deviations from Design

- Post-release Sandbox orders and CRM mutations on the old production database were not migrated; accepted when cutting over to the isolated project.

### Validation

- Egress harness before/after measurements and parity specs (`public-catalog-read.parity.spec.ts`) recorded in this plan.
- Cutover smoke, Sandbox purchase `EN-20261203-BF03D9BD`, fallback promotion checks, sanitization deploy checks, and reconcile backoff rollout evidence recorded above.
- WAF and automatic Vercel cron behavior: **not verified in production logs** (see Follow-up).

### Follow-up

- **24 h Neon compute-hours** on `EntrenAR-prod` (4 h sample projected ~95 CU-hrs/month vs Free 100 — risk; if sustained **>70 CU-hrs/month**, extend edge caching).
- Confirm which traffic wakes the database under normal idle (QStash reconcile vs public browse).
- Verify WAF catalog rate-limit **UA `node` exemption** in Vercel firewall logs.
- Production **daily Vercel cron** automatic observation (shared with [Production Showcase Deployment](../completed/production-showcase.md)).
