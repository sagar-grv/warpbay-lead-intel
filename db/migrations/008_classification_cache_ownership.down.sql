DROP INDEX IF EXISTS classification_cache_task_idx;
ALTER TABLE classification_cache DROP COLUMN IF EXISTS task_id;
