import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { transaction } from "./db";
import { getDeduplicationKey, normalizeUrl, safeHostname, type ScreeningSource } from "../src/lib/url-utils";
import { isBlockedHostname } from "../src/lib/url-safety";
import type { AnalyzedRow, CrawlDepth, LLMConfig, LLMProvider, ScrapeResult } from "../src/lib/types";
import type { AppConfig } from "./config";
import { geminiJobScope } from "./gemini-pause";
import { encryptLlmConfig } from "./credentials";
import type { ScrapeTelemetry } from "../src/lib/scrape-telemetry";
import { countPerformance } from "./performance";

export type WorkKind = "scrape" | "classify";
export class DomainPaceError extends Error {}
export class InputError extends Error {}
export interface TaskRecord {
  id: string;
  job_id: string;
  input_url: string;
  normalized_url: string;
  state: string;
  scraped: ScrapeResult | null;
  scrape_attempts_count: number;
  classification_attempts_count: number;
  scrape_retry_base: number;
  classification_retry_base: number;
  depth: CrawlDepth;
  provider: LLMProvider;
  owner_id: string;
  llm_config_encrypted: string | null;
  lease_token: string;
}

function acceptUrl(raw: string): string | null {
  const url = normalizeUrl(raw);
  if (!url) return null;
  const parsed = new URL(url);
  if (isBlockedHostname(parsed.hostname)) return null;
  if (parsed.username || parsed.password || parsed.port) return null;
  return url;
}

