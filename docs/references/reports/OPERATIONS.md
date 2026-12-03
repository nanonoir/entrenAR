# Catalog operations

Operational commands consume one frozen run and never scrape or import products automatically. Use local fixtures and fake adapters for tests.

1. Build the backend and obtain the non-secret fingerprint of the configured R2 destination with `npm --prefix backend run build` followed by `npm --prefix backend run catalog:r2-fingerprint`. This command reads configuration locally and does not contact R2.
2. `catalog:reset-assets` — select a run with `--run-id`, `--environment`, `--destination-fingerprint`, `--manifest-sha256`, `--expected-count`, `--run-root`, and literal `--prefix products/`. The expected count is the new run's frozen asset count; reset deletes and verifies only the `products/` prefix and does not compare that count against the previous contents.
3. `catalog:upload-assets` — pass the same run-bound confirmation values; upload only the selected run inventory and validated local WebP bytes, then verify the exact authenticated/public set. Both reset and upload reject a destination fingerprint that differs from the configured R2 account/bucket/endpoint/public base URL.
4. `catalog:handoff` — synchronize categories from the selected frozen run; it does not invoke `catalog:import`.
5. `catalog:preflight` — perform no-write target, manifest, category, and R2 checks.
6. Run `catalog:import` manually only after preflight reports readiness.

Never place credentials in command output. Reset and upload against real R2 require a separate explicit operational approval; automated tests use fake S3 and temporary files.

The reset intentionally does not require the existing prefix object count to equal the new run's asset count. It paginates and deletes only keys listed under `products/`, then verifies that prefix is empty. Do not use it if the selected R2 account/bucket is not the approved destination; confirm the printed fingerprint before reset.

## Showcase release sequence (per branch)

Release each Neon branch independently from a non-production operator process, after `npm --prefix backend run build`. Every release CLI below reads `SHOWCASE_RELEASE_DATABASE_URL` (direct, non-pooler URL with exactly `sslmode=verify-full`) and `SHOWCASE_RELEASE_INVENTORY_FILE`, takes `--authorization <private-manifest> --confirm-db-fingerprint <fingerprint> --run-root <dir> [--ca-file <file>]`, and prints no URLs or secrets. Get the fingerprint with `catalog:target-info` and confirm it independently. Run these from `backend/` (`npm run <script> -- <flags>`).

