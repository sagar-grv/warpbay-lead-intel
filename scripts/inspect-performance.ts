import { Pool } from "pg";
import { config } from "../server/config";

const cfg = config();
console.log(JSON.stringify({ scope: "effective settings of this process", revision: process.env.K_REVISION || null,
  frontendBackendUrlConfiguredInThisProcess: Boolean(process.env.API_BASE_URL),
  queueMode: cfg.queueMode, dispatchEnabled: cfg.dispatchEnabled, poolMax: cfg.dbPoolMax,
  localScrapeSlots: cfg.scrapeConcurrency, localClassificationSlots: cfg.aiConcurrency, dispatchBatch: cfg.dispatchBatch,
  siteHardTimeoutMs: cfg.siteHardTimeoutMs, subpageConcurrency: cfg.subpageConcurrency,
  pythonFallbackConcurrency: cfg.pythonFallbackConcurrency, evidenceRanking: cfg.evidenceRanking,
  backlogHigh: cfg.classificationBacklogHigh, geminiRequestConcurrency: cfg.geminiRequestConcurrency,
  geminiBatchSize: cfg.aiBatchSize, geminiBatchWindowMs: cfg.aiBatchWindowMs,
  geminiBatchMaxInputTokens: cfg.aiBatchMaxInputTokens, geminiBatchMaxOutputTokens: cfg.aiBatchMaxOutputTokens,
  nonGeminiGlobalRpm: cfg.aiGlobalRpm, geminiCapacity: "process-local", geminiRpm: cfg.geminiRpm }, null, 2));
