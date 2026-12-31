ALTER TABLE jobs ADD COLUMN has_source_rows boolean NOT NULL DEFAULT false;
ALTER TABLE url_tasks ADD COLUMN source_rows jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE company_results ADD COLUMN screening_origin text
  CHECK (screening_origin IN ('fresh', 'cache'));
ALTER TABLE company_results ADD COLUMN screened_at timestamptz;
