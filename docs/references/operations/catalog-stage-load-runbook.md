# Catalog staging load runbook

Procedure for loading a reviewed, media-free catalog bundle into an **empty, isolated staging** database. This runbook does not reference a live database. The loader checks the protected target, verifies emptiness, writes the bundle and reconciles the rows in one transaction before attempting COMMIT.

## Command

From `backend/`, build and run:

```sh
npm run build
node dist/src/modules/catalog/migration/catalog-stage.main.js load --bundle <bundle.json> --connection-env <ENV_VAR_NAME> --ca-file <ca.pem>
```

All three flags are mandatory; there is no default or fallback for any of them.

| Source | Where it comes from |
| --- | --- |
| Bundle | File named by `--bundle` (produced by the extract/export CLIs and validated). Media must be absent. |
| Connection URL (credential) | Environment variable **named** by `--connection-env`. `DATABASE_URL` is never read implicitly. Must be `postgres://role:password@host:port/database?sslmode=verify-full`, with no other parameters. The name must not be a `CATALOG_STAGE_PROTECTED_*` variable. |
| CA certificate | PEM file named by `--ca-file`. TLS chain and hostname are always verified. |
| Protected identity | Independent variables, never derived from the URL: `CATALOG_STAGE_PROTECTED_HOST`, `_PORT`, `_DATABASE`, `_ROLE`, `_MARKER`. All required. Host must be one exact direct host (no pooler). |

The URL host, port, database and role must equal the protected identity, or the loader aborts before connecting.

## Output

- Success (exit `0`): one line of JSON on stdout with the bundle counts, printed only after COMMIT is acknowledged.
- Failure (exit `1`): no stdout. Stderr contains either a usage hint or `Catalog staging load failed. Commit status may be unknown; reconcile the destination read-only before retrying.` No URL, credential, host, CA or bundle content is printed.

## Operator provisioning (before running)

Done by an operator role, never by the loader role.

1. **Isolated database**: a dedicated staging database on a direct (non-pooled) endpoint. It must contain the migrated schema and **empty** `Category`, `Product`, `ProductImage`, `ProductVariant`, `ProductCategory` and `CatalogSettings` tables.
2. **Marker**: create table `ops.catalog_stage_marker` with exactly one row whose `marker` column holds a unique value; set the same value in `CATALOG_STAGE_PROTECTED_MARKER`. The table must be owned by an operator role.
3. **Loader role** (`CATALOG_STAGE_PROTECTED_ROLE`): login role that is not superuser, `CREATEROLE` or `BYPASSRLS`; it must not own the marker table nor hold INSERT/UPDATE/DELETE/TRUNCATE on it. Grant:
   - `SELECT` on `ops.catalog_stage_marker` (and `USAGE` on schema `ops`);
   - `SELECT` on the six catalog tables;
   - `INSERT` on `CatalogSettings`, `Category`, `Product`, `ProductVariant`, `ProductCategory`. `ProductImage` is never written; no UPDATE/DELETE/TRUNCATE.
4. **TLS**: the server presents a certificate valid for the exact host; put the issuing CA in the `--ca-file` PEM.

The loader verifies session database/role, TLS in use, role privileges, marker value and marker read-only access, then the empty destination. Any mismatch aborts with rollback.

## Staging without writers

The advisory lock only serializes loaders. Before running, stop applications, scheduled jobs, migrations and manual writers on the staging database and drain in-flight writes. Keep them disabled until the result is confirmed, including any reconciliation after a failure.

## Run

1. Set the identity variables and the connection variable in the operator shell (not in shell history or committed files).
2. Run the command above.
3. On success, compare the printed counts with the reviewed bundle and re-check with read-only queries.
4. On a usage error, correct the invocation; the loader did not connect. On any other failure, **do not rerun until you reconcile the outcome**. PostgreSQL can commit even if the CLI never receives the acknowledgment. A nonzero exit or missing counts is not proof of rollback.

## Reconcile after a failure

Wait until the original loader session and transaction have ended. Using a separate read-only connection, verify the protected staging identity and marker again. In one read-only snapshot, inspect `Category`, `Product`, `ProductImage`, `ProductVariant`, `ProductCategory` and `CatalogSettings`. Compare the rows, values and links with the exact reviewed bundle, including the absence of images. Matching counts alone are not enough; `catalog-migration.main reconcile` compares counts from files and does not inspect staging.

- **Matches a nonempty bundle:** treat the load as committed. Do not rerun.
- **All six tables are empty and the bundle expected rows:** after correcting the cause and reconfirming the staging preconditions, a rerun may be considered.
- **Any other state, including an unverified target, a mismatch, or an empty bundle on an empty destination:** the outcome is not established. Stop and escalate to the staging operator; do not retry or modify data during reconciliation.

## Out of scope

Media loading, production databases, and any non-empty destination.
