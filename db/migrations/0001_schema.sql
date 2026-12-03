-- Dontalist database schema, version 1: every table, constraint, index, function and trigger, grouped by area.
-- Applied once, in one transaction, by tools/migrate.ts. Roles and privileges are in 0003_access.sql.

CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------- functions

CREATE FUNCTION forbid_change()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('dontalist.purge', true) = 'on'
     AND current_user = (SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.oid = TG_RELID) THEN RETURN OLD; END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END $function$;

CREATE FUNCTION guard_exam()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'exam is append-only' USING ERRCODE = '55000'; END IF;
  IF OLD.voided_at IS NOT NULL OR (to_jsonb(NEW) - 'voided_at' - 'void_reason') <> (to_jsonb(OLD) - 'voided_at' - 'void_reason') THEN
    RAISE EXCEPTION 'an exam can only be voided, once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $function$;

CREATE FUNCTION guard_file()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE retained boolean := OLD.status = 'ready' AND OLD.purpose IN ('patient_document','xray','clinical_image','lab_attachment');
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF retained THEN RAISE EXCEPTION 'a stored clinical file cannot be deleted' USING ERRCODE = '55000'; END IF;
    RETURN OLD;
  END IF;
  IF retained AND (OLD.voided_at IS NOT NULL OR (to_jsonb(NEW) - 'voided_at' - 'void_reason' - 'tooth') IS DISTINCT FROM (to_jsonb(OLD) - 'voided_at' - 'void_reason' - 'tooth')) THEN
    RAISE EXCEPTION 'a stored clinical file can only be voided' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $function$;

CREATE FUNCTION guard_invoice()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'invoice is append-only' USING ERRCODE = '55000'; END IF;
  IF OLD.cancelled_at IS NOT NULL OR (to_jsonb(NEW) - 'cancelled_at' - 'cancel_reason') <> (to_jsonb(OLD) - 'cancelled_at' - 'cancel_reason') THEN
    RAISE EXCEPTION 'an issued invoice cannot be changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $function$;

CREATE FUNCTION guard_lab_order()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF OLD.status IN ('fitted','cancelled') THEN RAISE EXCEPTION 'a closed lab order cannot be changed' USING ERRCODE = '55000'; END IF;
  RETURN NEW;
END $function$;

CREATE FUNCTION guard_payment()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'payment is append-only' USING ERRCODE = '55000'; END IF;
  IF OLD.voided_at IS NOT NULL OR (to_jsonb(NEW) - 'voided_at' - 'void_reason') <> (to_jsonb(OLD) - 'voided_at' - 'void_reason') THEN
    RAISE EXCEPTION 'a payment can only be voided, once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $function$;

CREATE FUNCTION guard_prescription()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF OLD.status = 'draft' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'an issued prescription cannot be deleted' USING ERRCODE = '55000'; END IF;
  IF NEW.clinic_id <> OLD.clinic_id OR NEW.patient_id <> OLD.patient_id OR NEW.dentist_id IS DISTINCT FROM OLD.dentist_id OR NEW.items <> OLD.items OR NEW.notes IS DISTINCT FROM OLD.notes
     OR NEW.number IS DISTINCT FROM OLD.number OR NEW.snapshot IS DISTINCT FROM OLD.snapshot OR NEW.acknowledged IS DISTINCT FROM OLD.acknowledged OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
     OR NEW.corrects_id IS DISTINCT FROM OLD.corrects_id OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'an issued prescription cannot be changed' USING ERRCODE = '55000';
  END IF;
  IF NEW.status <> OLD.status AND NOT (OLD.status = 'issued' AND NEW.status IN ('voided','superseded')) THEN RAISE EXCEPTION 'invalid prescription status change' USING ERRCODE = '55000'; END IF;
  RETURN NEW;
END $function$;

CREATE FUNCTION guard_proposal()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'a quote cannot be deleted' USING ERRCODE = '55000'; END IF;
  IF NEW.lines <> OLD.lines OR NEW.total <> OLD.total OR NEW.version <> OLD.version OR NEW.at <> OLD.at OR NEW.patient_id <> OLD.patient_id THEN RAISE EXCEPTION 'a quote cannot be edited' USING ERRCODE = '55000'; END IF;
  IF NEW.status <> OLD.status AND OLD.status <> 'proposed' THEN RAISE EXCEPTION 'a quote that was answered or replaced cannot change' USING ERRCODE = '55000'; END IF;
  RETURN NEW;
END $function$;

CREATE FUNCTION guard_treatment_item()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF OLD.status = 'done' THEN RAISE EXCEPTION 'a completed treatment cannot be changed or removed' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $function$;

CREATE FUNCTION purge_clinic(p_clinic uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
END $function$;


-- ---------------------------------------------------------------- identity

-- 0001 identity (PostgreSQL). Native types; composite (clinic_id, id) keys so a row can never reference another clinic's row.
CREATE TABLE clinic (
  id uuid NOT NULL,
  name text NOT NULL,
  timezone text DEFAULT 'Africa/Casablanca'::text NOT NULL,
  currency text DEFAULT 'MAD'::text NOT NULL,
  created_at timestamp with time zone NOT NULL,
  CONSTRAINT clinic_pkey PRIMARY KEY (id),
  CONSTRAINT clinic_currency_check CHECK ((currency ~ '^[A-Z]{3}$'::text)),
  CONSTRAINT clinic_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 200)))
);

CREATE TABLE staff (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  email_norm text NOT NULL,
  name text NOT NULL,
  role text NOT NULL,
  job_title text,
  password_hash text NOT NULL,
  failed_logins integer DEFAULT 0 NOT NULL,
  locked_until timestamp with time zone,
  suspended_at timestamp with time zone,
  suspended_reason text,
  created_at timestamp with time zone NOT NULL,
  photo_file_id uuid,
  CONSTRAINT staff_pkey PRIMARY KEY (id),
  CONSTRAINT staff_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT staff_email_norm_key UNIQUE (email_norm),
  CONSTRAINT staff_email_norm_check CHECK (((email_norm = lower(email_norm)) AND (length(email_norm) <= 254))),
  CONSTRAINT staff_failed_logins_check CHECK ((failed_logins >= 0)),
  CONSTRAINT staff_job_title_check CHECK ((length(job_title) <= 100)),
  CONSTRAINT staff_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 200))),
  CONSTRAINT staff_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'admin'::text, 'dentist'::text, 'assistant'::text, 'reception'::text, 'accountant'::text]))),
  CONSTRAINT staff_suspended_reason_check CHECK ((length(suspended_reason) <= 500))
);

-- Owner-made changes to a role's defaults (the frontend's `extra` / `removed`).
CREATE TABLE staff_permission (
  clinic_id uuid NOT NULL,
  staff_id uuid NOT NULL,
  permission text NOT NULL,
  kind text NOT NULL,
  CONSTRAINT staff_permission_pkey PRIMARY KEY (staff_id, permission),
  CONSTRAINT staff_permission_kind_check CHECK ((kind = ANY (ARRAY['extra'::text, 'removed'::text]))),
  CONSTRAINT staff_permission_permission_check CHECK ((permission ~ '^[a-z]+\.[a-z]+$'::text))
);

-- Opaque server-side sessions: only the SHA-256 of the token is stored.
CREATE TABLE auth_session (
  token_hash text NOT NULL,
  clinic_id uuid NOT NULL,
  staff_id uuid NOT NULL,
  created_at timestamp with time zone NOT NULL,
  last_seen_at timestamp with time zone NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  revoked_at timestamp with time zone,
  CONSTRAINT auth_session_pkey PRIMARY KEY (token_hash),
  CONSTRAINT auth_session_token_hash_check CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);
CREATE INDEX ix_session_staff ON auth_session USING btree (staff_id) WHERE (revoked_at IS NULL);

-- Append-only: the API only INSERTs here, and the database refuses UPDATE/DELETE.
CREATE TABLE audit_event (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  staff_id uuid,
  action text NOT NULL,
  target_type text,
  target_id uuid,
  detail jsonb,
  created_at timestamp with time zone NOT NULL,
  CONSTRAINT audit_event_pkey PRIMARY KEY (id),
  CONSTRAINT audit_event_action_check CHECK ((length(action) <= 64)),
  CONSTRAINT audit_event_detail_check CHECK ((jsonb_typeof(detail) = 'object'::text)),
  CONSTRAINT audit_event_target_type_check CHECK ((length(target_type) <= 32))
);
CREATE INDEX ix_audit_clinic_time ON audit_event USING btree (clinic_id, created_at DESC, id);


-- ---------------------------------------------------------------- scheduling

-- Gap-free per-clinic numbers (patient files, later invoices, credit notes, prescriptions). Incremented inside the issuing transaction.
CREATE TABLE doc_counter (
  clinic_id uuid NOT NULL,
  kind text NOT NULL,
  year integer DEFAULT 0 NOT NULL,
  last_seq integer DEFAULT 0 NOT NULL,
  CONSTRAINT doc_counter_pkey PRIMARY KEY (clinic_id, kind, year),
  CONSTRAINT doc_counter_last_seq_check CHECK ((last_seq >= 0))
);

