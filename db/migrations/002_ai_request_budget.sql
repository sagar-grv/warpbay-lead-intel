-- One row per actual provider HTTP request. A transaction advisory lock serializes
-- reservations across classifier instances, including fallback and 429 retries.
CREATE TABLE ai_request_reservations (
  id bigserial PRIMARY KEY,
  provider text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ai_request_reservations_requested_idx ON ai_request_reservations(requested_at);
