# Production Showcase Deployment

## Objective

Publish EntrenAR at `https://entrenar.shop` as a personal showcase that does not conduct real commerce and adds no recurring infrastructure cost.

## Context

The [PRD](../../references/prds/production-ready.md) defines the acceptance criteria. The current stack includes a Dockerized NestJS backend, Prisma migrations, persistent payment workers, and a one-shot showcase reset with systemd units. These artifacts are not evidence of a deployed service. Worker polling at the current cadence conflicts with Neon auto-suspend.

## Scope & Non-Goals

Deliver production hardening, sanitized catalog migration, infrastructure, CI/CD, and independent release verification. No live payments, real fulfillment, paid upgrades, local database mutation, or public import of private data or unapproved media.

## Execution Plan

1. Reconcile baseline and settle hosting, payment scheduling, reset semantics, and demo authorization; refine the PRD and record the relevant contracts.
2. Implement and review isolated work units: database/release configuration and data transfer; demo authorization and checkout isolation; payment scheduling and reset; delivery automation.
3. Provision only verified zero-additional-cost resources; apply migrations and load allowlisted data into isolated validation infrastructure before production.
4. Run pre-release checks and deployed acceptance. Verify rollback and restore before production promotion; verify public domains after promotion.

## Decisions & Rationale

- Keep Neon on Free; use separate runtime and operational database connections. Do not introduce keep-alives or send production credentials to preview environments.
- Do not activate the public CRM or checkout until server-side restrictions are validated independently. Do not publish imported media without evidence of authorization.
- Vercel terms §4 permit personal or non-commercial use. Keep deployments strictly within the personal, non-commercial showcase scope. The target personal workspace displays Hobby.
- The owner approved separate Vercel Hobby projects for Next.js and NestJS, and a daily reset instead of hourly. The Docker staging configuration is not the production target. Use persisted deadlines and durable invocations rather than relying on in-process timers or polling idle Neon. Retain the existing claim and reconciliation guarantees. Reuse reset logic and defer inventory changes that overlap unresolved reservations.
- Evaluate QStash Free as the only delayed-delivery broker, with one daily Vercel Cron for bounded recovery and reset. Treat the broker as a wake-up signal, not a state authority. Gate acceptance on quota and retry headroom, measured expiry timing, fail-closed admission, and recovery across commit and delivery failures. Do not provision a paid plan or enable public payments before acceptance.
- Daily reset over HTTP: `GET /api/v1/internal/scheduler/cron` (bearer `CRON_SECRET`) runs the reset only with an explicit `SHOWCASE_RESET_CRON_ENABLED=true` (default off), independently of `PAYMENT_SCHEDULER_ENABLED` and of the payment registry; recovery and reset fail independently. Single-flight uses a transaction-scoped advisory lock (`pg_try_advisory_xact_lock`) on the reset's own transaction, so it is safe through PgBouncer and a direct connection alike; no session lock or second connection is used. The daily cron is registered in `backend/vercel.json` (`/api/v1/internal/scheduler/cron`, `0 6 * * *`, one run per day for Hobby); it answers 404 until a cron capability gate and a `CRON_SECRET` of at least 32 characters are set (covered by `scheduler.controller.spec.ts`). On Vercel, Sandbox card payments are opt-in only with `SHOWCASE_SANDBOX_PAYMENTS=enabled` plus `MERCADOPAGO_ENVIRONMENT=test` and the three pins; any missing or mismatched value, or `production`, keeps the integration unavailable (fail-closed, backend still starts, secret-free warning log). Workers stay off and admission remains closed without a configured QStash scheduler.
- The owner approved the revised FR-06: retain the original public Brick without demo notices or prefills, enforce Sandbox-only processing, and document test-card use separately. Sandbox does not prevent real card data entry; EntrenAR must not receive or store raw card data.

## Progress Tracking