CREATE TABLE patient (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  number text NOT NULL,
  full_name text NOT NULL,
  search_name text NOT NULL,
  phone text,
  email text,
  birth_date date,
  sex text,
  country text,
  city text,
  address text,
  emergency_name text,
  emergency_phone text,
  language text,
  referral text,
  alert text,
  notes text,
  whatsapp_consent text,
  whatsapp_consent_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL,
  archived_at timestamp with time zone,
  waiting_since timestamp with time zone,
  merged_into_id uuid,
  photo_file_id uuid,
  map_url text,
  CONSTRAINT patient_pkey PRIMARY KEY (id),
  CONSTRAINT patient_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT patient_clinic_id_number_key UNIQUE (clinic_id, number),
  CONSTRAINT patient_address_check CHECK ((length(address) <= 300)),
  CONSTRAINT patient_alert_check CHECK ((length(alert) <= 500)),
  CONSTRAINT patient_city_check CHECK ((length(city) <= 100)),
  CONSTRAINT patient_country_check CHECK ((length(country) <= 64)),
  CONSTRAINT patient_email_check CHECK ((length(email) <= 254)),
  CONSTRAINT patient_emergency_name_check CHECK ((length(emergency_name) <= 200)),
  CONSTRAINT patient_emergency_phone_check CHECK ((length(emergency_phone) <= 40)),
  CONSTRAINT patient_full_name_check CHECK (((length(btrim(full_name)) >= 1) AND (length(btrim(full_name)) <= 200))),
  CONSTRAINT patient_language_check CHECK ((language = ANY (ARRAY['en'::text, 'fr'::text]))),
  CONSTRAINT patient_map_url_check CHECK ((map_url ~ '^https://maps\.google\.com/\?ll=-?[0-9]{1,3}(\.[0-9]{1,10})?,-?[0-9]{1,3}(\.[0-9]{1,10})?$'::text)),
  CONSTRAINT patient_merge_not_self CHECK (((merged_into_id IS NULL) OR (merged_into_id <> id))),
  CONSTRAINT patient_notes_check CHECK ((length(notes) <= 2000)),
  CONSTRAINT patient_phone_check CHECK ((length(phone) <= 40)),
  CONSTRAINT patient_referral_check CHECK ((length(referral) <= 200)),
  CONSTRAINT patient_sex_check CHECK ((sex = ANY (ARRAY['female'::text, 'male'::text]))),
  CONSTRAINT patient_whatsapp_consent_check CHECK ((whatsapp_consent = ANY (ARRAY['granted'::text, 'declined'::text])))
);
CREATE INDEX ix_patient_name_trgm ON patient USING gin (search_name gin_trgm_ops);
CREATE INDEX ix_patient_order ON patient USING btree (clinic_id, search_name, id);
CREATE INDEX ix_patient_phone ON patient USING btree (clinic_id, phone) WHERE ((phone IS NOT NULL) AND (archived_at IS NULL));
CREATE INDEX ix_patient_phone_trgm ON patient USING gin (phone gin_trgm_ops);
CREATE INDEX ix_patient_waiting ON patient USING btree (clinic_id, waiting_since, id) WHERE ((waiting_since IS NOT NULL) AND (archived_at IS NULL));

CREATE TABLE chair (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  name text NOT NULL,
  color text,
  archived_at timestamp with time zone,
  CONSTRAINT chair_pkey PRIMARY KEY (id),
  CONSTRAINT chair_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT chair_color_check CHECK ((color ~ '^#[0-9a-fA-F]{3,8}$'::text)),
  CONSTRAINT chair_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 100)))
);

CREATE TABLE dentist_profile (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  staff_id uuid,
  name text NOT NULL,
  specialty text,
  color text,
  phone text,
  email text,
  registration text,
  hours jsonb,
  archived_at timestamp with time zone,
  photo_file_id uuid,
  CONSTRAINT dentist_profile_pkey PRIMARY KEY (id),
  CONSTRAINT dentist_profile_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT dentist_profile_color_check CHECK ((color ~ '^#[0-9a-fA-F]{3,8}$'::text)),
  CONSTRAINT dentist_profile_email_check CHECK ((length(email) <= 254)),
  CONSTRAINT dentist_profile_hours_check CHECK ((jsonb_typeof(hours) = 'object'::text)),
  CONSTRAINT dentist_profile_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 200))),
  CONSTRAINT dentist_profile_phone_check CHECK ((length(phone) <= 40)),
  CONSTRAINT dentist_profile_registration_check CHECK ((length(registration) <= 64)),
  CONSTRAINT dentist_profile_specialty_check CHECK ((length(specialty) <= 100))
);

CREATE TABLE appointment (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  dentist_id uuid NOT NULL,
  chair_id uuid NOT NULL,
  type text DEFAULT 'consultation'::text NOT NULL,
  status text DEFAULT 'scheduled'::text NOT NULL,
  start_at timestamp with time zone NOT NULL,
  end_at timestamp with time zone NOT NULL,
  reason text,
  note text,
  reminded_at timestamp with time zone,
  version integer DEFAULT 1 NOT NULL,
  created_at timestamp with time zone NOT NULL,
  created_by uuid,
  updated_at timestamp with time zone NOT NULL,
  CONSTRAINT appointment_pkey PRIMARY KEY (id),
  CONSTRAINT appointment_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT appointment_check CHECK ((((end_at - start_at) >= '00:15:00'::interval) AND ((end_at - start_at) <= '08:00:00'::interval))),
  CONSTRAINT appointment_note_check CHECK ((length(note) <= 2000)),
  CONSTRAINT appointment_reason_check CHECK ((length(reason) <= 500)),
  CONSTRAINT appointment_status_check CHECK ((status = ANY (ARRAY['scheduled'::text, 'confirmed'::text, 'arrived'::text, 'in-progress'::text, 'completed'::text, 'cancelled'::text, 'no-show'::text]))),
  CONSTRAINT appointment_type_check CHECK ((length(type) <= 32)),
  CONSTRAINT appointment_chair_id_tstzrange_excl EXCLUDE USING gist (chair_id WITH =, tstzrange(start_at, end_at) WITH &&) WHERE ((status = ANY (ARRAY['scheduled'::text, 'confirmed'::text, 'arrived'::text, 'in-progress'::text, 'completed'::text]))),
  CONSTRAINT appointment_dentist_id_tstzrange_excl EXCLUDE USING gist (dentist_id WITH =, tstzrange(start_at, end_at) WITH &&) WHERE ((status = ANY (ARRAY['scheduled'::text, 'confirmed'::text, 'arrived'::text, 'in-progress'::text, 'completed'::text]))),
  CONSTRAINT appointment_patient_id_tstzrange_excl EXCLUDE USING gist (patient_id WITH =, tstzrange(start_at, end_at) WITH &&) WHERE ((status = ANY (ARRAY['scheduled'::text, 'confirmed'::text, 'arrived'::text, 'in-progress'::text, 'completed'::text])))
);
CREATE INDEX ix_appt_clinic_start ON appointment USING btree (clinic_id, start_at, id);
CREATE INDEX ix_appt_patient_start ON appointment USING btree (patient_id, start_at);

CREATE TABLE appointment_status_change (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  staff_id uuid,
  reason text,
  at timestamp with time zone NOT NULL,
  CONSTRAINT appointment_status_change_pkey PRIMARY KEY (id),
  CONSTRAINT appointment_status_change_reason_check CHECK ((length(reason) <= 500))
);
CREATE INDEX ix_asc_appt ON appointment_status_change USING btree (appointment_id, at);

-- Every reschedule keeps the original booking.
CREATE TABLE appointment_schedule_change (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  from_start timestamp with time zone NOT NULL,
  to_start timestamp with time zone NOT NULL,
  from_dentist_id uuid NOT NULL,
  to_dentist_id uuid NOT NULL,
  from_chair_id uuid NOT NULL,
  to_chair_id uuid NOT NULL,
  staff_id uuid,
  at timestamp with time zone NOT NULL,
  CONSTRAINT appointment_schedule_change_pkey PRIMARY KEY (id)
);
CREATE INDEX ix_asch_appt ON appointment_schedule_change USING btree (appointment_id, at);


-- ---------------------------------------------------------------- billing

-- 0003 billing (PostgreSQL). Money is numeric(12,2); the API computes in BigInt minor units.
-- Issued invoices are immutable (triggers): a mistake is cancelled with a credit note, never edited or deleted.
CREATE TABLE invoice (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  kind text NOT NULL,
  number_year integer NOT NULL,
  seq integer NOT NULL,
  number text NOT NULL,
  issued_at timestamp with time zone NOT NULL,
  due_on date,
  total numeric(12,2) NOT NULL,
  currency text NOT NULL,
  cancels_id uuid,
  cancelled_at timestamp with time zone,
  cancel_reason text,
  created_by uuid,
  CONSTRAINT invoice_pkey PRIMARY KEY (id),
  CONSTRAINT invoice_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT invoice_clinic_id_kind_number_year_seq_key UNIQUE (clinic_id, kind, number_year, seq),
  CONSTRAINT invoice_cancel_reason_check CHECK ((length(cancel_reason) <= 500)),
  CONSTRAINT invoice_check CHECK ((((kind = 'invoice'::text) AND (total >= (0)::numeric) AND (cancels_id IS NULL)) OR ((kind = 'credit-note'::text) AND (total <= (0)::numeric) AND (cancels_id IS NOT NULL)))),
  CONSTRAINT invoice_currency_check CHECK ((currency ~ '^[A-Z]{3}$'::text)),
  CONSTRAINT invoice_kind_check CHECK ((kind = ANY (ARRAY['invoice'::text, 'credit-note'::text]))),
  CONSTRAINT invoice_seq_check CHECK ((seq > 0))
);
CREATE INDEX ix_invoice_patient ON invoice USING btree (clinic_id, patient_id, issued_at DESC, id DESC);
CREATE UNIQUE INDEX uq_one_credit_note_per_invoice ON invoice USING btree (cancels_id) WHERE (kind = 'credit-note'::text);

CREATE TABLE invoice_line (
  invoice_id uuid NOT NULL,
  position integer NOT NULL,
  clinic_id uuid NOT NULL,
  item_id uuid,
  label text NOT NULL,
  where_text text,
  price numeric(12,2) NOT NULL,
  CONSTRAINT invoice_line_pkey PRIMARY KEY (invoice_id, "position"),
  CONSTRAINT invoice_line_label_check CHECK (((length(btrim(label)) >= 1) AND (length(btrim(label)) <= 300))),
  CONSTRAINT invoice_line_position_check CHECK (("position" >= 0)),
  CONSTRAINT invoice_line_where_text_check CHECK ((length(where_text) <= 100))
);