export async function createJob(db: Pool, cfg: AppConfig, ownerId: string, input: { name: string; urls: string[]; sources?: ScreeningSource[]; depth: CrawlDepth; provider: LLMProvider; llmConfig?: Partial<LLMConfig> }) {
  if (!Array.isArray(input.urls) || input.urls.length < 1 || input.urls.length > cfg.maxJobUrls) throw new InputError(`Submit 1–${cfg.maxJobUrls} URLs`);
  const unique = new Map<string, string>();
  let invalid = 0;
  for (const raw of input.urls) {
    const url = acceptUrl(raw);
    if (!url) { invalid++; continue; }
    unique.set(getDeduplicationKey(url), unique.get(getDeduplicationKey(url)) || url);
  }
  if (invalid) throw new InputError(`${invalid} invalid or unsafe URL(s)`);
  if (!unique.size) throw new InputError("No valid URLs");
  if ((input.sources?.length || 0) > cfg.maxJobUrls * 3) throw new InputError("Too many source records");
  const sourcesByKey = new Map<string, ScreeningSource[]>();
  for (const source of input.sources || []) {
    const url = acceptUrl(source.url);
    const key = url && getDeduplicationKey(url);
    if (!key || !unique.has(key)) throw new InputError("Source row references an unsubmitted website");
    const sources = sourcesByKey.get(key) || [];
    sources.push({ ...source, url: unique.get(key)! });
    sourcesByKey.set(key, sources);
  }
  const encryptedConfig = encryptLlmConfig(input.llmConfig || {});
  const created = await transaction(db, async (client) => {
    const job = await client.query<{ id: string }>(
      "INSERT INTO jobs(owner_id,name,depth,provider,llm_config_encrypted,total_urls,duplicates_removed,has_source_rows,gemini_scope) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id",
      [ownerId, input.name.trim().slice(0, 120) || "Screening job", input.depth, input.provider, encryptedConfig, unique.size, input.urls.length - unique.size, sourcesByKey.size > 0, geminiJobScope(input.provider, encryptedConfig)]
    );
    const jobId = job.rows[0].id;
    await client.query(
      `INSERT INTO owner_submission_usage(owner_id,usage_day,submitted_urls)
       VALUES($1,(now() AT TIME ZONE 'UTC')::date,$2)
       ON CONFLICT(owner_id,usage_day) DO UPDATE
       SET submitted_urls=owner_submission_usage.submitted_urls+excluded.submitted_urls`,
      [ownerId, unique.size]
    );
    // Bounded batches avoid one network round-trip per URL and oversized SQL statements.
    const entries = [...unique.entries()];
    for (let offset = 0; offset < entries.length; offset += 250) {
      const chunk = entries.slice(offset, offset + 250);
      const params: unknown[] = [];
      const tuples = chunk.map(([key, url], i) => {
        const base = i * 7;
        params.push(jobId, url, url, key, new URL(url).hostname, "pending", JSON.stringify(sourcesByKey.get(key) || []));
        return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7}::jsonb)`;
      });
      const inserted = await client.query<{ id: string; dedupe_key: string }>(
        `INSERT INTO url_tasks(job_id,input_url,normalized_url,dedupe_key,domain,state,source_rows) VALUES ${tuples.join(",")} RETURNING id,dedupe_key`, params
      );
      const outParams: unknown[] = [];
      const outTuples = inserted.rows.map((row, i) => {
        outParams.push(row.id, `scrape:${row.id}:1`);
        return `($${i * 2 + 1},'scrape',$${i * 2 + 2})`;
      });
      if (outTuples.length) await client.query(`INSERT INTO task_outbox(task_id,kind,delivery_key) VALUES ${outTuples.join(",")}`, outParams);
    }
    return { id: jobId, totalUrls: unique.size, duplicatesRemoved: input.urls.length - unique.size };
  });
  return created;
}

const businessDecisionSql = `CASE
  WHEN r.status<>'done' THEN NULL
  WHEN r.row_data ? 'classification' THEN r.row_data->'classification'->>'acceptedDecision'
  WHEN coalesce(r.row_data->>'siteState','')<>'ok' THEN NULL
  WHEN r.row_data->>'type'='Not checked' THEN 'INSUFFICIENT_EVIDENCE'
  WHEN r.score>=70 THEN 'CONFIRMED_ORGANISER'
  WHEN r.score>=50 THEN 'NEEDS_REVIEW'
  ELSE 'NOT_ORGANISER' END`;
const hasBusinessScoreSql = `((${businessDecisionSql}) IN ('CONFIRMED_ORGANISER','NEEDS_REVIEW','NOT_ORGANISER')
  AND (NOT (r.row_data ? 'classification') OR jsonb_typeof(r.row_data->'classification'->'acceptedScore')='number'))`;
const confirmedSql = `(${businessDecisionSql})='CONFIRMED_ORGANISER'`;
const reviewSql = `(${businessDecisionSql})='NEEDS_REVIEW'`;
const negativeSql = `(${businessDecisionSql})='NOT_ORGANISER'`;
const insufficientSql = `(${businessDecisionSql})='INSUFFICIENT_EVIDENCE'`;

export async function listJobs(db: Pool, ownerId: string, limit = 500) {
  const res = await db.query(
    `SELECT j.id,j.name,j.depth,j.provider,j.status,j.total_urls AS "totalUrls",j.duplicates_removed AS "duplicatesRemoved",j.created_at AS "createdAt",j.updated_at AS "updatedAt",
      t.processed_count AS "processedCount",t.failed_count AS "failedCount",
      m.result_count AS "resultCount",m.organizer_count AS "organizerCount",m.hybrid_count AS "hybridCount",
      m.agency_count AS "agencyCount",m.low_score_count AS "lowScoreCount",m.insufficient_count AS "insufficientCount",m.mismatch_count AS "mismatchCount",
      m.retryable_count AS "retryableCount",m.failed_result_count AS "failedResultCount",m.upcoming_events_count AS "upcomingEventsCount"
     FROM jobs j
     LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE state IN ('completed','failed_terminal','cancelled'))::int AS processed_count,
       count(*) FILTER (WHERE state='failed_terminal')::int AS failed_count FROM url_tasks WHERE job_id=j.id) t ON true
     LEFT JOIN LATERAL (SELECT count(*)::int AS result_count,
       count(*) FILTER (WHERE ${confirmedSql})::int AS organizer_count,
       count(*) FILTER (WHERE ${reviewSql})::int AS hybrid_count,
       count(*) FILTER (WHERE ${negativeSql} AND r.score>=20)::int AS agency_count,
       count(*) FILTER (WHERE ${negativeSql} AND r.score<20)::int AS low_score_count,
       count(*) FILTER (WHERE ${insufficientSql})::int AS insufficient_count,
       count(*) FILTER (WHERE row_data->>'emailDomainMismatch'='true')::int AS mismatch_count,
       count(*) FILTER (WHERE status IN ('error','blocked') OR status<>'done' AND row_data->>'siteState' IN ('timeout','server_error'))::int AS retryable_count,
       count(*) FILTER (WHERE status IN ('error','blocked','dead'))::int AS failed_result_count,
       coalesce(sum(CASE WHEN jsonb_typeof(row_data->'upcomingEvents')='array' THEN jsonb_array_length(row_data->'upcomingEvents') ELSE 0 END),0)::int AS upcoming_events_count
       FROM company_results r WHERE r.job_id=j.id AND NOT r.hidden) m ON true
     WHERE j.owner_id=$1 AND j.archived_at IS NULL ORDER BY j.created_at DESC LIMIT $2`, [ownerId, limit]
  );
  return res.rows;
}

export async function ownerSubmissionUsage(db: Pool, ownerId: string) {
  const result = await db.query<{ daily: number; monthly: number }>(
    `SELECT coalesce(sum(submitted_urls) FILTER (WHERE usage_day=(now() AT TIME ZONE 'UTC')::date),0)::int AS daily,
      coalesce(sum(submitted_urls) FILTER (WHERE usage_day>=date_trunc('month',now() AT TIME ZONE 'UTC')::date),0)::int AS monthly
     FROM owner_submission_usage WHERE owner_id=$1`, [ownerId]
  );
  return { daily: result.rows[0].daily, monthly: result.rows[0].monthly };
}

export async function jobStatus(db: Pool, ownerId: string, jobId: string) {
  const res = await db.query(
    `SELECT j.id,j.name,j.depth,j.provider,j.status,j.total_urls AS "totalUrls",j.duplicates_removed AS "duplicatesRemoved",j.created_at AS "createdAt",j.updated_at AS "updatedAt",
      count(t.id) FILTER (WHERE t.state IN ('completed','failed_terminal','cancelled'))::int AS "processedCount",
      count(t.id) FILTER (WHERE t.state = 'completed')::int AS "completedCount",
      count(t.id) FILTER (WHERE t.state = 'failed_terminal')::int AS "failedCount",
      j.has_source_rows AS "hasSourceRows",
      count(t.id) FILTER (WHERE t.state = 'retry_wait' AND t.last_error LIKE '%Gemini HTTP 429%')::int AS "providerRateLimitedCount",
      count(t.id) FILTER (WHERE t.last_error LIKE '%check API key%' OR t.last_error LIKE '%invalid API key%' OR t.last_error LIKE '%configured model unavailable%')::int AS "providerConfigurationErrors",
      count(t.id) FILTER (WHERE t.state = 'retry_wait')::int AS "retryCount",
      count(t.id) FILTER (WHERE t.state = 'processing' AND t.scraped IS NULL)::int AS "scrapingCount",
      count(t.id) FILTER (WHERE t.state = 'processing' AND t.scraped IS NOT NULL)::int AS "classifyingCount",
      count(t.id) FILTER (WHERE t.state IN ('classification_pending','queued','retry_wait') AND t.scraped IS NOT NULL
        AND (j.provider NOT IN ('gemini','auto') OR t.scraped->>'geminiRequired'='true' OR t.scraped->>'siteState'='ok' AND NOT (t.scraped ? 'geminiRequired'))
        AND coalesce(t.last_error,'') NOT LIKE 'gemini:%')::int AS "awaitingClassificationCount",
      count(t.id) FILTER (WHERE t.state='retry_wait' AND t.scraped IS NOT NULL AND t.last_error LIKE 'gemini:%')::int AS "providerPausedCount",
      count(t.id) FILTER (WHERE t.state NOT IN ('completed','cancelled','failed_terminal') AND (t.scraped->>'siteState'='ok' OR t.scraped->>'geminiRequired'='true'))::int + coalesce((m.screening_metrics->>'successful')::int,0) AS "successfullyScrapedCount",
      count(t.id) FILTER (WHERE t.state IN ('pending','queued','processing','scraped','classification_pending'))::int AS "activeCount",
      (SELECT jsonb_build_object('category',g.category,'retryAt',g.retry_at,'probe',coalesce(g.probe_until>now(),false))
        FROM gemini_provider_state g WHERE g.scope=j.gemini_scope) AS "geminiPause",
      m.screening_metrics AS "screeningMetrics",m.classification_summary AS "classificationSummary",
      m.result_count AS "resultCount",m.organizer_count AS "organizerCount",m.hybrid_count AS "hybridCount",
      m.agency_count AS "agencyCount",m.low_score_count AS "lowScoreCount",m.insufficient_count AS "insufficientCount",m.mismatch_count AS "mismatchCount",m.retryable_count AS "retryableCount",
      m.failed_result_count AS "failedResultCount",m.upcoming_events_count AS "upcomingEventsCount"
     FROM jobs j LEFT JOIN url_tasks t ON t.job_id=j.id
     LEFT JOIN LATERAL (SELECT count(*)::int AS result_count,
       jsonb_build_object(
         'fresh',count(*) FILTER (WHERE screening_origin='fresh' AND r.status='done' AND (r.row_data->>'siteState'='ok' OR r.row_data->'classification'->>'source'='gemini')),
         'cached',count(*) FILTER (WHERE screening_origin='cache'),
         'successful',count(*) FILTER (WHERE r.status='done' AND (r.row_data->>'siteState'='ok' OR r.row_data->'classification'->>'source'='gemini')),
         'blocked',count(*) FILTER (WHERE status='blocked'),
         'heuristic',count(*) FILTER (WHERE status='done' AND row_data->>'siteState'='ok' AND row_data->>'providerUsed'='heuristic'),
         'ai',count(*) FILTER (WHERE r.status='done' AND r.row_data->>'providerUsed' ~ '^(gemini|groq|nvidia|openrouter)' AND coalesce(r.row_data->'classification'->>'validation','verified')='verified'),
         'unavailable',count(*) FILTER (WHERE status='dead'),
         'technical',count(*) FILTER (WHERE status='error'),
         'recent',count(*) FILTER (WHERE screening_origin='fresh' AND status='done' AND row_data->>'siteState'='ok' AND screened_at>=now()-interval '5 minutes')
       ) AS screening_metrics,
       jsonb_build_object(
         'scoreBands',jsonb_build_array(
           count(*) FILTER (WHERE ${hasBusinessScoreSql} AND r.score>=80),
           count(*) FILTER (WHERE ${hasBusinessScoreSql} AND r.score>=70 AND r.score<80),
           count(*) FILTER (WHERE ${hasBusinessScoreSql} AND r.score>=50 AND r.score<70),
           count(*) FILTER (WHERE ${hasBusinessScoreSql} AND r.score>=20 AND r.score<50),
           count(*) FILTER (WHERE ${hasBusinessScoreSql} AND r.score<20)),
         'gemini',count(*) FILTER (WHERE r.status='done' AND r.row_data->>'providerUsed' LIKE 'gemini (%'
           AND coalesce(r.row_data->'classification'->>'validation','verified')='verified'),
         'confirmed',count(*) FILTER (WHERE ${confirmedSql}),
         'review',count(*) FILTER (WHERE ${reviewSql}),
         'negative',count(*) FILTER (WHERE ${negativeSql}),
         'insufficient',count(*) FILTER (WHERE ${insufficientSql} AND r.status='done'),
         'blocked',count(*) FILTER (WHERE r.status='blocked'),
         'unavailable',count(*) FILTER (WHERE r.status='dead'),
         'technical',count(*) FILTER (WHERE r.status='error')
       ) AS classification_summary,
       count(*) FILTER (WHERE ${confirmedSql})::int AS organizer_count,
       count(*) FILTER (WHERE ${reviewSql})::int AS hybrid_count,
       count(*) FILTER (WHERE ${negativeSql} AND r.score>=20)::int AS agency_count,
       count(*) FILTER (WHERE ${negativeSql} AND r.score<20)::int AS low_score_count,
       count(*) FILTER (WHERE ${insufficientSql})::int AS insufficient_count,
       count(*) FILTER (WHERE row_data->>'emailDomainMismatch'='true')::int AS mismatch_count,
       count(*) FILTER (WHERE status IN ('error','blocked') OR row_data->>'siteState' IN ('timeout','server_error'))::int AS retryable_count,
       count(*) FILTER (WHERE status IN ('error','blocked','dead'))::int AS failed_result_count,
       coalesce(sum(CASE WHEN jsonb_typeof(row_data->'upcomingEvents')='array' THEN jsonb_array_length(row_data->'upcomingEvents') ELSE 0 END),0)::int AS upcoming_events_count
       FROM company_results r WHERE r.job_id=j.id AND NOT r.hidden) m ON true
     WHERE j.id=$1 AND j.owner_id=$2 GROUP BY j.id,m.screening_metrics,m.classification_summary,m.result_count,m.organizer_count,m.hybrid_count,m.agency_count,m.low_score_count,m.insufficient_count,m.mismatch_count,m.retryable_count,m.failed_result_count,m.upcoming_events_count`, [jobId, ownerId]
  );
  return res.rows[0] || null;
}

export async function resultPage(db: Pool, ownerId: string, jobId: string, cursor?: { score: number; name: string; id: string }, limit = 100, options: { search?: string; tier?: string; freshness?: string; contact?: string } = {}) {
  const owner = await db.query("SELECT 1 FROM jobs WHERE id=$1 AND owner_id=$2", [jobId, ownerId]);
  if (!owner.rowCount) return null;
  const params: unknown[] = [jobId, ownerId];
  let where = "r.job_id=$1 AND j.owner_id=$2 AND r.hidden=false";
  const search = options.search?.trim().slice(0, 100);
  if (search) {
    params.push(`%${search.replace(/[\\%_]/g, "\\$&")}%`);
    where += ` AND (r.row_data->>'website' ILIKE $${params.length} ESCAPE '\\' OR r.row_data->>'companyOrEventName' ILIKE $${params.length} ESCAPE '\\' OR r.row_data->>'type' ILIKE $${params.length} ESCAPE '\\' OR r.row_data->>'eventType' ILIKE $${params.length} ESCAPE '\\' OR r.row_data->>'organizerName' ILIKE $${params.length} ESCAPE '\\' OR r.row_data->>'city' ILIKE $${params.length} ESCAPE '\\' OR r.row_data->>'country' ILIKE $${params.length} ESCAPE '\\' OR r.row_data->>'notes' ILIKE $${params.length} ESCAPE '\\' OR r.row_data->>'emails' ILIKE $${params.length} ESCAPE '\\')`;
  }
  const tierClause: Record<string, string> = {
    organizers: confirmedSql, hybrid: reviewSql, not_organiser: negativeSql, insufficient: insufficientSql,
    agencies: negativeSql + " AND r.score>=20", dead: negativeSql + " AND r.score<20",
    unavailable: "r.status='dead'",
    mismatch: "r.row_data->>'emailDomainMismatch'='true'",
    blocked: "r.status IN ('error','blocked')",
  };
  if (options.tier && tierClause[options.tier]) where += ` AND (${tierClause[options.tier]})`;
  for (const [field, value] of [["freshness", options.freshness], ["contactCompleteness", options.contact]]) {
    if (!value) continue;
    params.push(field, value);
    where += " AND r.row_data->'classification'->>$" + (params.length - 1) + "::text=$" + params.length;
  }
  const total = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM company_results r JOIN jobs j ON j.id=r.job_id WHERE ${where}`, params);
  if (cursor) {
    params.push(cursor.score, cursor.name, cursor.id);
    where += ` AND (-r.score,r.company_name,r.task_id) > (-$${params.length - 2}::integer,$${params.length - 1}::text,$${params.length}::uuid)`;
  }
  params.push(limit + 1);
  const res = await db.query<{ task_id: string; score: number; company_name: string; row_data: AnalyzedRow }>(
    `SELECT r.task_id,r.score,r.company_name,r.row_data FROM company_results r JOIN jobs j ON j.id=r.job_id WHERE ${where} ORDER BY r.score DESC,r.company_name ASC,r.task_id ASC LIMIT $${params.length}`, params
  );
  const hasMore = res.rows.length > limit;
  const rows = res.rows.slice(0, limit);
  const last = rows.at(-1);
  return { results: rows.map(({ row_data: row }) => row.status === "blocked"
    ? { ...row, companyOrEventName: safeHostname(row.website) } : row), totalCount: total.rows[0].count, nextCursor: hasMore && last ? Buffer.from(JSON.stringify({ score: last.score, name: last.company_name, id: last.task_id })).toString("base64url") : null };
}

