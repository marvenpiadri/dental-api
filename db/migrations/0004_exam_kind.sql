-- Periodontal exams are recorded as ordinary exam snapshots; an optional kind says which kind of periodontal exam it was.
-- NULL = an ordinary snapshot (procedure or odontogram exam). Existing rows are untouched and stay NULL. No default, no backfill.
ALTER TABLE exam ADD COLUMN kind text;
ALTER TABLE exam ADD CONSTRAINT exam_kind_check CHECK (kind IS NULL OR kind IN ('screening', 'baseline', 'review'));
