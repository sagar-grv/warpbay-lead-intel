-- Only for an empty development database. Never run against production data.
DROP TABLE IF EXISTS export_partitions, classification_cache, provider_cooldowns, provider_budget_windows, provider_usage,
  task_outbox, extracted_evidence, company_results, classification_attempts,
  scrape_attempts, domain_limits, url_tasks, jobs;