CREATE TABLE payment (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  invoice_id uuid,
  amount numeric(12,2) NOT NULL,
  method text NOT NULL,
  at timestamp with time zone NOT NULL,
  reference text,
  note text,
  payer_type text,
  payer_id uuid,
  currency text NOT NULL,
  voided_at timestamp with time zone,
  void_reason text,
  created_by uuid,
  CONSTRAINT payment_pkey PRIMARY KEY (id),
  CONSTRAINT payment_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT payment_amount_check CHECK ((amount > (0)::numeric)),
  CONSTRAINT payment_currency_check CHECK ((currency ~ '^[A-Z]{3}$'::text)),
  CONSTRAINT payment_method_check CHECK ((method = ANY (ARRAY['cash'::text, 'card'::text, 'transfer'::text, 'cheque'::text, 'other'::text]))),
  CONSTRAINT payment_note_check CHECK ((length(note) <= 500)),
  CONSTRAINT payment_payer_type_check CHECK ((length(payer_type) <= 32)),
  CONSTRAINT payment_reference_check CHECK ((length(reference) <= 100)),
  CONSTRAINT payment_void_reason_check CHECK ((length(void_reason) <= 500))
);
CREATE INDEX ix_payment_invoice ON payment USING btree (invoice_id);
CREATE INDEX ix_payment_patient ON payment USING btree (clinic_id, patient_id, at DESC, id DESC);

-- Money handed back, recorded against the credit note that cancelled the invoice. Append-only.
CREATE TABLE refund (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  credit_note_id uuid NOT NULL,
  amount numeric(12,2) NOT NULL,
  method text NOT NULL,
  at timestamp with time zone NOT NULL,
  reference text,
  created_by uuid,
  CONSTRAINT refund_pkey PRIMARY KEY (id),
  CONSTRAINT refund_amount_check CHECK ((amount > (0)::numeric)),
  CONSTRAINT refund_method_check CHECK ((method = ANY (ARRAY['cash'::text, 'card'::text, 'transfer'::text, 'cheque'::text, 'other'::text]))),
  CONSTRAINT refund_reference_check CHECK ((length(reference) <= 100))
);
CREATE INDEX ix_refund_note ON refund USING btree (credit_note_id);


-- ---------------------------------------------------------------- clinical

-- 0004 clinical (PostgreSQL). Charts are stored per tooth and per section, each with its own revision number, plus an append-only
-- revision log written in the same transaction. A client can change one tooth; it can never overwrite a whole chart.
CREATE TABLE patient_medical (
  patient_id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  conditions jsonb DEFAULT '[]'::jsonb NOT NULL,
  allergies text,
  medications text,
  legacy_matched jsonb DEFAULT '[]'::jsonb NOT NULL,
  version integer NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  updated_by uuid,
  CONSTRAINT patient_medical_pkey PRIMARY KEY (patient_id),
  CONSTRAINT patient_medical_allergies_check CHECK ((length(allergies) <= 2000)),
  CONSTRAINT patient_medical_conditions_check CHECK ((jsonb_typeof(conditions) = 'array'::text)),
  CONSTRAINT patient_medical_legacy_matched_check CHECK ((jsonb_typeof(legacy_matched) = 'array'::text)),
  CONSTRAINT patient_medical_medications_check CHECK ((length(medications) <= 2000)),
  CONSTRAINT patient_medical_version_check CHECK ((version > 0))
);

-- Every medical-history save keeps the previous content.
CREATE TABLE medical_revision (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  version integer NOT NULL,
  before jsonb,
  after jsonb NOT NULL,
  staff_id uuid,
  at timestamp with time zone NOT NULL,
  CONSTRAINT medical_revision_pkey PRIMARY KEY (id)
);
CREATE INDEX ix_medrev_patient ON medical_revision USING btree (patient_id, at DESC);

CREATE TABLE chart_head (
  patient_id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  payload_version text NOT NULL,
  created_at timestamp with time zone NOT NULL,
  CONSTRAINT chart_head_pkey PRIMARY KEY (patient_id),
  CONSTRAINT chart_head_payload_version_check CHECK ((payload_version ~ '^\d{1,3}\.\d{1,3}(\.\d{1,3})?$'::text))
);

-- scope 'teeth' = the tooth as it is, 'plan' = the planned tooth. data holds the whole tooth record (odontogram AND periodontal fields).
CREATE TABLE chart_tooth (
  patient_id uuid NOT NULL,
  scope text NOT NULL,
  tooth text NOT NULL,
  clinic_id uuid NOT NULL,
  data jsonb NOT NULL,
  rev integer NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  updated_by uuid,
  CONSTRAINT chart_tooth_pkey PRIMARY KEY (patient_id, scope, tooth),
  CONSTRAINT chart_tooth_data_check CHECK ((jsonb_typeof(data) = 'object'::text)),
  CONSTRAINT chart_tooth_rev_check CHECK ((rev > 0)),
  CONSTRAINT chart_tooth_scope_check CHECK ((scope = ANY (ARRAY['teeth'::text, 'plan'::text]))),
  CONSTRAINT chart_tooth_tooth_check CHECK ((tooth ~ '^([1-4][1-8]|[5-8][1-5])$'::text))
);

CREATE TABLE chart_section (
  patient_id uuid NOT NULL,
  section text NOT NULL,
  clinic_id uuid NOT NULL,
  data jsonb NOT NULL,
  rev integer NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  updated_by uuid,
  CONSTRAINT chart_section_pkey PRIMARY KEY (patient_id, section),
  CONSTRAINT chart_section_rev_check CHECK ((rev > 0)),
  CONSTRAINT chart_section_section_check CHECK ((section = ANY (ARRAY['globals'::text, 'case'::text])))
);

CREATE TABLE chart_revision (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  group_id uuid NOT NULL,
  scope text NOT NULL,
  tooth text,
  rev integer NOT NULL,
  op text NOT NULL,
  before jsonb,
  after jsonb NOT NULL,
  reason text,
  staff_id uuid,
  at timestamp with time zone NOT NULL,
  CONSTRAINT chart_revision_pkey PRIMARY KEY (id),
  CONSTRAINT chart_revision_op_check CHECK ((op = ANY (ARRAY['init'::text, 'patch'::text, 'replace'::text, 'clear'::text, 'restore'::text]))),
  CONSTRAINT chart_revision_reason_check CHECK ((length(reason) <= 500)),
  CONSTRAINT chart_revision_scope_check CHECK ((scope = ANY (ARRAY['teeth'::text, 'plan'::text, 'globals'::text, 'case'::text])))
);
CREATE INDEX ix_chartrev_patient ON chart_revision USING btree (patient_id, at DESC, id DESC);
CREATE INDEX ix_chartrev_tooth ON chart_revision USING btree (patient_id, scope, tooth, at DESC);

-- Examinations: immutable full snapshots of the chart at a moment; only voiding (with a reason, once) is allowed.
CREATE TABLE exam (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  at timestamp with time zone NOT NULL,
  dentist_id uuid,
  note text,
  chart jsonb NOT NULL,
  payload_version text NOT NULL,
  created_by uuid,
  created_at timestamp with time zone NOT NULL,
  voided_at timestamp with time zone,
  void_reason text,
  CONSTRAINT exam_pkey PRIMARY KEY (id),
  CONSTRAINT exam_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT exam_chart_check CHECK ((jsonb_typeof(chart) = 'object'::text)),
  CONSTRAINT exam_note_check CHECK ((length(note) <= 4000)),
  CONSTRAINT exam_void_reason_check CHECK ((length(void_reason) <= 500))
);
CREATE INDEX ix_exam_patient ON exam USING btree (clinic_id, patient_id, at DESC, id DESC);

CREATE TABLE treatment_item (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  tooth text,
  scope text,
  quadrant integer,
  procedure_id text NOT NULL,
  name text,
  price numeric(12,2) NOT NULL,
  currency text NOT NULL,
  status text DEFAULT 'planned'::text NOT NULL,
  done_date date,
  done_at timestamp with time zone,
  appointment_id uuid,
  created_at timestamp with time zone NOT NULL,
  created_by uuid,
  CONSTRAINT treatment_item_pkey PRIMARY KEY (id),
  CONSTRAINT treatment_item_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT treatment_item_check CHECK (((scope = 'quadrant'::text) = (quadrant IS NOT NULL))),
  CONSTRAINT treatment_item_check1 CHECK (((status = 'done'::text) = (done_at IS NOT NULL))),
  CONSTRAINT treatment_item_currency_check CHECK ((currency ~ '^[A-Z]{3}$'::text)),
  CONSTRAINT treatment_item_name_check CHECK ((length(name) <= 200)),
  CONSTRAINT treatment_item_price_check CHECK ((price >= (0)::numeric)),
  CONSTRAINT treatment_item_procedure_id_check CHECK ((length(procedure_id) <= 64)),
  CONSTRAINT treatment_item_quadrant_check CHECK (((quadrant >= 1) AND (quadrant <= 4))),
  CONSTRAINT treatment_item_scope_check CHECK ((scope = ANY (ARRAY['quadrant'::text, 'upper'::text, 'lower'::text, 'mouth'::text]))),
  CONSTRAINT treatment_item_status_check CHECK ((status = ANY (ARRAY['planned'::text, 'done'::text]))),
  CONSTRAINT treatment_item_tooth_check CHECK ((tooth ~ '^([1-4][1-8]|[5-8][1-5])$'::text))
);
CREATE INDEX ix_titem_patient ON treatment_item USING btree (clinic_id, patient_id, created_at, id);


-- ---------------------------------------------------------------- documents prescriptions

-- Prescription templates: 'clinic' = shared; 'dentist' = personal to owner_staff_id. Using one copies its items.
CREATE TABLE rx_template (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  scope text NOT NULL,
  owner_staff_id uuid,
  name text NOT NULL,
  description text,
  items jsonb DEFAULT '[]'::jsonb NOT NULL,
  version integer DEFAULT 1 NOT NULL,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  archived_at timestamp with time zone,
  CONSTRAINT rx_template_pkey PRIMARY KEY (id),
  CONSTRAINT rx_template_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT rx_template_check CHECK (((scope = 'dentist'::text) = (owner_staff_id IS NOT NULL))),
  CONSTRAINT rx_template_description_check CHECK ((length(description) <= 500)),
  CONSTRAINT rx_template_items_check CHECK (((jsonb_typeof(items) = 'array'::text) AND (jsonb_array_length(items) <= 30))),
  CONSTRAINT rx_template_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 120))),
  CONSTRAINT rx_template_scope_check CHECK ((scope = ANY (ARRAY['clinic'::text, 'dentist'::text])))
);
CREATE INDEX ix_rx_template ON rx_template USING btree (clinic_id, name, id) WHERE (archived_at IS NULL);

