ALTER TABLE jobs ADD COLUMN legacy_id text;
CREATE UNIQUE INDEX jobs_owner_legacy_id_idx ON jobs(owner_id, legacy_id) WHERE legacy_id IS NOT NULL;
