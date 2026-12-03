-- Database roles. Both blocks skip a role that does not exist, so the schema also applies to a plain local or test database.

-- Neon's Data API runs requests as `anonymous` / `authenticated` and would grant the latter every table. Our API is the only door (it enforces
-- clinic isolation and permissions) and these roles have no row-level security to fall back on, so they must hold no privileges at all.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anonymous', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- The Worker's runtime role `dontalist_rt`: data changes only, no DDL, no ownership, and no access to the migration history.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dontalist_rt') THEN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO dontalist_rt', current_database());
    GRANT USAGE ON SCHEMA public TO dontalist_rt;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dontalist_rt;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dontalist_rt;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO dontalist_rt;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO dontalist_rt;
    REVOKE ALL ON TABLE schema_migration FROM dontalist_rt;
  END IF;
END $$;
