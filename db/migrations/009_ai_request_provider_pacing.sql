CREATE INDEX IF NOT EXISTS ai_request_reservations_provider_time_idx
  ON ai_request_reservations(provider, requested_at DESC);