-- status: draft | issued | voided | superseded. Number columns are NULL on drafts; (clinic, year, seq) is unique once issued.
CREATE TABLE prescription (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  dentist_id uuid,
  appointment_id uuid,
  template_id uuid,
  status text DEFAULT 'draft'::text NOT NULL,
  number text,
  number_year integer,
  seq integer,
  items jsonb DEFAULT '[]'::jsonb NOT NULL,
  notes text,
  acknowledged jsonb,
  snapshot jsonb,
  corrects_id uuid,
  correction_reason text,
  superseded_by_id uuid,
  version integer DEFAULT 1 NOT NULL,
  created_by uuid,
  created_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  issued_at timestamp with time zone,
  issued_by uuid,
  voided_at timestamp with time zone,
  void_reason text,
  CONSTRAINT prescription_pkey PRIMARY KEY (id),
  CONSTRAINT prescription_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT prescription_clinic_id_number_year_seq_key UNIQUE (clinic_id, number_year, seq),
  CONSTRAINT prescription_acknowledged_check CHECK ((jsonb_typeof(acknowledged) = 'array'::text)),
  CONSTRAINT prescription_check CHECK (((status = 'draft'::text) = (number IS NULL))),
  CONSTRAINT prescription_check1 CHECK (((status = 'draft'::text) = (issued_at IS NULL))),
  CONSTRAINT prescription_check2 CHECK (((status = 'voided'::text) = (voided_at IS NOT NULL))),
  CONSTRAINT prescription_check3 CHECK (((status = 'draft'::text) OR (snapshot IS NOT NULL))),
  CONSTRAINT prescription_correction_reason_check CHECK ((length(correction_reason) <= 500)),
  CONSTRAINT prescription_items_check CHECK (((jsonb_typeof(items) = 'array'::text) AND (jsonb_array_length(items) <= 30))),
  CONSTRAINT prescription_notes_check CHECK ((length(notes) <= 2000)),
  CONSTRAINT prescription_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'issued'::text, 'voided'::text, 'superseded'::text]))),
  CONSTRAINT prescription_void_reason_check CHECK ((length(void_reason) <= 500))
);
CREATE INDEX ix_rx_patient ON prescription USING btree (clinic_id, patient_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX ux_rx_one_open_correction ON prescription USING btree (clinic_id, corrects_id) WHERE ((status = 'draft'::text) AND (corrects_id IS NOT NULL));

-- Append-only history: created, issued, superseded, voided (note = reason).
CREATE TABLE prescription_event (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  prescription_id uuid NOT NULL,
  kind text NOT NULL,
  at timestamp with time zone NOT NULL,
  staff_id uuid,
  note text,
  CONSTRAINT prescription_event_pkey PRIMARY KEY (id),
  CONSTRAINT prescription_event_kind_check CHECK ((kind = ANY (ARRAY['created'::text, 'issued'::text, 'superseded'::text, 'voided'::text]))),
  CONSTRAINT prescription_event_note_check CHECK ((length(note) <= 500))
);
CREATE INDEX ix_rxe ON prescription_event USING btree (prescription_id, at, id);


-- ---------------------------------------------------------------- settings letters

-- 0006 clinic settings and public profile, closures, price list, letters, patient insurance, waiting list, messages.
-- Settings and the public profile are document-like (the frontend edits them as one form), so they are validated JSONB with their own revision counters.
CREATE TABLE clinic_settings (
  clinic_id uuid NOT NULL,
  settings jsonb DEFAULT '{}'::jsonb NOT NULL,
  settings_version integer DEFAULT 0 NOT NULL,
  profile jsonb DEFAULT '{}'::jsonb NOT NULL,
  profile_version integer DEFAULT 0 NOT NULL,
  updated_at timestamp with time zone NOT NULL,
  CONSTRAINT clinic_settings_pkey PRIMARY KEY (clinic_id),
  CONSTRAINT clinic_settings_profile_check CHECK (((jsonb_typeof(profile) = 'object'::text) AND (pg_column_size(profile) < 1500000))),
  CONSTRAINT clinic_settings_settings_check CHECK (((jsonb_typeof(settings) = 'object'::text) AND (pg_column_size(settings) < 200000)))
);
CREATE INDEX ix_clinic_profile_previous_slugs ON clinic_settings USING gin (((profile -> 'previousSlugs'::text)));
CREATE INDEX ix_clinic_profile_slug ON clinic_settings USING btree (((profile ->> 'slug'::text)));
CREATE UNIQUE INDEX ux_clinic_public_path ON clinic_settings USING btree (lower((profile ->> 'countryCode'::text)), lower((profile ->> 'city'::text)), ((profile ->> 'slug'::text))) WHERE (profile ? 'slug'::text);

CREATE TABLE clinic_closure (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  from_day date NOT NULL,
  to_day date NOT NULL,
  reason text,
  CONSTRAINT clinic_closure_pkey PRIMARY KEY (id),
  CONSTRAINT clinic_closure_check CHECK (((to_day >= from_day) AND ((to_day - from_day) <= 366))),
  CONSTRAINT clinic_closure_reason_check CHECK ((length(reason) <= 200))
);
CREATE INDEX ix_closure ON clinic_closure USING btree (clinic_id, from_day, id);

-- The clinic's price list. code = a built-in procedure id (filling, cleaning ...) or a custom one.
CREATE TABLE catalog_entry (
  clinic_id uuid NOT NULL,
  code text NOT NULL,
  name text,
  price numeric(12,2) NOT NULL,
  archived_at timestamp with time zone,
  CONSTRAINT catalog_entry_pkey PRIMARY KEY (clinic_id, code),
  CONSTRAINT catalog_entry_code_check CHECK ((code ~ '^[A-Za-z0-9_.:-]{1,64}$'::text)),
  CONSTRAINT catalog_entry_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 200))),
  CONSTRAINT catalog_entry_price_check CHECK ((price >= (0)::numeric))
);

-- Certificates and referral letters are never edited: a mistake is corrected by writing a new one.
CREATE TABLE letter (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  kind text NOT NULL,
  dentist_id uuid,
  to_whom text,
  rest_days integer,
  text text NOT NULL,
  at timestamp with time zone NOT NULL,
  created_by uuid,
  CONSTRAINT letter_pkey PRIMARY KEY (id),
  CONSTRAINT letter_kind_check CHECK ((kind = ANY (ARRAY['certificate'::text, 'referral'::text]))),
  CONSTRAINT letter_rest_days_check CHECK (((rest_days >= 0) AND (rest_days <= 365))),
  CONSTRAINT letter_text_check CHECK (((length(btrim(text)) >= 1) AND (length(btrim(text)) <= 6000))),
  CONSTRAINT letter_to_whom_check CHECK ((length(to_whom) <= 200))
);
CREATE INDEX ix_letter_patient ON letter USING btree (clinic_id, patient_id, at DESC, id DESC);

-- Who covers the patient (not claims, not payments).
CREATE TABLE patient_insurance (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  provider_id text NOT NULL,
  provider_name text NOT NULL,
  number text NOT NULL,
  policy text,
  notes text,
  added_at timestamp with time zone NOT NULL,
  removed_at timestamp with time zone,
  CONSTRAINT patient_insurance_pkey PRIMARY KEY (id),
  CONSTRAINT patient_insurance_notes_check CHECK ((length(notes) <= 500)),
  CONSTRAINT patient_insurance_number_check CHECK (((length(btrim(number)) >= 1) AND (length(btrim(number)) <= 40))),
  CONSTRAINT patient_insurance_policy_check CHECK ((length(policy) <= 60)),
  CONSTRAINT patient_insurance_provider_id_check CHECK (((length(provider_id) >= 1) AND (length(provider_id) <= 60))),
  CONSTRAINT patient_insurance_provider_name_check CHECK (((length(btrim(provider_name)) >= 1) AND (length(btrim(provider_name)) <= 120)))
);
CREATE INDEX ix_pins ON patient_insurance USING btree (clinic_id, patient_id, added_at, id) WHERE (removed_at IS NULL);

-- WhatsApp messages the front desk prepared (the clinic presses send in WhatsApp itself).
CREATE TABLE message (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  kind text NOT NULL,
  text text NOT NULL,
  status text DEFAULT 'prepared'::text NOT NULL,
  appointment_id uuid,
  external_id text,
  at timestamp with time zone NOT NULL,
  created_by uuid,
  CONSTRAINT message_pkey PRIMARY KEY (id),
  CONSTRAINT message_external_id_check CHECK ((length(external_id) <= 200)),
  CONSTRAINT message_kind_check CHECK ((kind = ANY (ARRAY['appointment'::text, 'balance'::text, 'recall'::text]))),
  CONSTRAINT message_status_check CHECK ((status = ANY (ARRAY['prepared'::text, 'sent'::text, 'delivered'::text, 'read'::text, 'failed'::text]))),
  CONSTRAINT message_text_check CHECK (((length(text) >= 1) AND (length(text) <= 2000)))
);
CREATE INDEX ix_message_patient ON message USING btree (clinic_id, patient_id, at DESC, id DESC);


-- ---------------------------------------------------------------- practice

-- 0007 practice management: expenses, stock with a ledger, lab orders, tasks, implants, sterilization cycles, equipment.
CREATE TABLE expense (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  day date NOT NULL,
  label text NOT NULL,
  amount numeric(12,2) NOT NULL,
  category text,
  created_at timestamp with time zone NOT NULL,
  created_by uuid,
  voided_at timestamp with time zone,
  void_reason text,
  CONSTRAINT expense_pkey PRIMARY KEY (id),
  CONSTRAINT expense_amount_check CHECK ((amount > (0)::numeric)),
  CONSTRAINT expense_category_check CHECK ((category = ANY (ARRAY['rent'::text, 'salaries'::text, 'supplies'::text, 'lab'::text, 'equipment'::text, 'utilities'::text, 'taxes'::text, 'other'::text]))),
  CONSTRAINT expense_check CHECK (((voided_at IS NULL) = (void_reason IS NULL))),
  CONSTRAINT expense_label_check CHECK (((length(btrim(label)) >= 1) AND (length(btrim(label)) <= 200))),
  CONSTRAINT expense_void_reason_check CHECK ((length(void_reason) <= 500))
);
CREATE INDEX ix_expense_day ON expense USING btree (clinic_id, day DESC, id DESC) WHERE (voided_at IS NULL);