- [x] Read PRD and run five parallel baseline explorations.
- [x] Create a task branch without editing the user's PRD.
- [x] Implement and independently review the Neon migration command (`a66280a`): direct-only URL, strict TLS and locked local CLI. Focused validation: 48 tests and backend build passed; live Neon validation pending.
- [x] Provision the EntrenAR project on Neon Free (AWS São Paulo, PostgreSQL 16). No application data loaded.
- [x] Create the isolated Neon `staging` branch and the dedicated Vercel Hobby backend staging project. The first Vercel build succeeded; runtime liveness returned HTTP 500 because startup configuration was incomplete. Staging auth secrets are configured; the pooled `DATABASE_URL` is still missing.
- [x] Scope the pooled staging `DATABASE_URL` (Secret, Production of `entrenar-api-staging` only); previews hold no database credentials. Removed the staging branch expiration and fixed its compute at 0.25 CU (scale-to-zero 5 min, not configurable on Free).
- [x] Apply the 21 migrations to Neon `staging` (2026-12-02) through `db:migrate:deploy` with a direct URL (`sslmode=require&sslaccept=strict`), after verifying endpoint `ep-muddy-term-b6oklr93` (São Paulo, non-pooler). The direct URL was never stored in Vercel or on disk.
- [x] Deploy `7bc359b` to `entrenar-api-staging` (Functions pinned to `gru1`): liveness, readiness and database health return 200; admin routes return 401; scheduler and webhook routes return 404 while disabled; HSTS, CSP and nosniff present. Promotion requires the owner's Vercel 2FA.
- [x] Add GitHub Actions CI (frontend lint scoped to `src tests`, tsc, acceptance harness; backend build and unit tests).
- [x] Rebuild the catalog source. The owner's local database no longer exists (the machine was reformatted), so the read-only extraction cannot run. The owner authorized re-scraping and confirmed publication rights. The parser was adapted to Tiendanube's quoted NubeSDK state (`29ec3f2`). Run `run-20261202221657454-b7bb13f9` is PREPARED: 686 products accepted, 29 excluded by the existing rules, 4,254 images.
- [x] Create the isolated R2 bucket `entrenar-showcase-assets` (Standard class, public r2.dev URL for staging) and an Object Read & Write token scoped to that bucket only. `entrenar-assets` is untouched. Credentials are stored DPAPI-protected outside the repository.
- [x] Add the explicit Sandbox opt-in for the Vercel profile and register the daily cron (`ae4daa1`, reviewed and approved). Record the data-baseline design (`dda2724`).
- [x] Upload and verify 4,254 R2 objects, sync 60 categories, pass preflight, and import into Neon `staging` (target fingerprint `b03efd33…`): 686 products, 1,169 variants, 4,254 images, and 2,230 category links. Verify the API reports 686 products; storefront and image delivery acceptance remain pending.
- [x] Apply the 22nd migration on Neon `staging`, configure Sandbox-only demo commerce, and restore a pre-CRM backup into disposable PostgreSQL 16. The read-only digest matched staging (`378a6ac1…`).
- [x] Generate synthetic CRM on Neon `staging`. After the original 120-second timeout, `fbdf78f` widened only the Neon release budget. Preflight matched the restored digest and confirmed no completion marker. Generation took 258 s (20 customers, 80 orders, 3 suppliers, 4 purchases, 6 coupons, 8 abandonments). An exact rerun with the database connection set read-only returned `already-generated`.
- [x] Implement the data-baseline units: release target and admins, hosted reset, promotion artifacts, FR-08 demo reads, demo commerce, CRM in place, and release wiring.
- [x] Seal stock for 875 staging variants and verify capture returns `existing` on rerun. Provision both staging admins. Apply and verify the least-privilege role grants and confirm the runtime role can read the seal through the Neon pooler over verified TLS.
- [x] Bind the staging Vercel backend to the verified runtime role and stock seal. Both staged admin logins work against the deployed API: demo returned 20 synthetic customers and 403 on CSV export; owner export returned 200.
- [x] Promote staging frontend and backend from `fbdf78f`. Readiness and checkout responded 200. The API reported 686 products and a sampled R2 image returned 200; the storefront rendered R2 image URLs.
- [x] Configure staging QStash and Mercado Pago Sandbox. Verify the token belongs to the Argentine test seller, the same verified public key is in the served checkout bundle, and the test seller callback points to the staging backend. No live credentials configured.
- [x] Verify a deployed Sandbox rejection and same-order retry (`EN-20261203-FD568B9D`): the first attempt was rejected; the second was approved; the order and payment reached `CONFIRMED` / `PAID` for ARS 21,999. PostgreSQL recorded a processed signed notification for the first attempt and QStash-backed work publications. This does not replace the interrupted-publication and expiry acceptance checks.
- [x] Verify detached Sandbox expiry (`EN-20261203-34A0132D`): with the shopper tab closed, QStash-backed work completed 2,494 ms after its persisted deadline, cancelled the order and produced one exact compensation for its one deduction.
- [x] Verify the deployed authenticated cron endpoint: the first manual invocation completed the showcase reset and recovery; the second skipped the duplicate reset for the same UTC day. A separate automatic staging invocation from `vercel-cron/1.0` returned HTTP 200 at 06:21:31 UTC on 2026-12-03 (`nmsbb-1796278891153-220351092dc1`). The Free plan no longer retained the application log, so this verifies the automatic request, not its individual reset result.
- [x] Smoke-test the mobile storefront and complete a Sandbox payment at 390 × 844 px (`EN-20261203-AA730B44`): tokenization and payment returned 201, the order endpoint returned 200, and the shopper saw an approved payment for ARS 43,998. The associated QStash message reached the consumer with HTTP 200 on the first attempt.
- [x] Observe Neon staging compute `Idle` at 0.25 CU after the last payment test, with no browser left open. The QStash US Free account allows 1,000 messages per day; its logs showed five staging messages delivered with no retries, each capped at two retries. This establishes headroom for the observed test traffic, not sustained public traffic.
- [x] Exercise post-commit publication interruption and recovery on disposable Neon branch `qstash-pub-lab` (`br-shy-scene-b6z6gbzi`, endpoint `ep-morning-unit-b695w670`), deleted afterward. Synthetic order `EN-20261203-AB167C72` was the only order. QStash admission for reconcile generation 1 returned 201. The first post-commit expiry publication for generation 1 (`cxWpTuWUPqhAV2CpV1-nLQ`) was rejected locally while `publishedGeneration` was still 0. Unmodified recovery republished that same generation (201) and set `publishedGeneration` to 1. Both QStash callbacks were delivered with HTTP 200. The expiry work completed at 2026-12-03T06:46:24.389Z, 3,967 ms after deadline 2026-12-03T06:46:20.422Z, on its single attempt. The order became `CANCELLED`, and the ledger had exactly one compensation (`delta` +1, `SALE_CANCELLATION_RESTORATION`) linked to the checkout deduction. The QStash US user is Free with a 1,000 message daily cap; its monthly series moved from 6 to 8 after these two accepted messages. No Vercel project was created. The fault harness stayed on worktree `lab/qstash-pub-261203` and was not committed.
- [x] Verify production webhook credentials and routing independently of staging. Sandbox payment `EN-20261203-D8138626` was approved; Mercado Pago delivered `order.processed` with HTTP 200 to `entrenar-api.vercel.app`; an unsigned webhook returns 401. The automatic daily Vercel cron observation remains open.
- [x] Confirm Neon `production` is a distinct PostgreSQL 16 branch with zero `public` tables using a read-only query. Prepare fresh catalog run `run-20261203042356691-237d24f2` from the frozen source, with identical manifest/file digests and no staging approvals or import receipt. Read-only R2 reconciliation verified all 4,254 objects.
- [x] Apply 22 production schema migrations over the separately verified direct Neon endpoint. Sync 60 categories, pass preflight, and import 686 products, 1,169 variants, 4,254 images and 2,230 category links under the fresh production receipt. Use this receipt for all subsequent release commands.
- [x] Create separate `entrenar-api` and `entrenar-web` projects in Vercel Hobby and configure the base deployment settings with independent authentication secrets. No deployment, payment activation or custom domain yet.
- [x] Restore the pre-CRM production backup into disposable PostgreSQL 16 and confirm the baseline digest matches. Generate the production-specific synthetic CRM (20 customers and 80 orders), verify an exact rerun, seal stock for 875 variants and provision two admins.
- [x] Apply and verify the production runtime role grants. Verify its pooled TLS login and read access to the stock seal, then bind the production Vercel API settings to that pooled role and seal only. The direct owner connection is not in Vercel.
- [x] Deploy the frontend staging project `entrenar-web-staging` with API data sources. The catalog requires `NEXT_PUBLIC_CATALOG_API_BASE_URL`, which has no fallback. Backend CORS is restricted to the staging origin.
- [x] Deploy production API `a0524b6` to `entrenar-api` (functions `gru1`, `dpl_FRbjuxW1Tsj5frMut6NU8uAdxPoA`). Liveness, readiness and database health returned 200; admin customers returned 401; docs returned 404. HSTS, CSP, nosniff, SAMEORIGIN and no-referrer are present. Catalog total is 686 and images use the existing public r2.dev host. CORS allows `entrenar.shop`, `www.entrenar.shop` and `entrenar-web.vercel.app`. No 2FA prompt.
- [x] Deploy `entrenar-web` with API data sources, catalog base `https://entrenar-api.vercel.app/api/v1`, mock admin flags off, and an independent admin-gate secret. `https://entrenar.shop` rendered a product page and R2 images; a sampled image returned 200 `image/webp`.
- [x] Instant-rollback `entrenar-api` to `dpl_C8xam6hKxTKcCPQJs4MnAfXygVJK` and back to `dpl_8Bz3HSdRVsyAjsxSVC6z7cKDUSTr`. Health stayed 200. No 2FA. The web project had one deployment, so it was not rolled back. Later promotions moved the API alias to the scheduler deploy and then the Sandbox deploy.
- [x] Enable the production scheduler gates and QStash publish-on-demand on the same Free US account. That account has zero schedules, matching staging. Unauthenticated cron returns 401 and an unsigned QStash POST returns 401. Vercel cron remains `0 6 * * *`. The daily invocation was not fired.
- [x] Attach `entrenar.shop` and `www.entrenar.shop` to `entrenar-web` with DNS-only apex A records and a www CNAME. The existing `api-dev` tunnel and `assets` R2 records were left unchanged. Both hosts return HTTPS 200; certificates are valid through 2027-03-03.
- [x] Point TestApp-ac3d1d15 production webhook at `https://entrenar-api.vercel.app/api/v1/payments/mercadopago/webhooks`. Sandbox only; an unsigned POST returns 401. Checkout `EN-20261203-D8138626` was approved for ARS 23,499. Mercado Pago recorded `order.processed` HTTP 200 to `entrenar-api.vercel.app` (`ORDTST01M8X9M0NZQZ3TD503NQWD14XB`).

