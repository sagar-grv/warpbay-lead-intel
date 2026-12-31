ALTER TABLE jobs ADD COLUMN gemini_scope text;

CREATE TABLE gemini_provider_state (
  scope text PRIMARY KEY,
  category text NOT NULL,
  failures integer NOT NULL DEFAULT 1,
  retry_at timestamptz,
  probe_id uuid,
  probe_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
