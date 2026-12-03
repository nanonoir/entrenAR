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
- [ ] Implement bounded public queries and caching.
- [x] Prepare the isolated production database `EntrenAR-prod` (see above); not connected to any deployment.
- [ ] Validate and cut over to the isolated production database; monitor transfer and verify scheduled recovery.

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

## Final Implementation Outcome

Pending. Diagnosis and planning only; no production changes made.