CREATE TABLE stock_item (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  name text NOT NULL,
  qty integer DEFAULT 0 NOT NULL,
  min_qty integer DEFAULT 0 NOT NULL,
  unit text,
  expires date,
  supplier text,
  archived_at timestamp with time zone,
  photo_file_id uuid,
  CONSTRAINT stock_item_pkey PRIMARY KEY (id),
  CONSTRAINT stock_item_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT stock_item_min_qty_check CHECK ((min_qty >= 0)),
  CONSTRAINT stock_item_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 200))),
  CONSTRAINT stock_item_qty_check CHECK ((qty >= 0)),
  CONSTRAINT stock_item_supplier_check CHECK ((length(supplier) <= 200)),
  CONSTRAINT stock_item_unit_check CHECK ((length(unit) <= 20))
);
CREATE INDEX ix_stock_name ON stock_item USING btree (clinic_id, name, id) WHERE (archived_at IS NULL);

-- The ledger. change is signed, after is the balance once applied. The sum of an item's changes always equals its qty.
CREATE TABLE stock_movement (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  item_id uuid NOT NULL,
  day date NOT NULL,
  kind text NOT NULL,
  change integer NOT NULL,
  after integer NOT NULL,
  reason text,
  staff_id uuid,
  at timestamp with time zone NOT NULL,
  CONSTRAINT stock_movement_pkey PRIMARY KEY (id),
  CONSTRAINT stock_movement_after_check CHECK ((after >= 0)),
  CONSTRAINT stock_movement_change_check CHECK ((change <> 0)),
  CONSTRAINT stock_movement_kind_check CHECK ((kind = ANY (ARRAY['in'::text, 'out'::text, 'waste'::text, 'adjust'::text, 'opening'::text]))),
  CONSTRAINT stock_movement_reason_check CHECK ((length(reason) <= 300))
);
CREATE INDEX ix_stockmove ON stock_movement USING btree (item_id, at DESC, id DESC);

CREATE TABLE lab_order (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  work text NOT NULL,
  lab text NOT NULL,
  due date NOT NULL,
  status text DEFAULT 'sent'::text NOT NULL,
  tooth text,
  shade text,
  cost numeric(12,2),
  created_at timestamp with time zone NOT NULL,
  CONSTRAINT lab_order_pkey PRIMARY KEY (id),
  CONSTRAINT lab_order_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT lab_order_cost_check CHECK ((cost >= (0)::numeric)),
  CONSTRAINT lab_order_lab_check CHECK (((length(btrim(lab)) >= 1) AND (length(btrim(lab)) <= 200))),
  CONSTRAINT lab_order_shade_check CHECK ((length(shade) <= 20)),
  CONSTRAINT lab_order_status_check CHECK ((status = ANY (ARRAY['sent'::text, 'ready'::text, 'fitted'::text, 'remake'::text, 'cancelled'::text]))),
  CONSTRAINT lab_order_tooth_check CHECK ((tooth ~ '^[1-8][1-8]$'::text)),
  CONSTRAINT lab_order_work_check CHECK (((length(btrim(work)) >= 1) AND (length(btrim(work)) <= 200)))
);
CREATE INDEX ix_lab_due ON lab_order USING btree (clinic_id, due, id);
CREATE INDEX ix_lab_patient ON lab_order USING btree (clinic_id, patient_id, created_at DESC);

CREATE TABLE lab_event (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  order_id uuid NOT NULL,
  day date NOT NULL,
  status text NOT NULL,
  staff_id uuid,
  note text,
  at timestamp with time zone NOT NULL,
  CONSTRAINT lab_event_pkey PRIMARY KEY (id),
  CONSTRAINT lab_event_note_check CHECK ((length(note) <= 500))
);
CREATE INDEX ix_labevent ON lab_event USING btree (order_id, at, id);

CREATE TABLE task (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  text text NOT NULL,
  done boolean DEFAULT false NOT NULL,
  created_at timestamp with time zone NOT NULL,
  created_by uuid,
  CONSTRAINT task_pkey PRIMARY KEY (id),
  CONSTRAINT task_text_check CHECK (((length(btrim(text)) >= 1) AND (length(btrim(text)) <= 500)))
);
CREATE INDEX ix_task ON task USING btree (clinic_id, done, created_at, id);

-- Which implant (brand, lot) went into which tooth: needed if a lot is ever recalled. Never edited.
CREATE TABLE implant_record (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  tooth text NOT NULL,
  brand text NOT NULL,
  lot text NOT NULL,
  day date NOT NULL,
  created_at timestamp with time zone NOT NULL,
  created_by uuid,
  CONSTRAINT implant_record_pkey PRIMARY KEY (id),
  CONSTRAINT implant_record_brand_check CHECK (((length(btrim(brand)) >= 1) AND (length(btrim(brand)) <= 100))),
  CONSTRAINT implant_record_lot_check CHECK (((length(btrim(lot)) >= 1) AND (length(btrim(lot)) <= 60))),
  CONSTRAINT implant_record_tooth_check CHECK ((tooth ~ '^[1-8][1-8]$'::text))
);
CREATE INDEX ix_implant_lot ON implant_record USING btree (clinic_id, lot, id);
CREATE INDEX ix_implant_patient ON implant_record USING btree (clinic_id, patient_id, day DESC);

CREATE TABLE sterilization_cycle (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  day date NOT NULL,
  device text NOT NULL,
  lot text NOT NULL,
  operator text NOT NULL,
  created_at timestamp with time zone NOT NULL,
  CONSTRAINT sterilization_cycle_pkey PRIMARY KEY (id),
  CONSTRAINT sterilization_cycle_device_check CHECK (((length(btrim(device)) >= 1) AND (length(btrim(device)) <= 100))),
  CONSTRAINT sterilization_cycle_lot_check CHECK (((length(btrim(lot)) >= 1) AND (length(btrim(lot)) <= 60))),
  CONSTRAINT sterilization_cycle_operator_check CHECK (((length(btrim(operator)) >= 1) AND (length(btrim(operator)) <= 100)))
);
CREATE INDEX ix_steril ON sterilization_cycle USING btree (clinic_id, day DESC, id DESC);

CREATE TABLE equipment (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  name text NOT NULL,
  serial text,
  location text,
  every_months integer,
  last_service date,
  archived_at timestamp with time zone,
  CONSTRAINT equipment_pkey PRIMARY KEY (id),
  CONSTRAINT equipment_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT equipment_every_months_check CHECK (((every_months >= 1) AND (every_months <= 120))),
  CONSTRAINT equipment_location_check CHECK ((length(location) <= 100)),
  CONSTRAINT equipment_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 200))),
  CONSTRAINT equipment_serial_check CHECK ((length(serial) <= 100))
);
CREATE INDEX ix_equipment ON equipment USING btree (clinic_id, name, id) WHERE (archived_at IS NULL);

CREATE TABLE equipment_service (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  equipment_id uuid NOT NULL,
  day date NOT NULL,
  note text,
  at timestamp with time zone NOT NULL,
  CONSTRAINT equipment_service_pkey PRIMARY KEY (id),
  CONSTRAINT equipment_service_note_check CHECK ((length(note) <= 500))
);
CREATE INDEX ix_eqservice ON equipment_service USING btree (equipment_id, day DESC, id DESC);


-- ---------------------------------------------------------------- visits library

-- 0008 visit notes, quotes, and the clinic's medication / allergy lists with each patient's records.
CREATE TABLE visit_note (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  appointment_id uuid,
  dentist_id uuid,
  complaint text,
  findings text,
  care text,
  prescription jsonb DEFAULT '[]'::jsonb NOT NULL,
  version integer DEFAULT 1 NOT NULL,
  at timestamp with time zone NOT NULL,
  created_by uuid,
  voided_at timestamp with time zone,
  void_reason text,
  CONSTRAINT visit_note_pkey PRIMARY KEY (id),
  CONSTRAINT visit_note_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT visit_note_care_check CHECK ((length(care) <= 4000)),
  CONSTRAINT visit_note_check CHECK (((voided_at IS NULL) = (void_reason IS NULL))),
  CONSTRAINT visit_note_complaint_check CHECK ((length(complaint) <= 4000)),
  CONSTRAINT visit_note_findings_check CHECK ((length(findings) <= 4000)),
  CONSTRAINT visit_note_prescription_check CHECK (((jsonb_typeof(prescription) = 'array'::text) AND (jsonb_array_length(prescription) <= 30))),
  CONSTRAINT visit_note_void_reason_check CHECK ((length(void_reason) <= 500))
);
CREATE INDEX ix_visit_patient ON visit_note USING btree (clinic_id, patient_id, at DESC, id DESC);

-- A correction keeps what was there before.
CREATE TABLE visit_note_revision (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  note_id uuid NOT NULL,
  version integer NOT NULL,
  complaint text,
  findings text,
  care text,
  prescription jsonb NOT NULL,
  at timestamp with time zone NOT NULL,
  staff_id uuid,
  CONSTRAINT visit_note_revision_pkey PRIMARY KEY (id)
);
CREATE INDEX ix_visit_rev ON visit_note_revision USING btree (note_id, version);

