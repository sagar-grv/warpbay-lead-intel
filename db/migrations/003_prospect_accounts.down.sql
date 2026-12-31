ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_owner_user_fk;
DROP TABLE IF EXISTS auth_rate_windows, prospect_sessions, prospect_users;
