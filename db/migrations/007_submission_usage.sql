-- Keep only daily submission totals after a user permanently deletes a job.
CREATE TABLE owner_submission_usage (
  owner_id text NOT NULL REFERENCES prospect_users(id) ON DELETE CASCADE,
  usage_day date NOT NULL,
  submitted_urls integer NOT NULL DEFAULT 0 CHECK (submitted_urls >= 0),
  PRIMARY KEY (owner_id, usage_day)
);

INSERT INTO owner_submission_usage(owner_id, usage_day, submitted_urls)
SELECT owner_id, (created_at AT TIME ZONE 'UTC')::date, sum(total_urls)::integer
FROM jobs
WHERE owner_id IN (SELECT id FROM prospect_users)
GROUP BY owner_id, (created_at AT TIME ZONE 'UTC')::date
ON CONFLICT (owner_id, usage_day) DO UPDATE
SET submitted_urls=owner_submission_usage.submitted_urls+excluded.submitted_urls;