export async function cancelJob(db: Pool, ownerId: string, jobId: string): Promise<boolean> {
  return transaction(db, async (client) => {
    const res = await client.query("UPDATE jobs SET status='cancelled',cancelled_at=now(),updated_at=now() WHERE id=$1 AND owner_id=$2 RETURNING id", [jobId, ownerId]);
    if (!res.rowCount) return false;
    await client.query("UPDATE url_tasks SET state='cancelled',lease_token=NULL,lease_until=NULL,updated_at=now() WHERE job_id=$1 AND state NOT IN ('completed','failed_terminal','cancelled')", [jobId]);
    return true;
  });
}

export async function deleteJob(db: Pool, ownerId: string, jobId: string): Promise<boolean> {
  return transaction(db, async (client) => {
    const job = await client.query("SELECT id FROM jobs WHERE id=$1 AND owner_id=$2 FOR UPDATE", [jobId, ownerId]);
    if (!job.rowCount) return false;
    const tasks = await client.query<{ domain: string }>("SELECT id,domain FROM url_tasks WHERE job_id=$1 FOR UPDATE", [jobId]);
    await client.query("DELETE FROM provider_usage WHERE task_id IN (SELECT id FROM url_tasks WHERE job_id=$1)", [jobId]);
    await client.query("DELETE FROM jobs WHERE id=$1 AND owner_id=$2", [jobId, ownerId]);
    await client.query("DELETE FROM domain_limits d WHERE d.domain=ANY($1::text[]) AND NOT EXISTS(SELECT 1 FROM url_tasks t WHERE t.domain=d.domain)", [tasks.rows.map((task) => task.domain)]);
    return true;
  });
}

