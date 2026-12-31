DROP INDEX IF EXISTS jobs_owner_legacy_id_idx;
ALTER TABLE jobs DROP COLUMN IF EXISTS legacy_id;
