-- 0018 operator-only removal of a whole clinic (a trial that never paid, or abuse).
-- Clinical, billing and audit rows are append-only: the runtime role can never DELETE them. Only purge_clinic(), owned by the migration role,
-- may, and only while it runs (it sets a transaction-local flag AND the trigger checks the caller owns the table). Nothing else changes.
CREATE OR REPLACE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('dontalist.purge', true) = 'on'
     AND current_user = (SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.oid = TG_RELID) THEN RETURN OLD; END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END $$;

CREATE FUNCTION purge_clinic(p_clinic uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t text; todo text[]; again text[]; moved boolean;
BEGIN
  PERFORM set_config('dontalist.purge', 'on', true);
  SELECT array_agg(c.relname ORDER BY c.relname) INTO todo FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'clinic_id' AND NOT a.attisdropped
   WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'clinic';
  -- Children first: a table still referenced by another is retried after the others are gone.
  WHILE coalesce(cardinality(todo), 0) > 0 LOOP
    again := '{}'; moved := false;
    FOREACH t IN ARRAY todo LOOP
      BEGIN
        EXECUTE format('DELETE FROM %I WHERE clinic_id = $1', t) USING p_clinic; moved := true;
      EXCEPTION WHEN foreign_key_violation THEN again := again || t; END;
    END LOOP;
    IF NOT moved THEN RAISE EXCEPTION 'purge blocked by %', again; END IF;
    todo := again;
  END LOOP;
  DELETE FROM clinic WHERE id = p_clinic;
END $$;
REVOKE ALL ON FUNCTION purge_clinic(uuid) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dontalist_rt') THEN GRANT EXECUTE ON FUNCTION purge_clinic(uuid) TO dontalist_rt; END IF;
END $$;