## Validation

### Interrupted-publication staging exercise

Use a disposable, free-tier-only deployment and database containing synthetic fixtures. Put any fault harness on an isolated worktree; never add an operator-triggered fault route or flag to a release candidate. For one known synthetic order, allow QStash admission, reject only the first post-commit expiry publication, and let the unmodified recovery path run. Capture the committed expiry generation before publication, the recovery of that same generation, the authenticated delivery outcome and exactly one linked stock compensation. Clean up only the resources created for this exercise. Stop if the project or database cannot be unambiguously isolated, or if the provider requires paid capacity.

**Deployed exercise passed:** in a disposable Vercel backend and Neon database, synthetic order `EN-20261203-67ADDEF2` left expiry generation 1 committed with `publishedAt` unset. Recovery published that generation without editing database rows. QStash delivered it with a valid signature and got HTTP 200 on the first attempt (`mqmwg-1796290629305-248f4929d500`). The order was cancelled 7.781 s after its persisted deadline, with one compensation linked to the original deduction. Only two QStash Free messages were used; the disposable Vercel project and Neon database were removed.

### Backend CI gate

Resolved the five failing backend suites from GitHub Actions run `47035817538` in `31eb28f`. Real commands still bootstrap runtime configuration, test fixtures supply guard dependencies, and cutover preserves scheduler/reset rows and blocks deletion of catalog objects referenced by a sealed baseline. The focused checks and independent review passed; CI run `47040470893` passed both jobs without deployment credentials.

