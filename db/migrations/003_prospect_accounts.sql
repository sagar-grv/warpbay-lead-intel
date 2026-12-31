CREATE TABLE prospect_users (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  username text NOT NULL,
  username_normalized text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (username_normalized = lower(username_normalized))
);

CREATE TABLE prospect_sessions (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES prospect_users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX prospect_sessions_user_idx ON prospect_sessions(user_id, expires_at);
CREATE INDEX prospect_sessions_expiry_idx ON prospect_sessions(expires_at);

CREATE TABLE auth_rate_windows (
  bucket text NOT NULL,
  key_hash text NOT NULL,
  window_start timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  PRIMARY KEY(bucket, key_hash, window_start)
);
CREATE INDEX auth_rate_windows_expiry_idx ON auth_rate_windows(window_start);

-- Existing anonymous jobs remain intact. The constraint applies to all new jobs;
-- legacy rows can be migrated to an account separately before validation.
ALTER TABLE jobs ADD CONSTRAINT jobs_owner_user_fk
  FOREIGN KEY (owner_id) REFERENCES prospect_users(id) NOT VALID;