-- Quotes: a newer quote supersedes an unanswered older one; nothing is deleted or edited.
CREATE TABLE plan_proposal (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  version integer NOT NULL,
  lines jsonb NOT NULL,
  total numeric(12,2) NOT NULL,
  status text DEFAULT 'proposed'::text NOT NULL,
  at timestamp with time zone NOT NULL,
  decided_at timestamp with time zone,
  created_by uuid,
  CONSTRAINT plan_proposal_pkey PRIMARY KEY (id),
  CONSTRAINT plan_proposal_clinic_id_patient_id_version_key UNIQUE (clinic_id, patient_id, version),
  CONSTRAINT plan_proposal_check CHECK (((status = ANY (ARRAY['accepted'::text, 'declined'::text])) = (decided_at IS NOT NULL))),
  CONSTRAINT plan_proposal_lines_check CHECK (((jsonb_typeof(lines) = 'array'::text) AND ((jsonb_array_length(lines) >= 1) AND (jsonb_array_length(lines) <= 60)))),
  CONSTRAINT plan_proposal_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'accepted'::text, 'declined'::text, 'superseded'::text]))),
  CONSTRAINT plan_proposal_total_check CHECK ((total >= (0)::numeric)),
  CONSTRAINT plan_proposal_version_check CHECK ((version >= 1))
);
CREATE INDEX ix_proposal ON plan_proposal USING btree (clinic_id, patient_id, version DESC);

-- The clinic's medication master list. A generic stands alone; a brand points at a generic. Nothing is built in.
CREATE TABLE lib_medication (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  kind text NOT NULL,
  name text NOT NULL,
  generic_id uuid,
  notes text,
  review_conditions jsonb DEFAULT '[]'::jsonb NOT NULL,
  hidden boolean DEFAULT false NOT NULL,
  external_id text,
  CONSTRAINT lib_medication_pkey PRIMARY KEY (id),
  CONSTRAINT lib_medication_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT lib_medication_check CHECK (((kind = 'brand'::text) = (generic_id IS NOT NULL))),
  CONSTRAINT lib_medication_external_id_check CHECK ((length(external_id) <= 100)),
  CONSTRAINT lib_medication_kind_check CHECK ((kind = ANY (ARRAY['generic'::text, 'brand'::text]))),
  CONSTRAINT lib_medication_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 200))),
  CONSTRAINT lib_medication_notes_check CHECK ((length(notes) <= 2000)),
  CONSTRAINT lib_medication_review_conditions_check CHECK (((jsonb_typeof(review_conditions) = 'array'::text) AND (jsonb_array_length(review_conditions) <= 30)))
);
CREATE INDEX ix_libmed ON lib_medication USING btree (clinic_id, name, id);

CREATE TABLE allergy_def (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  name text NOT NULL,
  medication_id uuid,
  external_id text,
  hidden boolean DEFAULT false NOT NULL,
  CONSTRAINT allergy_def_pkey PRIMARY KEY (id),
  CONSTRAINT allergy_def_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT allergy_def_external_id_check CHECK ((length(external_id) <= 100)),
  CONSTRAINT allergy_def_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 200)))
);
CREATE INDEX ix_allergydef ON allergy_def USING btree (clinic_id, name, id);

CREATE TABLE patient_allergy (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  allergy_id uuid NOT NULL,
  label text NOT NULL,
  reaction text,
  reaction_date date,
  active boolean DEFAULT true NOT NULL,
  legacy_text text,
  created_at timestamp with time zone NOT NULL,
  removed_at timestamp with time zone,
  CONSTRAINT patient_allergy_pkey PRIMARY KEY (id),
  CONSTRAINT patient_allergy_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT patient_allergy_label_check CHECK (((length(btrim(label)) >= 1) AND (length(btrim(label)) <= 200))),
  CONSTRAINT patient_allergy_legacy_text_check CHECK ((length(legacy_text) <= 500)),
  CONSTRAINT patient_allergy_reaction_check CHECK ((length(reaction) <= 500))
);
CREATE INDEX ix_pallergy ON patient_allergy USING btree (clinic_id, patient_id, created_at, id) WHERE (removed_at IS NULL);

CREATE TABLE patient_medication (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  medication_id uuid NOT NULL,
  label text NOT NULL,
  notes text,
  start_day date,
  stop_day date,
  active boolean DEFAULT true NOT NULL,
  source text,
  prescription_id uuid,
  legacy_text text,
  created_at timestamp with time zone NOT NULL,
  removed_at timestamp with time zone,
  CONSTRAINT patient_medication_pkey PRIMARY KEY (id),
  CONSTRAINT patient_medication_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT patient_medication_check CHECK (((stop_day IS NULL) OR (start_day IS NULL) OR (stop_day >= start_day))),
  CONSTRAINT patient_medication_label_check CHECK (((length(btrim(label)) >= 1) AND (length(btrim(label)) <= 200))),
  CONSTRAINT patient_medication_legacy_text_check CHECK ((length(legacy_text) <= 500)),
  CONSTRAINT patient_medication_notes_check CHECK ((length(notes) <= 500)),
  CONSTRAINT patient_medication_source_check CHECK ((source = ANY (ARRAY['manual'::text, 'prescribed'::text, 'reported'::text])))
);
CREATE INDEX ix_pmed ON patient_medication USING btree (clinic_id, patient_id, created_at, id) WHERE (removed_at IS NULL);

-- What happened to a patient's allergy or medication record (the frontend's `history`).
CREATE TABLE patient_record_event (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  record_id uuid NOT NULL,
  kind text NOT NULL,
  what text NOT NULL,
  note text,
  at timestamp with time zone NOT NULL,
  staff_id uuid,
  CONSTRAINT patient_record_event_pkey PRIMARY KEY (id),
  CONSTRAINT patient_record_event_kind_check CHECK ((kind = ANY (ARRAY['allergy'::text, 'medication'::text]))),
  CONSTRAINT patient_record_event_note_check CHECK ((length(note) <= 500)),
  CONSTRAINT patient_record_event_what_check CHECK ((length(what) <= 60))
);
CREATE INDEX ix_precord_event ON patient_record_event USING btree (record_id, at, id);


-- ---------------------------------------------------------------- files

-- 0010 central file storage. ONE table describes every uploaded file (X-rays, photos, documents, lab attachments, avatars, product images);
-- the bytes live in the PRIVATE R2 bucket under r2_key. Replaces the patient-only `document` table (its live rows are carried over).
CREATE TABLE file (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  purpose text NOT NULL,
  name text NOT NULL,
  content_type text NOT NULL,
  size bigint NOT NULL,
  r2_key text NOT NULL,
  status text DEFAULT 'pending'::text NOT NULL,
  patient_id uuid,
  lab_order_id uuid,
  subject_id uuid,
  uploaded_by uuid,
  created_at timestamp with time zone NOT NULL,
  ready_at timestamp with time zone,
  voided_at timestamp with time zone,
  void_reason text,
  tooth text,
  CONSTRAINT file_pkey PRIMARY KEY (id),
  CONSTRAINT file_clinic_id_id_key UNIQUE (clinic_id, id),
  CONSTRAINT file_r2_key_key UNIQUE (r2_key),
  CONSTRAINT file_check CHECK (((voided_at IS NULL) = (void_reason IS NULL))),
  CONSTRAINT file_check1 CHECK (((status = 'ready'::text) = (ready_at IS NOT NULL))),
  CONSTRAINT file_check2 CHECK ( CASE WHEN (purpose = ANY (ARRAY['patient_document'::text, 'xray'::text, 'clinical_image'::text])) THEN ((patient_id IS NOT NULL) AND (lab_order_id IS NULL) AND (subject_id IS NULL)) WHEN (purpose = 'lab_attachment'::text) THEN ((lab_order_id IS NOT NULL) AND (patient_id IS NOT NULL) AND (subject_id IS NULL)) ELSE ((subject_id IS NOT NULL) AND (patient_id IS NULL) AND (lab_order_id IS NULL)) END),
  CONSTRAINT file_content_type_check CHECK ((content_type = ANY (ARRAY['application/pdf'::text, 'image/jpeg'::text, 'image/png'::text, 'image/webp'::text, 'application/dicom'::text]))),
  CONSTRAINT file_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 200))),
  CONSTRAINT file_purpose_check CHECK ((purpose = ANY (ARRAY['patient_document'::text, 'xray'::text, 'clinical_image'::text, 'lab_attachment'::text, 'patient_photo'::text, 'staff_photo'::text, 'dentist_photo'::text, 'product_image'::text]))),
  CONSTRAINT file_size_check CHECK (((size >= 1) AND (size <= 104857600))),
  CONSTRAINT file_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'ready'::text]))),
  CONSTRAINT file_tooth_check CHECK ((tooth ~ '^[1-8][1-8]$'::text)),
  CONSTRAINT file_void_reason_check CHECK ((length(void_reason) <= 500))
);
CREATE INDEX ix_file_lab ON file USING btree (clinic_id, lab_order_id, created_at DESC, id DESC) WHERE ((status = 'ready'::text) AND (voided_at IS NULL) AND (lab_order_id IS NOT NULL));
CREATE INDEX ix_file_patient ON file USING btree (clinic_id, patient_id, created_at DESC, id DESC) WHERE ((status = 'ready'::text) AND (voided_at IS NULL) AND (patient_id IS NOT NULL));
CREATE INDEX ix_file_pending ON file USING btree (created_at) WHERE (status = 'pending'::text);
CREATE INDEX ix_file_removed ON file USING btree (voided_at) WHERE (voided_at IS NOT NULL);


-- ---------------------------------------------------------------- subscription public listing

-- 0016 subscriptions and the public clinic listing. A clinic appears on the public directory only while a subscription period covers today (and its own profile says "published").
-- Periods never overlap for one clinic (EXCLUDE), so "active today" is unambiguous. Only the operator console writes this table; clinics cannot.
CREATE TABLE clinic_subscription (
  id uuid NOT NULL,
  clinic_id uuid NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  note text,
  created_at timestamp with time zone NOT NULL,
  CONSTRAINT clinic_subscription_pkey PRIMARY KEY (id),
  CONSTRAINT clinic_subscription_check CHECK ((ends_on >= starts_on)),
  CONSTRAINT clinic_subscription_note_check CHECK ((length(note) <= 500)),
  CONSTRAINT clinic_subscription_clinic_id_daterange_excl EXCLUDE USING gist (clinic_id WITH =, daterange(starts_on, ends_on, '[]'::text) WITH &&)
);
CREATE INDEX ix_subscription_active ON clinic_subscription USING btree (clinic_id, ends_on DESC);


-- ---------------------------------------------------------------- catalog profile

