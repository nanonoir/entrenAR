# Backend host runbook (production showcase)

Operational guide for running the NestJS backend on a single Docker host. It is a procedure only: no host has been provisioned and nothing here has been executed. Context: [ExecPlan](../../exec-plans/completed/production-showcase.md) and [PRD](../prds/production-ready.md).

## Artifacts

- `deploy/compose/docker-compose.production.yml`: production backend service. Independent from the local `docker-compose.yml` (which includes a local Postgres and must not be used in production).
- `backend/Dockerfile`: unchanged; the image is built and published elsewhere (CI) and referenced by `BACKEND_IMAGE`.

## Properties

- **Single instance**: one fixed-name container, no replicas. Payment claims and the showcase assume one backend process.
- **External configuration**: the env file is injected through `BACKEND_ENV_FILE` from outside the repository (e.g. `/etc/entrenar/backend.env`, owner root, mode `0600`). Never commit or copy it into the checkout. Use the variables documented in `backend/.env.example`; `DATABASE_URL` is the pooled Neon runtime URL (never `DIRECT_DATABASE_URL`, which is for release migrations only).
- **Checkout and Mercado Pago disabled**: this transitional Compose file forces `SHOWCASE_MODE=true` and clears the Mercado Pago environment, credentials, and Sandbox pins even if the env file supplies them. New checkout orders and outbound Mercado Pago calls (including recovery reads) are disabled.
- **Workers off**: the compose file forces `PAYMENT_WORKERS_ENABLED=false`, overriding the env file, because the legacy polling workers keep Neon awake. Payment scheduling is a separate work unit.
- **Showcase reset not enabled**: do not install `deploy/systemd/entrenar-showcase-reset.*` and do not run `showcase:reset` until the reset work unit is reviewed. When it is enabled, `showcase:reset` (the unchanged systemd unit) selects the hosted profile because `SHOWCASE_MODE=true`: it requires the sealed stock baseline captured by `showcase:capture-baseline` and `SHOWCASE_BASELINE_DB_FINGERPRINT` and `SHOWCASE_BASELINE_SHA256` in the external env file, and fails closed without them. It never runs the legacy fixture restorers. Follow the release sequence in [Operations](../reports/OPERATIONS.md#showcase-release-sequence-per-branch) first.
- **Liveness without database**: `/api/v1/health/live` returns a static response and never queries PostgreSQL, so the container healthcheck does not wake Neon. `/health/ready` and `/health` query the database; use them only for manual or release verification.
- **Graceful shutdown**: `stop_signal: SIGTERM` with `stop_grace_period: 30s`; the app calls `enableShutdownHooks()` and `init: true` forwards signals and reaps processes.
- **Restart**: `restart: unless-stopped` restarts after crashes and host reboots (Docker daemon must be enabled at boot).
- **Network**: the port is published only on `127.0.0.1`. The HTTPS reverse proxy is decoupled: any proxy terminating TLS for the API domain forwards to `127.0.0.1:${BACKEND_HOST_PORT:-3001}`. It must set `X-Forwarded-*` headers and must not expose Swagger or the port directly.

## Deploy

### Preflight

From the repository root of the exact release checkout, set the external runtime env path and the image digest published for that release. Replace the example registry and digest before running these commands in Bash.

```bash
export BACKEND_ENV_FILE='/etc/entrenar/backend.env'
export BACKEND_IMAGE='registry.example.com/entrenar-backend@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
backend_compose() { docker compose -f 'deploy/compose/docker-compose.production.yml' "$@"; }

backend_compose config --quiet
```

Stop if preflight fails. Before migrating, record the current known-good release ref (including its Compose file), image digest, external runtime config revision (not secret values), and database schema/migration version and recovery point together.

### Migrate and start

From the same release checkout, follow [Migraciones de release](../../../README.md#migraciones-de-release) with `DIRECT_DATABASE_URL`. The runtime container never runs migrations. Start the new image only after migration succeeds:

```bash
backend_compose pull &&
  backend_compose up -d
backend_compose ps          # wait for "healthy"
curl -fsS "http://127.0.0.1:${BACKEND_HOST_PORT:-3001}/api/v1/health/live"
```

## Rollback

Use the recorded known-good release checkout, image digest, and matching external runtime config together. Before starting the previous image, confirm it is compatible with the current database schema. If it is not compatible or compatibility is unknown, stop and follow the release/restore procedure to recover a verified compatible schema, accounting for writes since the recovery point. Changing the digest does not undo migrations.

From the previous release's repository root, repeat preflight with that digest and config, then pull, start, and verify liveness without rerunning release migrations.

## Operations

- Logs: `docker logs --tail 200 entrenar-backend` (rotated: 3 x 10 MB).
- Stop with draining: `backend_compose stop` (SIGTERM, up to 30 s).
- Secret rotation: edit the external env file, then `backend_compose up -d --force-recreate`.

## Not covered

Host provisioning, firewall, TLS certificates and proxy choice, DNS, CI/CD publication of the image, payment scheduling and the showcase reset schedule.
