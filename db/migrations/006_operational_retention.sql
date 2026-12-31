CREATE INDEX provider_budget_windows_retention_idx ON provider_budget_windows(window_start);
CREATE INDEX provider_usage_retention_idx ON provider_usage(created_at,id);
CREATE INDEX scrape_attempts_retention_idx ON scrape_attempts(started_at,id);
CREATE INDEX classification_attempts_retention_idx ON classification_attempts(started_at,id);
CREATE INDEX task_outbox_retention_idx ON task_outbox(dispatched_at,id) WHERE state='dispatched';
CREATE INDEX extracted_evidence_retention_idx ON extracted_evidence(extracted_at,task_id);