if (!process.argv.includes("--database")) process.exit(0);
const db = new Pool({ ...(cfg.databaseUrl ? { connectionString: cfg.databaseUrl } : {
  host: cfg.dbHost, port: cfg.dbPort, database: cfg.dbName, user: cfg.dbUser, password: cfg.dbPassword,
}), max: 1, connectionTimeoutMillis: 5000 });
try {
  const client = await db.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const activity = await client.query(`
      SELECT (SELECT count(*)::int FROM url_tasks t JOIN company_results r ON r.task_id=t.id
               WHERE t.state='completed' AND r.status='done' AND r.row_data->>'siteState'='ok'
                 AND EXISTS (SELECT 1 FROM scrape_attempts a WHERE a.task_id=t.id AND a.outcome='ok')
                 AND t.updated_at>=now()-interval '15 minutes') AS completed_15m,
             (SELECT count(*)::int FROM url_tasks WHERE state='processing') AS processing,
             (SELECT count(*)::int FROM task_outbox WHERE state IN ('pending','dispatching')) AS pending_outbox,
             (SELECT count(*)::int FROM provider_usage WHERE provider='gemini' AND created_at>=now()-interval '15 minutes') AS gemini_usage_rows_15m,
             (SELECT count(*)::int FROM provider_usage WHERE provider='gemini' AND outcome='error' AND created_at>=now()-interval '15 minutes') AS gemini_error_rows_15m`);
    const durations = await client.query(`
      SELECT 'scrape' AS stage,round(avg(extract(epoch FROM (finished_at-started_at))*1000))::int AS avg_ms,
             round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (finished_at-started_at))*1000))::int AS p95_ms
        FROM scrape_attempts WHERE finished_at>=now()-interval '15 minutes'
      UNION ALL
      SELECT 'classification',round(avg(extract(epoch FROM (finished_at-started_at))*1000))::int,
             round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (finished_at-started_at))*1000))::int
        FROM classification_attempts WHERE finished_at>=now()-interval '15 minutes'`);
    const queue = await client.query(`
      SELECT o.kind,t.state,count(*)::int AS pending,
             count(*) FILTER (WHERE o.next_attempt_at<=now() AND (o.claim_until IS NULL OR o.claim_until<now()))::int AS ready,
             round(avg(extract(epoch FROM (now()-o.created_at))))::int AS average_age_seconds
        FROM task_outbox o JOIN url_tasks t ON t.id=o.task_id JOIN jobs j ON j.id=t.job_id
       WHERE o.state IN ('pending','dispatching') AND j.status='running'
         AND t.state NOT IN ('completed','failed_terminal','cancelled') GROUP BY o.kind,t.state`);
    const processing = await client.query(`
      SELECT count(*) FILTER (WHERE scraped IS NULL)::int AS scraping,
             count(*) FILTER (WHERE scraped IS NOT NULL)::int AS classifying
        FROM url_tasks WHERE state='processing'`);
    const scrapeOutcomes = await client.query(`
      SELECT outcome,count(*)::int AS attempts FROM scrape_attempts
       WHERE finished_at>=now()-interval '15 minutes' GROUP BY outcome`);
    const scrapeErrors = await client.query(`
      SELECT CASE WHEN error ILIKE '%website budget exceeded%' THEN 'website_budget'
                  WHEN error ILIKE '%lease expired%' THEN 'lease_expired'
                  WHEN error ILIKE '%TLS%' OR error ILIKE '%certificate%' THEN 'tls'
                  WHEN error ILIKE '%redirect%' THEN 'redirect'
                  WHEN error ILIKE '%timeout%' THEN 'timeout'
                  WHEN error ILIKE '%DNS%' OR error ILIKE '%ENOTFOUND%' THEN 'dns'
                  WHEN error ILIKE '%429%' THEN 'rate_limited'
                  WHEN error ILIKE '%5xx%' OR error ILIKE '%HTTP 5%' THEN 'server_error'
                  ELSE 'other' END AS category,count(*)::int AS attempts
        FROM scrape_attempts WHERE outcome='error' AND finished_at>=now()-interval '15 minutes'
       GROUP BY 1 ORDER BY attempts DESC`);
    const classificationErrors = await client.query(`
      SELECT CASE WHEN error ILIKE '%cooldown%' THEN 'provider_cooldown'
                  WHEN error ILIKE '%budget%' OR error ILIKE '%quota%' THEN 'provider_capacity'
                  WHEN error ILIKE '%429%' THEN 'rate_limited'
                  WHEN error ILIKE '%503%' THEN 'overloaded'
                  WHEN error ILIKE '%missing, invalid, or unsupported evidence%' OR error ILIKE '%schema%' THEN 'invalid_response'
                  WHEN error ILIKE '%lease expired%' THEN 'lease_expired'
                  ELSE 'other' END AS category, count(*)::int AS attempts
        FROM classification_attempts WHERE outcome='error' AND finished_at>=now()-interval '15 minutes' GROUP BY 1`);
    const geminiUsage = await client.query(`
      SELECT count(*)::int AS requests,
             round(avg(input_tokens))::int AS avg_input_tokens,
             round(avg(output_tokens))::int AS avg_output_tokens,
             round(avg(latency_ms))::int AS avg_latency_ms
        FROM provider_usage WHERE provider='gemini' AND created_at>=now()-interval '15 minutes'`);
    const models = await client.query(`
      SELECT model,count(*)::int AS requests FROM provider_usage
       WHERE provider='gemini' AND created_at>=now()-interval '15 minutes'
       GROUP BY model ORDER BY requests DESC LIMIT 5`);
    const aiBudget = await client.query(`
      SELECT provider,requests_used,tokens_reserved FROM provider_budget_windows
       WHERE window_start=date_trunc('minute',now())`);
    const cooldowns = await client.query(`
      SELECT provider,reason,round(extract(epoch FROM (cooldown_until-now())))::int AS seconds_remaining
        FROM provider_cooldowns WHERE cooldown_until>now()`);
    const plan = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT id FROM task_outbox WHERE state IN ('pending','dispatching') AND next_attempt_at<=now()
      ORDER BY next_attempt_at,id LIMIT 10`);
    await client.query("COMMIT");
    console.log(JSON.stringify({ activity: { ...activity.rows[0],
      freshScrapeResultRowsPerMinute15m: Number((Number(activity.rows[0].completed_15m) / 15).toFixed(2)),
      geminiRequestsPerMinute15m: Number((Number(activity.rows[0].gemini_usage_rows_15m) / 15).toFixed(2)) },
      processing: processing.rows[0], queue: queue.rows,
      scrapeOutcomes: scrapeOutcomes.rows, scrapeErrors: scrapeErrors.rows, classificationErrors: classificationErrors.rows,
      geminiUsage: geminiUsage.rows[0], models: models.rows, aiBudget: aiBudget.rows,
      cooldowns: cooldowns.rows.map(({ provider, reason, seconds_remaining }) => ({ provider, seconds_remaining,
        reason: ["429", "503", "auth"].includes(reason) ? reason : "other" })), durations: durations.rows,
      outboxPlan: plan.rows[0]["QUERY PLAN"][0].Plan }, null, 2));
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
} catch (error) {
  const failure = error as { name?: string; code?: string };
  console.error(JSON.stringify({ event: "performance_inspection_unavailable", name: failure.name || "Error", code: failure.code || null }));
  process.exitCode = 1;
} finally { await db.end(); }