export async function deleteAllJobs(db: Pool, ownerId: string): Promise<number> {
  return transaction(db, async (client) => {
    await client.query("SELECT id FROM jobs WHERE owner_id=$1 FOR UPDATE", [ownerId]);
    const tasks = await client.query<{ domain: string }>("SELECT t.id,t.domain FROM url_tasks t JOIN jobs j ON j.id=t.job_id WHERE j.owner_id=$1 FOR UPDATE OF t", [ownerId]);
    await client.query("DELETE FROM provider_usage WHERE task_id IN (SELECT t.id FROM url_tasks t JOIN jobs j ON j.id=t.job_id WHERE j.owner_id=$1)", [ownerId]);
    const result = await client.query("DELETE FROM jobs WHERE owner_id=$1 RETURNING id", [ownerId]);
    await client.query("DELETE FROM domain_limits d WHERE d.domain=ANY($1::text[]) AND NOT EXISTS(SELECT 1 FROM url_tasks t WHERE t.domain=d.domain)", [tasks.rows.map((task) => task.domain)]);
    return result.rowCount || 0;
  });
}

export async function editResult(db: Pool, ownerId: string, jobId: string, taskId: string, fields: { score?: number; type?: string; organizerName?: string; notes?: string; leadStatus?: string }) {
  return transaction(db, async (client) => {
    const current = await client.query<{ row_data: AnalyzedRow }>(
      `SELECT r.row_data FROM company_results r JOIN jobs j ON j.id=r.job_id
       WHERE r.job_id=$1 AND r.task_id=$2 AND j.owner_id=$3 AND r.hidden=false FOR UPDATE OF r`, [jobId, taskId, ownerId]
    );
    if (!current.rows[0]) return null;
    const original = current.rows[0].row_data;
    const row = original.classification ? { ...original, leadStatus: fields.leadStatus ?? original.leadStatus } : { ...original, ...fields };
    await client.query("UPDATE company_results SET row_data=$3::jsonb,score=$4,updated_at=now() WHERE job_id=$1 AND task_id=$2", [jobId, taskId, JSON.stringify(row), row.score]);
    return row;
  });
}

