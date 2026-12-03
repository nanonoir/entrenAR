\set ON_ERROR_STOP on

-- Run after migrations as the role that creates/owns the application tables.
-- Provision the password separately; rerunning this file does not rotate it.
BEGIN;

DO $$
DECLARE
  runtime pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO runtime FROM pg_roles WHERE rolname = 'entrenar_runtime';
  IF NOT FOUND THEN
    CREATE ROLE entrenar_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
  ELSE
    -- PostgreSQL restricts changing these attributes on an elevated role.
    -- Do not request changes to already safe values from a non-superuser.
    IF runtime.rolsuper THEN
      ALTER ROLE entrenar_runtime NOSUPERUSER;
    END IF;
    IF runtime.rolbypassrls THEN
      ALTER ROLE entrenar_runtime NOBYPASSRLS;
    END IF;
    IF runtime.rolreplication THEN
      ALTER ROLE entrenar_runtime NOREPLICATION;
    END IF;
    IF runtime.rolcreatedb THEN
      ALTER ROLE entrenar_runtime NOCREATEDB;
    END IF;
    ALTER ROLE entrenar_runtime LOGIN NOCREATEROLE NOINHERIT;
  END IF;
END
$$;

REVOKE ALL ON SCHEMA public FROM entrenar_runtime;
GRANT USAGE ON SCHEMA public TO entrenar_runtime;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM entrenar_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO entrenar_runtime;

-- Prisma tracks migrations using the release connection, not the application connection.
REVOKE ALL ON TABLE public."_prisma_migrations" FROM entrenar_runtime;
REVOKE INSERT, UPDATE, DELETE ON TABLE public."ShowcaseStockBaseline", public."ShowcaseStockBaselineRow" FROM entrenar_runtime;
-- The ledger has an UPDATE/DELETE trigger; the CRM histories are append-only
-- through application services, not triggers. Neither needs runtime rewrite grants.
REVOKE UPDATE, DELETE ON TABLE public."InventoryHistory", public."CouponHistory",
  public."CheckoutSessionHistory", public."OrderHistory" FROM entrenar_runtime;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM entrenar_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO entrenar_runtime;

-- Applies to objects created by the current (migration owner) role.
ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM entrenar_runtime;
ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM entrenar_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM entrenar_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM entrenar_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO entrenar_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO entrenar_runtime;

-- Also catches grants through PUBLIC or individual columns, and ownership/memberships
-- that cannot be made safe by revoking table ACLs. Abort the transaction on mismatch.
\ir verify-runtime-role.sql

COMMIT;
