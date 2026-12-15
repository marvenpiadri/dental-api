-- Which surfaces of the tooth a planned or completed procedure covers (e.g. the occlusal and distal surfaces of a filling).
-- NULL = the procedure is not recorded per surface. Existing rows are untouched.
ALTER TABLE treatment_item ADD COLUMN surfaces text[];
ALTER TABLE treatment_item ADD CONSTRAINT treatment_item_surfaces_check CHECK (
  surfaces IS NULL OR (tooth IS NOT NULL AND cardinality(surfaces) BETWEEN 1 AND 5 AND surfaces <@ ARRAY['buccal','mesial','occlusal','distal','lingual']::text[]));