export async function deleteResults(db: Pool, ownerId: string, jobId: string, taskIds: string[]): Promise<number> {
  if (!taskIds.length) return 0;
  return transaction(db, async (client) => {
    const owned = await client.query<{ id: string; domain: string }>(
      `SELECT t.id,t.domain FROM url_tasks t JOIN jobs j ON j.id=t.job_id JOIN company_results r ON r.task_id=t.id
       WHERE t.job_id=$1 AND t.id=ANY($2::uuid[]) AND j.owner_id=$3 AND r.hidden=false FOR UPDATE OF t`,
      [jobId, taskIds, ownerId]
    );
    if (!owned.rows.length) return 0;
    await client.query("DELETE FROM provider_usage WHERE task_id=ANY($1::uuid[])", [owned.rows.map((row) => row.id)]);
    const result = await client.query(
      `DELETE FROM url_tasks t USING jobs j, company_results r
       WHERE t.job_id=$1 AND t.id=ANY($2::uuid[]) AND j.id=t.job_id AND j.owner_id=$3
         AND r.task_id=t.id AND r.hidden=false RETURNING t.id`, [jobId, owned.rows.map((row) => row.id), ownerId]
    );
    await client.query("DELETE FROM domain_limits d WHERE d.domain=ANY($1::text[]) AND NOT EXISTS(SELECT 1 FROM url_tasks t WHERE t.domain=d.domain)", [owned.rows.map((row) => row.domain)]);
    if (result.rowCount) await client.query(
      `UPDATE jobs SET total_urls=(SELECT count(*) FROM url_tasks WHERE job_id=$1),updated_at=now()
       WHERE id=$1 AND owner_id=$2`, [jobId, ownerId]
    );
    return result.rowCount || 0;
  });
}

export async function retryFailed(db: Pool, ownerId: string, jobId: string): Promise<number | null> {
  return transaction(db, async (client) => {
    const job = await client.query("SELECT id,status FROM jobs WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL FOR UPDATE", [jobId, ownerId]);
    if (!job.rowCount) return null;
    if (job.rows[0].status === "cancelled") throw new InputError("Cancelled jobs cannot be retried");
    const tasks = await client.query<{ id: string; next_kind: WorkKind; next_attempt: number }>(
      `UPDATE url_tasks t SET state=CASE WHEN t.state='failed_terminal' AND t.scraped IS NOT NULL AND (t.scraped->>'siteState'='ok' OR t.scraped->>'geminiRequired'='true') AND e.extracted_at>now()-interval '24 hours' THEN 'classification_pending' ELSE 'pending' END,
       scrape_retry_base=t.scrape_attempts_count,classification_retry_base=t.classification_attempts_count,
       scraped=CASE WHEN t.state='failed_terminal' AND t.scraped->>'siteState'='ok' AND e.extracted_at>now()-interval '24 hours' THEN t.scraped ELSE NULL END,
       last_error=NULL,lease_token=NULL,lease_until=NULL,next_attempt_at=now(),updated_at=now()
       FROM company_results r LEFT JOIN extracted_evidence e ON e.task_id=r.task_id WHERE t.job_id=$1 AND r.task_id=t.id AND r.hidden=false
       AND coalesce(t.last_error,'') !~* '^(gemini:|Gemini (HTTP|batch HTTP|batch: Gemini|request interrupted))'
       AND (t.state='failed_terminal' OR (t.state='completed' AND
         (r.status IN ('error','blocked') OR r.row_data->>'siteState' IN ('timeout','server_error'))))
       RETURNING t.id,CASE WHEN t.scraped IS NULL THEN 'scrape' ELSE 'classify' END AS next_kind,
         CASE WHEN t.scraped IS NULL THEN t.scrape_attempts_count+1 ELSE t.classification_attempts_count+1 END AS next_attempt`, [jobId]
    );
    for (const task of tasks.rows) {
      await client.query("DELETE FROM company_results WHERE task_id=$1", [task.id]);
      await client.query("INSERT INTO task_outbox(task_id,kind,delivery_key) VALUES($1,$2,$3) ON CONFLICT(delivery_key) DO NOTHING", [task.id, task.next_kind, `${task.next_kind}:${task.id}:${task.next_attempt}`]);
    }
    if (tasks.rowCount) await client.query("UPDATE jobs SET status='running',updated_at=now() WHERE id=$1", [jobId]);
    return tasks.rowCount || 0;
  });
}

