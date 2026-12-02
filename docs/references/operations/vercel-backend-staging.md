# Vercel backend staging (NestJS API)

Procedure for a separate Vercel Hobby project serving the NestJS API. Nothing here has been deployed. Context: [ExecPlan](../../exec-plans/active/production-showcase.md), [PRD](../prds/production-ready.md). The Docker host path ([runbook](./backend-host-runbook.md)) and local Compose are unchanged.

## Project settings

- Use a separate Vercel project with **Root Directory `backend/`**. Keep the `backend/vercel.json` settings: the NestJS preset detects `src/main.ts` and packages it as a single Vercel Function.
- The checked-in build command marks the source as Vercel staging before the builder bundles it. It also runs `prisma generate` with a build-only placeholder `DATABASE_URL` and runs `nest build`. Do not override the command or deploy an artifact made by a regular local build. If reproducing the Vercel build locally, use a disposable checkout: the command rewrites the marker in that checkout.
- Use a [Vercel CLI version that supports NestJS](https://vercel.com/docs/frameworks/backend/nestjs) (>= 48.4.0).

## Runtime profile (code-enforced)

The Vercel build marker forces a closed staging profile even when **Automatically expose System Environment Variables** is off. `VERCEL=1`, when present, also selects this profile. Runtime variables cannot override it:

- `SHOWCASE_MODE` on.
- All Mercado Pago settings are discarded before validation, including partial or malformed credentials and Sandbox pins. No checkout payments or outbound provider calls.
- Payment workers disabled (no resident `setInterval` timers; they would also keep Neon awake).
- Swagger off (`NODE_ENV=production`).

Ordinary local and Docker builds do not set the marker. For a local showcase with card payments, explicitly set `SHOWCASE_MODE=true` and follow the verified Sandbox opt-in in the [Mercado Pago runbook](./mercadopago-runbook.md). The transitional Docker host profile remains closed as documented in its own runbook.

The showcase reset is a CLI-only command (`showcase:reset`) with no HTTP route, so it is not reachable on Vercel. No Vercel Cron is configured. Payment scheduling and reset scheduling are separate work units.

## Environment variables

Set per environment in the Vercel project (never commit): `DATABASE_URL` (pooled Neon runtime URL; never `DIRECT_DATABASE_URL`), `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `ADMIN_GATE_SIGNING_SECRET`, `CORS_ORIGINS`/`FRONTEND_URL`, plus the demo CRM identity variables listed in `backend/.env.example`. Do not set Mercado Pago secrets or give Preview environments production credentials. Release migrations run outside Vercel (see README "Migraciones de release").

## Verification (after a deployment, not yet performed)

- Verify a Preview built with **Automatically expose System Environment Variables** off.
- `GET /api/v1/health/live` returns 200 without querying PostgreSQL.
- `GET /api/docs` returns 404.
- Payment endpoints report the integration unavailable.
- Runtime logs show no payment worker activity.