-- 0017 catalog and structured public profile.
-- Specialties, services and languages are a fixed catalog with stable ids and FR/AR/EN labels. Clinics reference ids; they never type options.
-- Disabling an option (active = false) hides it from new choices but keeps every clinic's existing selection, so nothing is erased silently.
CREATE TABLE catalog_item (
  id text NOT NULL,
  kind text NOT NULL,
  parent_id text,
  parent_kind text GENERATED ALWAYS AS (CASE WHEN (parent_id IS NULL) THEN NULL::text ELSE 'specialty'::text END) STORED,
  labels jsonb NOT NULL,
  active boolean DEFAULT true NOT NULL,
  position integer DEFAULT 0 NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT catalog_item_pkey PRIMARY KEY (id),
  CONSTRAINT catalog_item_id_kind_key UNIQUE (id, kind),
  CONSTRAINT catalog_item_check CHECK (((parent_id IS NULL) OR (kind = 'service'::text))),
  CONSTRAINT catalog_item_id_check CHECK ((id ~ '^[a-z][a-z0-9_]{1,59}$'::text)),
  CONSTRAINT catalog_item_kind_check CHECK ((kind = ANY (ARRAY['specialty'::text, 'service'::text, 'language'::text]))),
  CONSTRAINT catalog_item_labels_check CHECK (((jsonb_typeof(labels) = 'object'::text) AND (labels ? 'en'::text) AND (labels ? 'fr'::text) AND (labels ? 'ar'::text)))
);
CREATE INDEX ix_catalog_kind ON catalog_item USING btree (kind, "position", id);

-- What a clinic selected. A service may carry its own short description and an optional price range; a specialty or language is just a reference.
CREATE TABLE clinic_catalog_item (
  clinic_id uuid NOT NULL,
  item_id text NOT NULL,
  description text,
  price_from numeric(12,2),
  price_to numeric(12,2),
  visible boolean DEFAULT true NOT NULL,
  position integer DEFAULT 0 NOT NULL,
  CONSTRAINT clinic_catalog_item_pkey PRIMARY KEY (clinic_id, item_id),
  CONSTRAINT clinic_catalog_item_check CHECK (((price_to IS NULL) OR ((price_from IS NOT NULL) AND (price_to >= price_from)))),
  CONSTRAINT clinic_catalog_item_description_check CHECK ((length(description) <= 300)),
  CONSTRAINT clinic_catalog_item_price_from_check CHECK ((price_from >= (0)::numeric))
);
CREATE INDEX ix_clinic_catalog_item ON clinic_catalog_item USING btree (item_id, clinic_id);


-- ---------------------------------------------------------------- foreign keys

ALTER TABLE staff ADD CONSTRAINT staff_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE staff ADD CONSTRAINT staff_clinic_id_photo_file_id_fkey FOREIGN KEY (clinic_id, photo_file_id) REFERENCES file(clinic_id, id);
ALTER TABLE staff_permission ADD CONSTRAINT staff_permission_clinic_id_staff_id_fkey FOREIGN KEY (clinic_id, staff_id) REFERENCES staff(clinic_id, id) ON DELETE CASCADE;
ALTER TABLE auth_session ADD CONSTRAINT auth_session_clinic_id_staff_id_fkey FOREIGN KEY (clinic_id, staff_id) REFERENCES staff(clinic_id, id) ON DELETE CASCADE;
ALTER TABLE audit_event ADD CONSTRAINT audit_event_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE audit_event ADD CONSTRAINT audit_event_clinic_id_staff_id_fkey FOREIGN KEY (clinic_id, staff_id) REFERENCES staff(clinic_id, id);
ALTER TABLE doc_counter ADD CONSTRAINT doc_counter_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE patient ADD CONSTRAINT patient_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE patient ADD CONSTRAINT patient_clinic_id_photo_file_id_fkey FOREIGN KEY (clinic_id, photo_file_id) REFERENCES file(clinic_id, id);
ALTER TABLE patient ADD CONSTRAINT patient_merged_into_fk FOREIGN KEY (clinic_id, merged_into_id) REFERENCES patient(clinic_id, id);
ALTER TABLE chair ADD CONSTRAINT chair_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE dentist_profile ADD CONSTRAINT dentist_profile_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE dentist_profile ADD CONSTRAINT dentist_profile_clinic_id_photo_file_id_fkey FOREIGN KEY (clinic_id, photo_file_id) REFERENCES file(clinic_id, id);
ALTER TABLE dentist_profile ADD CONSTRAINT dentist_profile_clinic_id_staff_id_fkey FOREIGN KEY (clinic_id, staff_id) REFERENCES staff(clinic_id, id);
ALTER TABLE appointment ADD CONSTRAINT appointment_clinic_id_chair_id_fkey FOREIGN KEY (clinic_id, chair_id) REFERENCES chair(clinic_id, id);
ALTER TABLE appointment ADD CONSTRAINT appointment_clinic_id_created_by_fkey FOREIGN KEY (clinic_id, created_by) REFERENCES staff(clinic_id, id);
ALTER TABLE appointment ADD CONSTRAINT appointment_clinic_id_dentist_id_fkey FOREIGN KEY (clinic_id, dentist_id) REFERENCES dentist_profile(clinic_id, id);
ALTER TABLE appointment ADD CONSTRAINT appointment_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE appointment ADD CONSTRAINT appointment_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE appointment_status_change ADD CONSTRAINT appointment_status_change_clinic_id_appointment_id_fkey FOREIGN KEY (clinic_id, appointment_id) REFERENCES appointment(clinic_id, id);
ALTER TABLE appointment_status_change ADD CONSTRAINT appointment_status_change_clinic_id_staff_id_fkey FOREIGN KEY (clinic_id, staff_id) REFERENCES staff(clinic_id, id);
ALTER TABLE appointment_schedule_change ADD CONSTRAINT appointment_schedule_change_clinic_id_appointment_id_fkey FOREIGN KEY (clinic_id, appointment_id) REFERENCES appointment(clinic_id, id);
ALTER TABLE appointment_schedule_change ADD CONSTRAINT appointment_schedule_change_clinic_id_staff_id_fkey FOREIGN KEY (clinic_id, staff_id) REFERENCES staff(clinic_id, id);
ALTER TABLE invoice ADD CONSTRAINT invoice_clinic_id_cancels_id_fkey FOREIGN KEY (clinic_id, cancels_id) REFERENCES invoice(clinic_id, id);
ALTER TABLE invoice ADD CONSTRAINT invoice_clinic_id_created_by_fkey FOREIGN KEY (clinic_id, created_by) REFERENCES staff(clinic_id, id);
ALTER TABLE invoice ADD CONSTRAINT invoice_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE invoice ADD CONSTRAINT invoice_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE invoice_line ADD CONSTRAINT invoice_line_clinic_id_invoice_id_fkey FOREIGN KEY (clinic_id, invoice_id) REFERENCES invoice(clinic_id, id);
ALTER TABLE payment ADD CONSTRAINT payment_clinic_id_created_by_fkey FOREIGN KEY (clinic_id, created_by) REFERENCES staff(clinic_id, id);
ALTER TABLE payment ADD CONSTRAINT payment_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE payment ADD CONSTRAINT payment_clinic_id_invoice_id_fkey FOREIGN KEY (clinic_id, invoice_id) REFERENCES invoice(clinic_id, id);
ALTER TABLE payment ADD CONSTRAINT payment_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE refund ADD CONSTRAINT refund_clinic_id_created_by_fkey FOREIGN KEY (clinic_id, created_by) REFERENCES staff(clinic_id, id);
ALTER TABLE refund ADD CONSTRAINT refund_clinic_id_credit_note_id_fkey FOREIGN KEY (clinic_id, credit_note_id) REFERENCES invoice(clinic_id, id);
ALTER TABLE refund ADD CONSTRAINT refund_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE patient_medical ADD CONSTRAINT patient_medical_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE patient_medical ADD CONSTRAINT patient_medical_clinic_id_updated_by_fkey FOREIGN KEY (clinic_id, updated_by) REFERENCES staff(clinic_id, id);
ALTER TABLE medical_revision ADD CONSTRAINT medical_revision_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE chart_head ADD CONSTRAINT chart_head_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE chart_tooth ADD CONSTRAINT chart_tooth_clinic_id_updated_by_fkey FOREIGN KEY (clinic_id, updated_by) REFERENCES staff(clinic_id, id);
ALTER TABLE chart_tooth ADD CONSTRAINT chart_tooth_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES chart_head(patient_id);
ALTER TABLE chart_section ADD CONSTRAINT chart_section_clinic_id_updated_by_fkey FOREIGN KEY (clinic_id, updated_by) REFERENCES staff(clinic_id, id);
ALTER TABLE chart_section ADD CONSTRAINT chart_section_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES chart_head(patient_id);
ALTER TABLE chart_revision ADD CONSTRAINT chart_revision_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE chart_revision ADD CONSTRAINT chart_revision_clinic_id_staff_id_fkey FOREIGN KEY (clinic_id, staff_id) REFERENCES staff(clinic_id, id);
ALTER TABLE exam ADD CONSTRAINT exam_clinic_id_created_by_fkey FOREIGN KEY (clinic_id, created_by) REFERENCES staff(clinic_id, id);
ALTER TABLE exam ADD CONSTRAINT exam_clinic_id_dentist_id_fkey FOREIGN KEY (clinic_id, dentist_id) REFERENCES dentist_profile(clinic_id, id);
ALTER TABLE exam ADD CONSTRAINT exam_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE treatment_item ADD CONSTRAINT treatment_item_clinic_id_appointment_id_fkey FOREIGN KEY (clinic_id, appointment_id) REFERENCES appointment(clinic_id, id);
ALTER TABLE treatment_item ADD CONSTRAINT treatment_item_clinic_id_created_by_fkey FOREIGN KEY (clinic_id, created_by) REFERENCES staff(clinic_id, id);
ALTER TABLE treatment_item ADD CONSTRAINT treatment_item_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE rx_template ADD CONSTRAINT rx_template_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE rx_template ADD CONSTRAINT rx_template_clinic_id_owner_staff_id_fkey FOREIGN KEY (clinic_id, owner_staff_id) REFERENCES staff(clinic_id, id);
ALTER TABLE prescription ADD CONSTRAINT prescription_clinic_id_appointment_id_fkey FOREIGN KEY (clinic_id, appointment_id) REFERENCES appointment(clinic_id, id);
ALTER TABLE prescription ADD CONSTRAINT prescription_clinic_id_corrects_id_fkey FOREIGN KEY (clinic_id, corrects_id) REFERENCES prescription(clinic_id, id);
ALTER TABLE prescription ADD CONSTRAINT prescription_clinic_id_created_by_fkey FOREIGN KEY (clinic_id, created_by) REFERENCES staff(clinic_id, id);
ALTER TABLE prescription ADD CONSTRAINT prescription_clinic_id_dentist_id_fkey FOREIGN KEY (clinic_id, dentist_id) REFERENCES dentist_profile(clinic_id, id);
ALTER TABLE prescription ADD CONSTRAINT prescription_clinic_id_issued_by_fkey FOREIGN KEY (clinic_id, issued_by) REFERENCES staff(clinic_id, id);
ALTER TABLE prescription ADD CONSTRAINT prescription_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE prescription ADD CONSTRAINT prescription_clinic_id_template_id_fkey FOREIGN KEY (clinic_id, template_id) REFERENCES rx_template(clinic_id, id);
ALTER TABLE prescription_event ADD CONSTRAINT prescription_event_clinic_id_prescription_id_fkey FOREIGN KEY (clinic_id, prescription_id) REFERENCES prescription(clinic_id, id);
ALTER TABLE clinic_settings ADD CONSTRAINT clinic_settings_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE clinic_closure ADD CONSTRAINT clinic_closure_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE catalog_entry ADD CONSTRAINT catalog_entry_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE letter ADD CONSTRAINT letter_clinic_id_created_by_fkey FOREIGN KEY (clinic_id, created_by) REFERENCES staff(clinic_id, id);
ALTER TABLE letter ADD CONSTRAINT letter_clinic_id_dentist_id_fkey FOREIGN KEY (clinic_id, dentist_id) REFERENCES dentist_profile(clinic_id, id);
ALTER TABLE letter ADD CONSTRAINT letter_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE patient_insurance ADD CONSTRAINT patient_insurance_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE message ADD CONSTRAINT message_clinic_id_appointment_id_fkey FOREIGN KEY (clinic_id, appointment_id) REFERENCES appointment(clinic_id, id);
ALTER TABLE message ADD CONSTRAINT message_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE expense ADD CONSTRAINT expense_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE stock_item ADD CONSTRAINT stock_item_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE stock_item ADD CONSTRAINT stock_item_clinic_id_photo_file_id_fkey FOREIGN KEY (clinic_id, photo_file_id) REFERENCES file(clinic_id, id);
ALTER TABLE stock_movement ADD CONSTRAINT stock_movement_clinic_id_item_id_fkey FOREIGN KEY (clinic_id, item_id) REFERENCES stock_item(clinic_id, id);
ALTER TABLE stock_movement ADD CONSTRAINT stock_movement_clinic_id_staff_id_fkey FOREIGN KEY (clinic_id, staff_id) REFERENCES staff(clinic_id, id);
ALTER TABLE lab_order ADD CONSTRAINT lab_order_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE lab_event ADD CONSTRAINT lab_event_clinic_id_order_id_fkey FOREIGN KEY (clinic_id, order_id) REFERENCES lab_order(clinic_id, id);
ALTER TABLE task ADD CONSTRAINT task_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE implant_record ADD CONSTRAINT implant_record_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE sterilization_cycle ADD CONSTRAINT sterilization_cycle_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE equipment ADD CONSTRAINT equipment_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE equipment_service ADD CONSTRAINT equipment_service_clinic_id_equipment_id_fkey FOREIGN KEY (clinic_id, equipment_id) REFERENCES equipment(clinic_id, id);
ALTER TABLE visit_note ADD CONSTRAINT visit_note_clinic_id_appointment_id_fkey FOREIGN KEY (clinic_id, appointment_id) REFERENCES appointment(clinic_id, id);
ALTER TABLE visit_note ADD CONSTRAINT visit_note_clinic_id_dentist_id_fkey FOREIGN KEY (clinic_id, dentist_id) REFERENCES dentist_profile(clinic_id, id);
ALTER TABLE visit_note ADD CONSTRAINT visit_note_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE visit_note_revision ADD CONSTRAINT visit_note_revision_clinic_id_note_id_fkey FOREIGN KEY (clinic_id, note_id) REFERENCES visit_note(clinic_id, id);
ALTER TABLE plan_proposal ADD CONSTRAINT plan_proposal_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE lib_medication ADD CONSTRAINT lib_medication_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE lib_medication ADD CONSTRAINT lib_medication_clinic_id_generic_id_fkey FOREIGN KEY (clinic_id, generic_id) REFERENCES lib_medication(clinic_id, id);
ALTER TABLE allergy_def ADD CONSTRAINT allergy_def_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE allergy_def ADD CONSTRAINT allergy_def_clinic_id_medication_id_fkey FOREIGN KEY (clinic_id, medication_id) REFERENCES lib_medication(clinic_id, id);
ALTER TABLE patient_allergy ADD CONSTRAINT patient_allergy_clinic_id_allergy_id_fkey FOREIGN KEY (clinic_id, allergy_id) REFERENCES allergy_def(clinic_id, id);
ALTER TABLE patient_allergy ADD CONSTRAINT patient_allergy_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE patient_medication ADD CONSTRAINT patient_medication_clinic_id_medication_id_fkey FOREIGN KEY (clinic_id, medication_id) REFERENCES lib_medication(clinic_id, id);
ALTER TABLE patient_medication ADD CONSTRAINT patient_medication_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE patient_medication ADD CONSTRAINT patient_medication_clinic_id_prescription_id_fkey FOREIGN KEY (clinic_id, prescription_id) REFERENCES prescription(clinic_id, id);
ALTER TABLE file ADD CONSTRAINT file_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE file ADD CONSTRAINT file_clinic_id_lab_order_id_fkey FOREIGN KEY (clinic_id, lab_order_id) REFERENCES lab_order(clinic_id, id);
ALTER TABLE file ADD CONSTRAINT file_clinic_id_patient_id_fkey FOREIGN KEY (clinic_id, patient_id) REFERENCES patient(clinic_id, id);
ALTER TABLE file ADD CONSTRAINT file_clinic_id_uploaded_by_fkey FOREIGN KEY (clinic_id, uploaded_by) REFERENCES staff(clinic_id, id);
ALTER TABLE clinic_subscription ADD CONSTRAINT clinic_subscription_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE catalog_item ADD CONSTRAINT catalog_item_parent_id_parent_kind_fkey FOREIGN KEY (parent_id, parent_kind) REFERENCES catalog_item(id, kind);
ALTER TABLE clinic_catalog_item ADD CONSTRAINT clinic_catalog_item_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinic(id);
ALTER TABLE clinic_catalog_item ADD CONSTRAINT clinic_catalog_item_item_id_fkey FOREIGN KEY (item_id) REFERENCES catalog_item(id);

