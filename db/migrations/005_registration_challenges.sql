CREATE TABLE registration_challenges (
  nonce_hash text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX registration_challenges_expiry_idx ON registration_challenges(expires_at);
