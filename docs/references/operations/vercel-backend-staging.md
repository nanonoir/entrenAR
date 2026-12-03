# Vercel backend staging (NestJS API)

Procedure for a separate Vercel Hobby project serving the NestJS API. Deployed as `entrenar-api-staging` (see the ExecPlan progress for evidence). Context: [ExecPlan](../../exec-plans/completed/production-showcase.md), [PRD](../prds/production-ready.md). The Docker host path ([runbook](./backend-host-runbook.md)) and local Compose are unchanged.

## Project settings

- Use a separate Vercel project with **Root Directory `backend/`**. Keep the `backend/vercel.json` settings: the NestJS preset detects `src/main.ts` and packages it as a single Vercel Function pinned to `gru1` (next to the Neon São Paulo database).
- The checked-in build command marks the source as Vercel staging before the builder bundles it. It also runs `prisma generate` with a build-only placeholder `DATABASE_URL` and runs `nest build`. Do not override the command or deploy an artifact made by a regular local build. If reproducing the Vercel build locally, use a disposable checkout: the command rewrites the marker in that checkout.
- Use a [Vercel CLI version that supports NestJS](https://vercel.com/docs/frameworks/backend/nestjs) (>= 48.4.0).
- Promoting a deployment to Production requires the owner's Vercel 2FA; redeploying an existing deployment does not.

## Runtime profile (code-enforced)

The Vercel build marker selects the Vercel profile even when **Automatically expose System Environment Variables** is off. `VERCEL=1`, when present, also selects it. These settings are always forced, whatever the runtime variables say:

- `SHOWCASE_MODE` on.
- Payment workers disabled (no resident `setInterval` timers; they would also keep Neon awake).
- Swagger off (`NODE_ENV=production`).

**Default (closed):** all Mercado Pago settings are discarded before validation, including partial or malformed credentials and Sandbox pins. No checkout payments or outbound provider calls.

**Explicit Sandbox opt-in (only exception):** `SHOWCASE_SANDBOX_PAYMENTS=enabled` (exact value; anything else or absent keeps the closed default). It lets the `MERCADOPAGO_*` settings through only if `MERCADOPAGO_ENVIRONMENT=test` and `MERCADOPAGO_SHOWCASE_ACCESS_TOKEN_SHA256`, `MERCADOPAGO_SHOWCASE_PUBLIC_KEY` and `MERCADOPAGO_SHOWCASE_PUBLIC_KEY_SHA256` match the existing pin policy. Otherwise (including `production`) the integration stays unavailable, the backend still starts and a secret-free `showcase_sandbox_payments_closed` warning is logged. The pins prove which credentials are configured, not that they are Sandbox credentials: obtain and verify them independently from the Mercado Pago test credentials. Card payments additionally need the QStash scheduler; without it admission rejects new payments.

Ordinary local and Docker builds do not set the marker. For a local showcase with card payments, explicitly set `SHOWCASE_MODE=true` and follow the verified Sandbox opt-in in the [Mercado Pago runbook](./mercadopago-runbook.md). The transitional Docker host profile remains closed as documented in its own runbook.

## Scheduled work

- The showcase reset can run as the CLI command `showcase:reset` or through the daily Vercel Cron.
- The cron (`0 6 * * *`, `GET /api/v1/internal/scheduler/cron`) is registered in `backend/vercel.json`. It requires `Authorization: Bearer <CRON_SECRET>` (at least 32 characters) and returns 404 unless at least one gate is enabled. The gates are independent: `SHOWCASE_RESET_CRON_ENABLED=true` (reset), `PAYMENT_FALLBACK_CRON_ENABLED=true` (bounded daily payment sweep) and `PAYMENT_SCHEDULER_ENABLED=true` (QStash delivery and recovery). Vercel Hobby runs the cron at most once a day, within a window of about an hour, best effort and without retries.

## Environment variables

Set `DATABASE_URL` in Vercel to the **Neon pooler URL for `entrenar_runtime`**, never the database owner URL or `DIRECT_DATABASE_URL`. Keep the owner’s direct connection outside Vercel, for migrations and operator-run release commands (including baseline capture). Use separate credentials for each environment.

1. Apply the release migrations as the migration owner (see README “Migraciones de release”). Connect directly as that same owner and run `psql -f backend/prisma/ops/runtime-role.sql` from the repository root, using the operator’s private connection configuration. Create the role with this SQL rather than the Neon UI, which can attach elevated role memberships. If the script reports existing grants, ownership or memberships that violate the policy, resolve them before continuing.
2. In a private `psql` session, set the runtime password with `\password entrenar_runtime`. Use it to configure the pooled runtime URL in Vercel. Keep the password out of source and command history.
3. Run `psql -f backend/prisma/ops/verify-runtime-role.sql` on the target database. It fails if the runtime can write to either seal table, owns tables, or has elevated role attributes or memberships. Rerun provisioning and verification after migrations, before deploying. New ordinary tables inherit runtime DML grants from the migration owner; any new restricted table needs an explicit exception before it goes live. The runtime does not access `_prisma_migrations`; only the release process needs it.

Also set `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `ADMIN_GATE_SIGNING_SECRET`, `CORS_ORIGINS`/`FRONTEND_URL`, and the demo CRM identity variables listed in `backend/.env.example`. Mercado Pago secrets belong only in the Production environment of the staging/production project, and only with the Sandbox opt-in above. Never give Preview environments database or payment credentials.

## Verification

Verified on 2026-12-02 on `entrenar-api-staging` (closed profile):

- `GET /api/v1/health/live`, `/health/ready` and `/health` return 200 (`database: up`), served from `gru1`.
- Admin routes return 401 without a session; scheduler and webhook routes return 404 while disabled.
- CORS allows only the configured frontend origin, with credentials.

Still pending: `GET /api/docs` 404, payment endpoints with a valid payload, Sandbox opt-in behaviour, and the absence of payment worker activity in runtime logs.
