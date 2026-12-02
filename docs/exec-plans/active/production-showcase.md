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
- Daily reset over HTTP: `GET /api/v1/internal/scheduler/cron` (bearer `CRON_SECRET`) runs the reset only with an explicit `SHOWCASE_RESET_CRON_ENABLED=true` (default off), independently of `PAYMENT_SCHEDULER_ENABLED` and of the payment registry; recovery and reset fail independently. Single-flight uses a transaction-scoped advisory lock (`pg_try_advisory_xact_lock`) on the reset's own transaction, so it is safe through PgBouncer and a direct connection alike; no session lock or second connection is used. The cron is not yet registered in `vercel.json`.
- The owner approved the revised FR-06: retain the original public Brick without demo notices or prefills, enforce Sandbox-only processing, and document test-card use separately. Sandbox does not prevent real card data entry; EntrenAR must not receive or store raw card data.

## Progress Tracking

- [x] Read PRD and run five parallel baseline explorations.
- [x] Create a task branch without editing the user's PRD.
- [x] Implement and independently review the Neon migration command (`a66280a`): direct-only URL, strict TLS and locked local CLI. Focused validation: 48 tests and backend build passed; live Neon validation pending.
- [x] Provision the EntrenAR project on Neon Free (AWS São Paulo, PostgreSQL 16). No application data loaded.
- [x] Create the isolated Neon `staging` branch and the dedicated Vercel Hobby backend staging project. The first Vercel build succeeded; runtime liveness returned HTTP 500 because startup configuration was incomplete. Staging auth secrets are configured; the pooled `DATABASE_URL` is still missing.
- [ ] Scope the pooled staging database URL to the intended staging deployment, with no production Neon credentials in Vercel previews. Keep the direct URL out of Vercel runtime; use it only in the controlled migration environment after verifying the staging endpoint.
- [ ] Resolve deployment design and confirm account/resource access.
- [ ] Implement and independently review release changes.
- [ ] Provision, migrate, reconcile, verify, and promote.

## Validation

Run focused tests on the feature branch and repository pre-PR checks targeting `main`. In isolated infrastructure verify schema constraints, catalog reconciliation, backup restore, private-owner and demo access, Sandbox checkout on desktop/mobile, webhook processing, expiry and compensation, reset concurrency, and observed Neon idle compute. Record results and rollback evidence before promotion.

Record deployed evidence in order: (1) backend liveness and readiness on the isolated Neon branch, (2) sanitized catalog counts and references plus mobile/desktop storefront smoke, (3) actual Sandbox approval and rejection/retry through the promoted candidate and CRM, (4) signed webhook delivery and task recovery after interrupted publication, with exactly-once stock compensation and expiry latency measured without a browser open, (5) daily cron execution plus duplicate suppression, (6) Neon auto-suspend, provider quota headroom, and rollback. Local tests are supporting evidence, not a substitute for these checks.

## Final Implementation Outcome

Pending. No production deployment or data migration has taken place.
