-- A cached result is company content and must follow its source task on deletion.
ALTER TABLE classification_cache
  ADD COLUMN task_id uuid REFERENCES url_tasks(id) ON DELETE CASCADE;

UPDATE classification_cache c SET task_id = source.id
FROM (
  SELECT DISTINCT ON (j.owner_id,t.normalized_url)
    j.owner_id,t.normalized_url,t.id
  FROM url_tasks t JOIN jobs j ON j.id=t.job_id
  ORDER BY j.owner_id,t.normalized_url,t.created_at DESC
) source
WHERE c.owner_id=source.owner_id AND c.normalized_url=source.normalized_url;

DELETE FROM classification_cache WHERE task_id IS NULL;
ALTER TABLE classification_cache ALTER COLUMN task_id SET NOT NULL;
CREATE INDEX classification_cache_task_idx ON classification_cache(task_id);
