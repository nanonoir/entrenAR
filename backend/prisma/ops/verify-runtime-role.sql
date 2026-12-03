\set ON_ERROR_STOP on

-- Read-only check; run in the target database with psql.
DO $$
DECLARE
  runtime pg_roles%ROWTYPE;
  seal regclass;
BEGIN
  SELECT * INTO runtime FROM pg_roles WHERE rolname = 'entrenar_runtime';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'entrenar_runtime does not exist';
  END IF;

  IF NOT runtime.rolcanlogin OR runtime.rolsuper OR runtime.rolcreatedb OR runtime.rolcreaterole
     OR runtime.rolbypassrls OR runtime.rolreplication OR runtime.rolinherit
     OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = runtime.oid) THEN
    RAISE EXCEPTION 'entrenar_runtime has unsafe attributes or role memberships';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_class WHERE relowner = runtime.oid AND relkind IN ('r', 'p', 'f'))
     OR EXISTS (SELECT 1 FROM pg_database WHERE datdba = runtime.oid)
     OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner = runtime.oid)
     OR has_schema_privilege(runtime.oid, 'public', 'CREATE') THEN
    RAISE EXCEPTION 'entrenar_runtime must not own tables, schemas or databases, or create objects in public';
  END IF;

  FOREACH seal IN ARRAY ARRAY['public."ShowcaseStockBaseline"'::regclass, 'public."ShowcaseStockBaselineRow"'::regclass]
  LOOP
    IF NOT has_table_privilege(runtime.oid, seal, 'SELECT')
       OR has_table_privilege(runtime.oid, seal, 'DELETE, TRUNCATE, TRIGGER, SELECT WITH GRANT OPTION')
       OR has_any_column_privilege(runtime.oid, seal, 'INSERT, UPDATE, REFERENCES, SELECT WITH GRANT OPTION') THEN
      RAISE EXCEPTION 'entrenar_runtime must have SELECT only on %', seal;
    END IF;
  END LOOP;

  IF has_any_column_privilege(runtime.oid, 'public._prisma_migrations', 'SELECT, INSERT, UPDATE, REFERENCES')
     OR has_table_privilege(runtime.oid, 'public._prisma_migrations', 'DELETE, TRIGGER') THEN
    RAISE EXCEPTION 'entrenar_runtime must not access Prisma migration history';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'f')
      AND has_table_privilege(runtime.oid, oid, 'TRUNCATE')
  ) THEN
    RAISE EXCEPTION 'entrenar_runtime must not be able to truncate application tables';
  END IF;
END
$$;
