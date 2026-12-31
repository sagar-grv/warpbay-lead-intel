-- PostgreSQL 15+; additive initial migration. Apply only through db/migrate.ts.
CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL,
  name text NOT NULL,
  depth smallint NOT NULL CHECK (depth BETWEEN 1 AND 3),
  provider text NOT NULL,
  llm_config_encrypted text,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','completed','cancelled')),
  total_urls integer NOT NULL CHECK (total_urls >= 0),
  duplicates_removed integer NOT NULL DEFAULT 0 CHECK (duplicates_removed >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  archived_at timestamptz
);
CREATE INDEX jobs_owner_created_idx ON jobs(owner_id, created_at DESC, id DESC);

CREATE TABLE url_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  input_url text NOT NULL,
  normalized_url text NOT NULL,
  dedupe_key text NOT NULL,
  domain text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','queued','processing','retry_wait','scraped','classification_pending','completed','failed_terminal','cancelled')),
  scrape_attempts_count integer NOT NULL DEFAULT 0,
  classification_attempts_count integer NOT NULL DEFAULT 0,
  scrape_retry_base integer NOT NULL DEFAULT 0,
  classification_retry_base integer NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_until timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  scraped jsonb,
  content_fingerprint text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(job_id, dedupe_key)
);
CREATE INDEX url_tasks_job_state_idx ON url_tasks(job_id, state, id);
CREATE INDEX url_tasks_retry_idx ON url_tasks(next_attempt_at, id) WHERE state = 'retry_wait';
CREATE INDEX url_tasks_lease_idx ON url_tasks(lease_until, id) WHERE state = 'processing';
CREATE INDEX url_tasks_domain_idx ON url_tasks(domain, state);

CREATE TABLE domain_limits (
  domain text PRIMARY KEY,
  next_allowed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE scrape_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES url_tasks(id) ON DELETE CASCADE,
  attempt_no integer NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  outcome text,
  error text,
  http_status integer,
  response_bytes bigint,
  request_count integer,
  redirect_count integer,
  UNIQUE(task_id, attempt_no)
);
CREATE INDEX scrape_attempts_task_idx ON scrape_attempts(task_id, started_at DESC);

CREATE TABLE classification_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES url_tasks(id) ON DELETE CASCADE,
  attempt_no integer NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  outcome text,
  error text,
  provider text,
  model text,
  UNIQUE(task_id, attempt_no)
);
CREATE INDEX classification_attempts_task_idx ON classification_attempts(task_id, started_at DESC);

CREATE TABLE company_results (
  task_id uuid PRIMARY KEY REFERENCES url_tasks(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  row_data jsonb NOT NULL,
  score integer NOT NULL,
  company_name text NOT NULL,
  status text NOT NULL,
  hidden boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX company_results_job_score_idx ON company_results(job_id, score DESC, company_name ASC, task_id ASC) WHERE hidden=false;
CREATE INDEX company_results_job_created_idx ON company_results(job_id, created_at DESC, task_id DESC);

CREATE TABLE extracted_evidence (
  task_id uuid PRIMARY KEY REFERENCES url_tasks(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  evidence jsonb NOT NULL,
  content_fingerprint text NOT NULL,
  extracted_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE task_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES url_tasks(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('scrape','classify')),
  delivery_key text NOT NULL UNIQUE,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','dispatching','dispatched')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claim_until timestamptz,
  dispatched_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_outbox_claim_idx ON task_outbox(next_attempt_at, id) WHERE state IN ('pending','dispatching');

CREATE TABLE provider_usage (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id uuid REFERENCES url_tasks(id) ON DELETE SET NULL,
  provider text NOT NULL,
  model text NOT NULL,
  input_tokens integer,
  output_tokens integer,
  token_source text NOT NULL DEFAULT 'unknown' CHECK (token_source IN ('actual','estimated','unknown')),
  latency_ms integer,
  outcome text NOT NULL,
  attempt_index integer NOT NULL DEFAULT 1,
  failure_reason text,
  estimated_cost_usd numeric(12,6),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX provider_usage_created_idx ON provider_usage(provider, created_at DESC);

CREATE TABLE provider_budget_windows (
  provider text NOT NULL,
  window_start timestamptz NOT NULL,
  requests_used integer NOT NULL DEFAULT 0,
  tokens_reserved integer NOT NULL DEFAULT 0,
  PRIMARY KEY(provider, window_start)
);

CREATE TABLE provider_cooldowns (
  provider text PRIMARY KEY,
  cooldown_until timestamptz NOT NULL,
  reason text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE classification_cache (
  cache_key text PRIMARY KEY,
  owner_id text NOT NULL,
  normalized_url text NOT NULL,
  content_fingerprint text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  prompt_version text NOT NULL,
  schema_version text NOT NULL,
  row_data jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX classification_cache_expiry_idx ON classification_cache(expires_at);

CREATE TABLE export_partitions (
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  destination_hash text NOT NULL,
  partition_no integer NOT NULL CHECK (partition_no >= 0),
  row_count integer NOT NULL CHECK (row_count >= 0),
  completed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(job_id,destination_hash,partition_no)
);