export async function claimTask(db: Pool, taskId: string, kind: WorkKind, cfg: AppConfig): Promise<TaskRecord | null> {
  return transaction(db, async (client) => {
    const res = await client.query<TaskRecord & { job_status: string; next_attempt_at: Date; lease_until: Date | null }>(
      "SELECT t.id,t.job_id,t.input_url,t.normalized_url,t.state,t.scraped,t.scrape_attempts_count,t.classification_attempts_count,t.scrape_retry_base,t.classification_retry_base,t.lease_until,t.next_attempt_at,j.depth,j.provider,j.owner_id,j.llm_config_encrypted,j.status AS job_status FROM url_tasks t JOIN jobs j ON j.id=t.job_id WHERE t.id=$1 FOR UPDATE OF t", [taskId]
    );
    const task = res.rows[0];
    if (!task || task.job_status !== "running" || ["completed", "failed_terminal", "cancelled"].includes(task.state)) return null;
    if (task.state === "processing" && task.lease_until && task.lease_until.getTime() > Date.now()) return null;
    if (task.next_attempt_at && task.next_attempt_at.getTime() > Date.now()) return null;
    if (kind === "scrape" && task.scraped) return null;
    if (kind === "classify" && !task.scraped) return null;
    if (kind === "scrape") {
      const domain = new URL(task.normalized_url).hostname;
      await client.query("INSERT INTO domain_limits(domain) VALUES($1) ON CONFLICT(domain) DO NOTHING", [domain]);
      const gate = await client.query<{ next_allowed_at: Date }>("SELECT next_allowed_at FROM domain_limits WHERE domain=$1 FOR UPDATE", [domain]);
      const active = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM url_tasks WHERE domain=$1 AND state='processing' AND scraped IS NULL AND lease_until>now()", [domain]);
      if (gate.rows[0].next_allowed_at.getTime() > Date.now() || active.rows[0].count >= cfg.domainConcurrency) {
        throw new DomainPaceError(`Domain pacing active for ${domain}`);
      }
      await client.query("UPDATE domain_limits SET next_allowed_at=now()+($2 || ' milliseconds')::interval WHERE domain=$1", [domain, cfg.domainPaceMs]);
    }
    const countColumn = kind === "scrape" ? "scrape_attempts_count" : "classification_attempts_count";
    const attemptTable = kind === "scrape" ? "scrape_attempts" : "classification_attempts";
    const leaseToken = randomUUID();
    const claimed = await client.query<TaskRecord>(
      `UPDATE url_tasks SET state='processing',lease_token=$2,lease_until=now()+($3 || ' seconds')::interval,${countColumn}=${countColumn}+1,updated_at=now() WHERE id=$1 RETURNING scrape_attempts_count,classification_attempts_count`,
      [taskId, leaseToken, cfg.leaseSeconds]
    );
    const next = claimed.rows[0];
    const attemptNo = kind === "scrape" ? next.scrape_attempts_count : next.classification_attempts_count;
    await client.query(`INSERT INTO ${attemptTable}(task_id,attempt_no) VALUES($1,$2) ON CONFLICT(task_id,attempt_no) DO UPDATE SET started_at=now(),finished_at=NULL,outcome=NULL,error=NULL`, [taskId, attemptNo]);
    return { ...task, ...next, state: "processing", lease_token: leaseToken };
  });
}

export async function finishScrape(db: Pool, task: TaskRecord, scrape: ScrapeResult, telemetry?: ScrapeTelemetry, geminiRequired?: boolean): Promise<boolean> {
  const evidence = JSON.stringify({ ...scrape, geminiRequired });
  const fingerprint = createHash("sha256").update(JSON.stringify({ finalUrl: scrape.finalUrl, title: scrape.title, body: scrape.bodyText, footer: scrape.footerText, emails: scrape.emails, phones: scrape.phones, events: scrape.upcomingEvents })).digest("hex");
  return transaction(db, async (client) => {
    const updated = await client.query(
      `UPDATE url_tasks t SET state='classification_pending',scraped=$3::jsonb,content_fingerprint=$4,lease_token=NULL,lease_until=NULL,updated_at=now()
       FROM jobs j WHERE t.id=$1 AND t.lease_token=$2 AND j.id=t.job_id AND j.status='running' RETURNING t.id`,
      [task.id, task.lease_token, evidence, fingerprint]
    );
    if (!updated.rowCount) return false;
    await client.query("INSERT INTO extracted_evidence(task_id,job_id,evidence,content_fingerprint) VALUES($1,$2,$3::jsonb,$4) ON CONFLICT(task_id) DO UPDATE SET evidence=excluded.evidence,content_fingerprint=excluded.content_fingerprint,extracted_at=now()", [task.id, task.job_id, evidence, fingerprint]);
    await client.query("UPDATE scrape_attempts SET finished_at=now(),outcome='ok',http_status=$3,request_count=$4,response_bytes=$5,redirect_count=$6 WHERE task_id=$1 AND attempt_no=$2", [task.id, task.scrape_attempts_count, scrape.httpStatus, telemetry?.httpRequests || null, telemetry?.responseBytes || null, telemetry?.redirects || null]);
    await client.query("INSERT INTO task_outbox(task_id,kind,delivery_key) VALUES($1,'classify',$2) ON CONFLICT(delivery_key) DO NOTHING", [task.id, `classify:${task.id}:${task.classification_attempts_count + 1}`]);
    return true;
  });
}

async function refreshJobStatus(db: Pool, jobId: string) {
  // Check after the terminal task transaction commits. Concurrent task commits
  // must be visible to the last finisher before it marks the job complete.
  await db.query(
    "UPDATE jobs SET status='completed',updated_at=now() WHERE id=$1 AND status='running' AND NOT EXISTS(SELECT 1 FROM url_tasks WHERE job_id=$1 AND state NOT IN ('completed','failed_terminal','cancelled'))",
    [jobId],
  ).catch(() => {
    console.error("Could not refresh job completion. The next lease sweep will retry.");
  });
}

export async function reconcileCompletedJobs(db: Pool) {
  await transaction(db, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `SELECT j.id FROM jobs j WHERE j.status='running'
       AND NOT EXISTS(SELECT 1 FROM url_tasks t WHERE t.job_id=j.id AND t.state NOT IN ('completed','failed_terminal','cancelled'))
       ORDER BY j.id LIMIT 100 FOR UPDATE OF j SKIP LOCKED`,
    );
    if (rows.length) await client.query(
      `UPDATE jobs j SET status='completed',updated_at=now() WHERE j.id=ANY($1::uuid[]) AND j.status='running'
       AND NOT EXISTS(SELECT 1 FROM url_tasks t WHERE t.job_id=j.id AND t.state NOT IN ('completed','failed_terminal','cancelled'))`,
      [rows.map((row) => row.id)],
    );
  });
}