1. Migrations: `db:migrate:deploy` with `DIRECT_DATABASE_URL` ([README](../../../README.md#migraciones-de-release)).
2. Catalog import: the run-bound steps above, ending in `catalog:import`; the run must reach `IMPORTED`. `catalog:prepare-promotion` prepares the promotion run.
3. `showcase:configure-commerce` (purpose `showcase-configure-commerce`): activates the demo commerce profile.
4. `seed:crm-showcase -- --inspect --authorization <file> --confirm-db-fingerprint <fp> --run-root <dir>`: read-only digest and prerequisites. This generator reads the URL from `CRM_SHOWCASE_DATABASE_URL` (set it to the same direct URL); `SHOWCASE_RELEASE_INVENTORY_FILE` is shared.
5. Backup and restore into a disposable database, verified; record the dump digest and the restored baseline digest in the CRM manifest.
6. `seed:crm-showcase -- --seed <seed> --reference-date <UTC ISO instant> --authorization <file> --confirm-db-fingerprint <fp> --run-root <dir>` (purpose `crm-showcase-neon-release`; extra keys `releaseRef`, `baselineDigest`, `backupSha256`, `restoreEvidence`). It writes the completion marker.
7. `showcase:capture-baseline` (purpose `showcase-capture-baseline`), after generation and before admins or traffic. Record the printed `digest` and `fingerprint`: they become `SHOWCASE_BASELINE_SHA256` and `SHOWCASE_BASELINE_DB_FINGERPRINT`. An exact rerun returns `existing`; a different release identity is rejected.
8. `showcase:provision-admins` (purpose `showcase-provision-admins`). Set `OWNER_ADMIN_EMAIL`, `DEMO_ADMIN_EMAILS` (exactly one entry), `OWNER_ADMIN_PASSWORD` and `DEMO_ADMIN_PASSWORD` only in this operator process.
9. As the table-owning role, apply `backend/prisma/ops/runtime-role.sql`, then `backend/prisma/ops/verify-runtime-role.sql`; provision the `entrenar_runtime` password separately.
10. Set the Vercel variables (runtime `DATABASE_URL` as the runtime role over the pooled URL, `SHOWCASE_MODE=true`, `OWNER_ADMIN_EMAIL`, `DEMO_ADMIN_EMAILS`, `SHOWCASE_BASELINE_DB_FINGERPRINT`, `SHOWCASE_BASELINE_SHA256`, and `SHOWCASE_SANDBOX_PAYMENTS` only with the Sandbox pins; see [vercel-backend-staging](../operations/vercel-backend-staging.md)). Never set the admin passwords there.
11. Enable the cron last (`SHOWCASE_RESET_CRON_ENABLED=true` on the API project). Production and staging use separate Neon Free projects (`EntrenAR-prod` for `entrenar.shop`; the original project is staging-only after the 2026-12 egress incident). Hosted reset runs daily via Vercel Cron (`0 6 * * *`, `GET /api/v1/internal/scheduler/cron`); payment fallback uses `PAYMENT_FALLBACK_CRON_ENABLED` on the same schedule. See [Production Showcase](../../exec-plans/completed/production-showcase.md) and [Neon egress recovery](../../exec-plans/completed/showcase-neon-egress.md).

Each purpose manifest is JSON (at most 16 KiB, exact keys, no unknown keys):

```json
{ "purpose": "<purpose>", "inventoryId": "...", "destinationFingerprint": "<64 hex>", "project": "...", "branchId": "...", "endpointId": "ep-...", "database": "...", "role": "...",
  "schedulerDisabled": true, "schedulerEvidence": "...", "importRunId": "run-...", "importManifestSha256": "<64 hex>" }
```

`showcase:capture-baseline` adds exactly one key, `"releaseRef": "<release reference>"`, which must equal the `releaseRef` of the CRM generation manifest. The inventory is `{ "version": 1, "entries": [{ "id", "project", "branchId", "endpointId", "database", "role" }] }`; the manifest's inventory fields must equal the entry named by `inventoryId`, and the connection URL's endpoint, database and role must match it.

Capture evidence is built before writing, all read-only and fail-closed: `importEvidenceRef` is `catalog-import:<runId>:<manifestSha256>` from the verified `IMPORTED` run; the tracked variants (SKU and public slug) come from that run's `products.json`, whose SHA-256 must equal `importManifestSha256`; `crmEvidenceRef` is `crm-showcase:<manifestDigest>` from the CRM completion marker, which must carry this target's fingerprint, the same `releaseRef` and the same import run and digest. It prints only `{ fingerprint, status, version, rowCount, digest }`.

The existing Docker/systemd reset flow (`deploy/systemd/entrenar-showcase-reset.service`, see the [backend host runbook](../operations/backend-host-runbook.md)) is unchanged but now runs the hosted profile: it requires the sealed baseline and both `SHOWCASE_BASELINE_*` variables in the backend env file.

## Run-bound local import recovery

The prepared run `run-20260928232548266-6ca4606a` already owns its frozen files and verified R2 inventory. Do not run `catalog:reset-assets` or `catalog:upload-assets` for this run. `catalog:reconcile-assets` is read-only and must verify paginated keys, authenticated SHA-256 metadata and size, and public availability before recording reconstructed stage evidence. It takes the same run-bound flags as the storage commands and does not call reset, delete, or upload.

Before a database-writing operation, run `catalog:target-info` and independently confirm the displayed fingerprint. Category synchronization requires `--confirm-db-fingerprint=<fingerprint>` and binds that run to one target; a different destination requires a separately prepared run. Category synchronization reads only the frozen `categories.json` whose raw bytes match its own `fileDigests` entry.

Preflight requires the same `--confirm-db-fingerprint` and checks actual Product count, canonical Category slugs, the frozen manifest, lifecycle stages, and the exact R2 inventory. It writes only local run evidence; it does not synchronize categories, change R2, or persist products. A failed check invalidates readiness.

Import requires all of `--run-id`, `--manifest-sha256`, `--run-root`, and `--confirm-db-fingerprint` (as `--name=value` flags) as well as the exact run-owned `products.json` path. Import is the only product-persistence command and retains its exclusive transaction and in-transaction empty-Product guard. If database commit succeeds but the local `IMPORTED` receipt cannot be saved, stop and run `catalog:reconcile-import` with the same approval arguments. That command reads exact product, variant, image, and category-link rows; it corrects local state only when every row matches and never persists catalog data. Never retry an indeterminate import blindly. For verification, use temporary run directories, mocked R2, and isolated database fixtures; do not assume `DATABASE_URL_E2E` exists or use a developer database.
