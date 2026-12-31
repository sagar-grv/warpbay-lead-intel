import type { Pool } from "pg";
import { transaction } from "./db";
import { InputError } from "./store";

// Include the former human-readable Gemini messages as well as typed errors.
// The terminal path also requires a recorded classification attempt.
const providerError = `(t.last_error LIKE 'gemini:%' OR
  t.last_error ~* 'Gemini (HTTP|batch HTTP|request interrupted)|Gemini batch: Gemini (HTTP|request interrupted)')`;
const candidates = `
  SELECT t.id,t.state,t.classification_attempts_count,t.next_attempt_at,
         CASE WHEN (t.scraped->>'siteState'='ok' OR t.scraped->>'geminiRequired'='true') THEN t.scraped
              WHEN (e.evidence->>'siteState'='ok' OR e.evidence->>'geminiRequired'='true') THEN e.evidence END AS checkpoint,
         e.extracted_at, r.status AS result_status, r.row_data->>'siteState' AS result_site_state,
         ${providerError} AS provider_error
  FROM url_tasks t LEFT JOIN extracted_evidence e ON e.task_id=t.id
  LEFT JOIN company_results r ON r.task_id=t.id AND r.hidden=false
  WHERE t.job_id=$1
`;
const terminal = "state='failed_terminal' AND classification_attempts_count>0 AND provider_error AND result_status='error'";
const fresh = "extracted_at>now()-interval '24 hours'";

export async function previewClassificationRecovery(db: Pool, ownerId: string, jobId: string) {
  const { rows: [job] } = await db.query(
    `SELECT j.status,j.total_urls,j.provider,g.category AS provider_pause,g.retry_at
     FROM jobs j LEFT JOIN gemini_provider_state g ON g.scope=j.gemini_scope
     WHERE j.id=$1 AND j.owner_id=$2 AND j.archived_at IS NULL`, [jobId, ownerId]);
  if (!job) return null;
  const { rows: [counts] } = await db.query(`WITH c AS (${candidates}) SELECT
    count(*) FILTER (WHERE ${terminal})::int AS "providerFailures",
    count(*) FILTER (WHERE ${terminal} AND checkpoint IS NOT NULL AND ${fresh})::int AS "freshEvidence",
    count(*) FILTER (WHERE ${terminal} AND checkpoint IS NOT NULL AND (${fresh}) IS NOT TRUE)::int AS "olderEvidence",
    count(*) FILTER (WHERE ${terminal} AND checkpoint IS NULL)::int AS "needsScrape",
    count(*) FILTER (WHERE state='retry_wait' AND provider_error)::int AS "deferred",
    count(*) FILTER (WHERE state='completed' AND result_status='done' AND result_site_state='ok')::int AS "alreadySuccessful",
    count(*) FILTER (WHERE result_site_state IN ('blocked','dead','parked','for_sale','timeout','server_error')
                        AND NOT (${terminal}))::int AS "websiteFailures",
    count(*) FILTER (WHERE state='cancelled')::int AS "cancelled"
    FROM c`, [jobId]);
  return { ...job, ...counts };
}

export async function recoverClassifications(db: Pool, ownerId: string, jobId: string,
  settings: { limit: number; allowOlder?: boolean; probe?: boolean }) {
  if (!Number.isInteger(settings.limit) || settings.limit < 1 || settings.limit > 1000) throw new InputError("Recovery limit must be 1–1000");
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query(
      "SELECT status,gemini_scope FROM jobs WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL FOR UPDATE", [jobId, ownerId]);
    if (!job) return null;
    if (job.status === "cancelled") throw new InputError("Cancelled jobs cannot be recovered");
    const result = await client.query<{ id: string; classification_attempts_count: number }>(
      `WITH c AS (${candidates}), eligible AS (
         SELECT id,checkpoint FROM c WHERE ${terminal} AND checkpoint IS NOT NULL AND ($2 OR ${fresh})
         ORDER BY extracted_at DESC NULLS LAST,id LIMIT $3
       )
       UPDATE url_tasks t SET state='classification_pending',scraped=e.checkpoint,
         classification_retry_base=t.classification_attempts_count,last_error=NULL,next_attempt_at=now(),updated_at=now()
       FROM eligible e WHERE t.id=e.id AND t.state='failed_terminal' AND t.lease_token IS NULL
       RETURNING t.id,t.classification_attempts_count`, [jobId, Boolean(settings.allowOlder), settings.limit]);
    if (result.rows.length) {
      const ids = result.rows.map((row) => row.id);
      const keys = result.rows.map((row) => `classify:${row.id}:${row.classification_attempts_count + 1}`);
      await client.query("DELETE FROM company_results WHERE task_id=ANY($1::uuid[]) AND status='error'", [ids]);
      await client.query(
        `INSERT INTO task_outbox(task_id,kind,delivery_key)
         SELECT u.id,'classify',u.key FROM unnest($1::uuid[],$2::text[]) u(id,key)
         ON CONFLICT(delivery_key) DO NOTHING`, [ids, keys]);
      await client.query("UPDATE jobs SET status='running',updated_at=now() WHERE id=$1", [jobId]);
    }
    const probe = settings.probe && job.gemini_scope ? await client.query(
      `UPDATE gemini_provider_state SET retry_at=now()
       WHERE scope=$1 AND (retry_at IS NULL OR category='DAILY_QUOTA_EXHAUSTED') AND (probe_until IS NULL OR probe_until<now())`, [job.gemini_scope]) : null;
    return { requeued: result.rows.length, probeScheduled: Boolean(probe?.rowCount) };
  });
}