export async function finishClassification(db: Pool, task: TaskRecord, row: AnalyzedRow, cached = false): Promise<boolean> {
  const saved = await transaction(db, async (client) => {
    const updated = await client.query("UPDATE url_tasks t SET state='completed',scraped=NULL,last_error=NULL,lease_token=NULL,lease_until=NULL,updated_at=now() FROM jobs j WHERE t.id=$1 AND t.lease_token=$2 AND j.id=t.job_id AND j.status='running' RETURNING t.id", [task.id, task.lease_token]);
    if (!updated.rowCount) return false;
    const stableRow = { ...row, id: task.id };
    await client.query(
      `INSERT INTO company_results(task_id,job_id,row_data,score,company_name,status,screening_origin,screened_at) VALUES($1,$2,$3::jsonb,$4,$5,$6,$7,CASE WHEN $7='fresh' THEN now() ELSE NULL END)
       ON CONFLICT(task_id) DO UPDATE SET row_data=excluded.row_data,score=excluded.score,company_name=excluded.company_name,status=excluded.status,screening_origin=excluded.screening_origin,screened_at=excluded.screened_at,updated_at=now()`,
      [task.id, task.job_id, JSON.stringify(stableRow), row.score, row.companyOrEventName, row.status, cached ? "cache" : "fresh"]
    );
    await client.query("UPDATE classification_attempts SET finished_at=now(),outcome='ok',provider=$3 WHERE task_id=$1 AND attempt_no=$2", [task.id, task.classification_attempts_count, row.providerUsed]);
    await client.query("DELETE FROM extracted_evidence WHERE task_id=$1", [task.id]);
    return true;
  });
  if (saved) await refreshJobStatus(db, task.job_id);
  return saved;
}

/** Commit validated AI results together while checking each worker lease. */
export async function finishClassificationBatch(db: Pool, entries: Array<{ task: TaskRecord; row: AnalyzedRow }>): Promise<Set<string>> {
  if (!entries.length) return new Set();
  const saved = await transaction(db, async (client) => {
    const data = entries.map(({ task, row }) => ({
      id: task.id, lease_token: task.lease_token, job_id: task.job_id,
      row_data: { ...row, id: task.id }, score: row.score,
      company_name: row.companyOrEventName, status: row.status, attempt_no: task.classification_attempts_count,
      provider: row.providerUsed,
    }));
    const result = await client.query<{ task_id: string }>(
      `WITH data AS (
         SELECT * FROM jsonb_to_recordset($1::jsonb) AS d(id uuid,lease_token uuid,job_id uuid,row_data jsonb,score integer,company_name text,status text,attempt_no integer,provider text)
       ), updated AS (
         UPDATE url_tasks t SET state='completed',scraped=NULL,last_error=NULL,lease_token=NULL,lease_until=NULL,updated_at=now()
         FROM data d,jobs j WHERE t.id=d.id AND t.lease_token=d.lease_token AND t.job_id=j.id AND j.status='running'
         RETURNING t.id
       ), results AS (
         INSERT INTO company_results(task_id,job_id,row_data,score,company_name,status,screening_origin,screened_at)
         SELECT d.id,d.job_id,d.row_data,d.score,d.company_name,d.status,'fresh',now() FROM data d JOIN updated u ON u.id=d.id
         ON CONFLICT(task_id) DO UPDATE SET row_data=excluded.row_data,score=excluded.score,company_name=excluded.company_name,status=excluded.status,screening_origin=excluded.screening_origin,screened_at=excluded.screened_at,updated_at=now()
         RETURNING task_id
       ) SELECT task_id FROM results`, [JSON.stringify(data)]
    );
    const saved = new Set(result.rows.map((row) => row.task_id));
    if (saved.size) {
      await client.query("DELETE FROM extracted_evidence WHERE task_id=ANY($1::uuid[])", [[...saved]]);
      await client.query(
        `UPDATE classification_attempts a SET finished_at=now(),outcome='ok',provider=d.provider
         FROM jsonb_to_recordset($1::jsonb) AS d(id uuid,attempt_no integer,provider text)
         WHERE a.task_id=d.id AND a.attempt_no=d.attempt_no AND a.task_id=ANY($2::uuid[])`,
        [JSON.stringify(data), [...saved]]
      );
    }
    return saved;
  });
  for (const jobId of new Set(entries.filter(({ task }) => saved.has(task.id)).map(({ task }) => task.job_id))) {
    await refreshJobStatus(db, jobId);
  }
  return saved;
}

function failureRow(task: TaskRecord, message: string): AnalyzedRow {
  return {
    id: task.id, website: task.normalized_url, companyOrEventName: task.normalized_url, type: "Not checked", eventType: "", score: 0,
    organizerName: "", emails: [], phones: [], address: "", city: "", state: "", country: "", notes: `Processing error: ${message.slice(0, 120)}`,
    status: "error", siteState: task.scraped?.siteState || "dead", httpStatus: task.scraped?.httpStatus || null,
    emailDomainMismatch: false, mismatchedEmailDomains: [], positiveSignals: [], negativeSignals: [], pagesCrawled: task.scraped?.pagesCrawled || [],
    providerUsed: "heuristic", processedAt: new Date().toISOString(), error: message.slice(0, 500),
  };
}

export async function deferProviderClassification(db: Pool, tasks: TaskRecord[], category: string, retryAfterMs = 2000) {
  const retrySeconds = Math.max(0.1, retryAfterMs / 1000);
  await transaction(db, async (client) => {
    for (const task of tasks) {
      const updated = await client.query(
        `UPDATE url_tasks t SET state='retry_wait',classification_retry_base=classification_retry_base+1,
           last_error=$3,lease_token=NULL,lease_until=NULL,next_attempt_at=now()+($4::double precision * interval '1 second'),updated_at=now()
         FROM jobs j WHERE t.id=$1 AND t.lease_token=$2 AND j.id=t.job_id AND j.status='running'`,
        [task.id, task.lease_token, category, retrySeconds]);
      if (!updated.rowCount) continue;
      await client.query(
        "UPDATE classification_attempts SET finished_at=now(),outcome='deferred',error=$3 WHERE task_id=$1 AND attempt_no=$2",
        [task.id, task.classification_attempts_count, category]);
      await client.query(
        `INSERT INTO task_outbox(task_id,kind,delivery_key,next_attempt_at) VALUES($1,'classify',$2,now()+($3::double precision * interval '1 second'))
         ON CONFLICT(delivery_key) DO NOTHING`,
        [task.id, `classify:${task.id}:${task.classification_attempts_count + 1}`, retrySeconds]);
    }
  });
}