Run focused tests on the feature branch and repository pre-PR checks targeting `main`. In isolated infrastructure verify schema constraints, catalog reconciliation, backup restore, private-owner and demo access, Sandbox checkout on desktop/mobile, webhook processing, expiry and compensation, reset concurrency, and observed Neon idle compute. Record results and rollback evidence before promotion.

Record deployed evidence in order: (1) backend liveness and readiness on the isolated Neon branch, (2) sanitized catalog counts and references plus mobile/desktop storefront smoke, (3) actual Sandbox approval and rejection/retry through the promoted candidate and CRM, (4) signed webhook delivery and task recovery after interrupted publication, with exactly-once stock compensation and expiry latency measured without a browser open, (5) daily cron execution plus duplicate suppression, (6) Neon auto-suspend, provider quota headroom, and rollback. Local tests are supporting evidence, not a substitute for these checks.

## Final Implementation Outcome

### Implemented

Production is live at `https://entrenar.shop` (web) and `https://entrenar-api.vercel.app` (API) with Sandbox-only card payments, daily showcase reset wiring, QStash-backed payment scheduling, sealed baseline and hosted reset, and GitHub Actions pre-merge gates. Staging and production deployed acceptance evidence are recorded in this plan (catalog, Sandbox checkout on desktop and mobile, webhooks, expiry and compensation, manual cron reset with same-day duplicate skip on staging, rollback on API, custom domains). The interrupted-publication exercise passed in disposable infrastructure (`EN-20261203-67ADDEF2`) and in the committed fault harness (`EN-20261203-AB167C72`). Independent review accepted the release; the owner authorized merging PR #215 to `main` before the automatic production cron observation completes. The owner approved one draft PR above the normal 600-line limit (12,754 authored code and test lines, +12,433 / −321, excluding documentation and lockfiles) so reviewers can compare deployment and verification as one unit.

### Deviations from Design

- `api.entrenar.shop` was not attached; the API remains on `entrenar-api.vercel.app`.
- Production web rollback was not exercised at initial promotion; rollback was exercised later via read-only catalog fallback promotions during the Neon transfer incident.
- Hosted daily reset restores inventory to the sealed baseline per the [data-baseline design](../../design-docs/2026-12-02-production-showcase-data-baseline.md), not a full catalog re-import.

### Validation

- Deployed staging and production checks recorded in Progress Tracking and Validation sections above.
- Backend CI run `47040470893` passed after suite fixes.
- Interrupted-publication acceptance: passed (deployed disposable run and committed harness).
- Automatic daily Vercel cron (`0 6 * * *`): staging observed (`vercel-cron/1.0`, 2026-12-03); **production automatic run not yet verified** (see Follow-up).

### Follow-up

- After the next **06:00 UTC** production cron: confirm an automatic `vercel-cron/1.0` invocation, `fallback.pending` reported for payment recovery where applicable, and same-day duplicate reset skipped.
- Neon transfer recovery and bounded catalog reads: [Restore the showcase and reduce Neon transfer](../completed/showcase-neon-egress.md).