-- ---------------------------------------------------------------- triggers

CREATE TRIGGER audit_event_append_only BEFORE DELETE OR UPDATE ON audit_event FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER appointment_status_change_append_only BEFORE DELETE OR UPDATE ON appointment_status_change FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER appointment_schedule_change_append_only BEFORE DELETE OR UPDATE ON appointment_schedule_change FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER invoice_guard BEFORE DELETE OR UPDATE ON invoice FOR EACH ROW EXECUTE FUNCTION guard_invoice();
CREATE TRIGGER invoice_line_append_only BEFORE DELETE OR UPDATE ON invoice_line FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER payment_guard BEFORE DELETE OR UPDATE ON payment FOR EACH ROW EXECUTE FUNCTION guard_payment();
CREATE TRIGGER refund_append_only BEFORE DELETE OR UPDATE ON refund FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER medical_revision_append_only BEFORE DELETE OR UPDATE ON medical_revision FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER chart_head_no_delete BEFORE DELETE ON chart_head FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER chart_tooth_no_delete BEFORE DELETE ON chart_tooth FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER chart_section_no_delete BEFORE DELETE ON chart_section FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER chart_revision_append_only BEFORE DELETE OR UPDATE ON chart_revision FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER exam_guard BEFORE DELETE OR UPDATE ON exam FOR EACH ROW EXECUTE FUNCTION guard_exam();
CREATE TRIGGER treatment_item_guard BEFORE DELETE OR UPDATE ON treatment_item FOR EACH ROW EXECUTE FUNCTION guard_treatment_item();
CREATE TRIGGER prescription_guard BEFORE DELETE OR UPDATE ON prescription FOR EACH ROW EXECUTE FUNCTION guard_prescription();
CREATE TRIGGER prescription_event_append_only BEFORE DELETE OR UPDATE ON prescription_event FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER letter_append_only BEFORE DELETE OR UPDATE ON letter FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER stock_movement_append_only BEFORE DELETE OR UPDATE ON stock_movement FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER lab_order_guard BEFORE UPDATE ON lab_order FOR EACH ROW EXECUTE FUNCTION guard_lab_order();
CREATE TRIGGER lab_event_append_only BEFORE DELETE OR UPDATE ON lab_event FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER implant_append_only BEFORE DELETE OR UPDATE ON implant_record FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER steril_append_only BEFORE DELETE OR UPDATE ON sterilization_cycle FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER eqservice_append_only BEFORE DELETE OR UPDATE ON equipment_service FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER visit_note_no_delete BEFORE DELETE ON visit_note FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER visit_note_revision_append_only BEFORE DELETE OR UPDATE ON visit_note_revision FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER proposal_guard BEFORE DELETE OR UPDATE ON plan_proposal FOR EACH ROW EXECUTE FUNCTION guard_proposal();
CREATE TRIGGER precord_event_append_only BEFORE DELETE OR UPDATE ON patient_record_event FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER file_guard BEFORE DELETE OR UPDATE ON file FOR EACH ROW EXECUTE FUNCTION guard_file();