export async function failTask(db: Pool, cfg: AppConfig, task: TaskRecord, kind: WorkKind, message: string, capacityWait = false, retryAfterMs = 0, permanent = false) {
  const failed = await transaction(db, async (client) => {
    const res = await client.query<{ state: string }>("SELECT state FROM url_tasks WHERE id=$1 AND lease_token=$2 FOR UPDATE", [task.id, task.lease_token]);
    if (!res.rowCount) return false;
    const count = kind === "scrape" ? task.scrape_attempts_count : task.classification_attempts_count;
    const base = kind === "scrape" ? task.scrape_retry_base : task.classification_retry_base;
    const terminal = permanent || (!capacityWait && count - base >= cfg.maxRetries);
    const retryDelay = capacityWait ? (retryAfterMs > 0 ? 1 : 65) : Math.min(600, 10 * 2 ** (count - base));
    const delay = Math.max(Math.min(86400, Math.ceil(retryAfterMs / 1000)), retryDelay) + Math.floor(Math.random() * 5);
    await client.query(
      `UPDATE url_tasks SET state=$3,lease_token=NULL,lease_until=NULL,last_error=$4,next_attempt_at=now()+($5 || ' seconds')::interval,updated_at=now() WHERE id=$1 AND lease_token=$2`,
      [task.id, task.lease_token, terminal ? "failed_terminal" : "retry_wait", message.slice(0, 500), delay]
    );
    if (capacityWait) await client.query(`UPDATE url_tasks SET ${kind === "scrape" ? "scrape_retry_base" : "classification_retry_base"}=${kind === "scrape" ? "scrape_retry_base" : "classification_retry_base"}+1 WHERE id=$1`, [task.id]);
    const table = kind === "scrape" ? "scrape_attempts" : "classification_attempts";
    await client.query(`UPDATE ${table} SET finished_at=now(),outcome='error',error=$3 WHERE task_id=$1 AND attempt_no=$2`, [task.id, count, message.slice(0, 500)]);
    if (terminal) {
      const row = failureRow(task, message);
      await client.query("INSERT INTO company_results(task_id,job_id,row_data,score,company_name,status) VALUES($1,$2,$3::jsonb,0,$4,'error') ON CONFLICT(task_id) DO UPDATE SET row_data=excluded.row_data,status='error',updated_at=now()", [task.id, task.job_id, JSON.stringify(row), row.companyOrEventName]);
    } else {
      await client.query("INSERT INTO task_outbox(task_id,kind,delivery_key,next_attempt_at) VALUES($1,$2,$3,now()+($4 || ' seconds')::interval) ON CONFLICT(delivery_key) DO NOTHING", [task.id, kind, `${kind}:${task.id}:${count + 1}`, delay]);
    }
    return terminal ? "terminal" : "retry";
  });
  if (failed === "terminal") {
    countPerformance("technicalFailures");
    await refreshJobStatus(db, task.job_id);
  }
  if (failed === "retry") countPerformance(kind === "scrape" ? "scrapeRetries" : "classificationRetries");
  return Boolean(failed);
}

export async function recoverExpired(db: Pool, cfg: AppConfig) {
  const recovered = await transaction(db, async (client) => {
    const stale = await client.query<{ id: string; scraped: ScrapeResult | null; scrape_attempts_count: number; classification_attempts_count: number; scrape_retry_base: number; classification_retry_base: number }>(
      `SELECT id,scraped,scrape_attempts_count,classification_attempts_count,scrape_retry_base,classification_retry_base FROM url_tasks
       WHERE state='processing' AND lease_until<now() ORDER BY lease_until LIMIT 100 FOR UPDATE SKIP LOCKED`
    );
    for (const task of stale.rows) {
      const kind = task.scraped ? "classify" : "scrape";
      const count = task.scraped ? task.classification_attempts_count : task.scrape_attempts_count;
      const base = task.scraped ? task.classification_retry_base : task.scrape_retry_base;
      const terminal = count - base >= cfg.maxRetries;
      await client.query("UPDATE url_tasks SET state=$2,lease_token=NULL,lease_until=NULL,last_error='Worker lease expired',updated_at=now() WHERE id=$1", [task.id, terminal ? "failed_terminal" : "retry_wait"]);
      const attemptTable = kind === "scrape" ? "scrape_attempts" : "classification_attempts";
      await client.query(`UPDATE ${attemptTable} SET finished_at=now(),outcome='error',error='Worker lease expired' WHERE task_id=$1 AND attempt_no=$2 AND finished_at IS NULL`, [task.id, count]);
      if (!terminal) await client.query("INSERT INTO task_outbox(task_id,kind,delivery_key) VALUES($1,$2,$3) ON CONFLICT(delivery_key) DO NOTHING", [task.id, kind, `${kind}:${task.id}:${count + 1}`]);
      else {
        const full = await client.query<TaskRecord>("SELECT * FROM url_tasks WHERE id=$1", [task.id]);
        const row = failureRow(full.rows[0], "Worker lease expired after retry limit");
        await client.query("INSERT INTO company_results(task_id,job_id,row_data,score,company_name,status) VALUES($1,$2,$3::jsonb,0,$4,'error') ON CONFLICT(task_id) DO NOTHING", [task.id, full.rows[0].job_id, JSON.stringify(row), row.companyOrEventName]);
      }
    }
    return stale.rowCount || 0;
  });
  if (recovered) await reconcileCompletedJobs(db);
  return recovered;
}
