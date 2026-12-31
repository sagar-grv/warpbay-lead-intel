import { DEFAULT_GEMINI_MODEL, sendGemini } from "../src/lib/gemini-gateway";
import { GeminiRequestError, geminiResponseError } from "../src/lib/gemini-errors";
import { enterGemini, geminiConfig, geminiScope, settleGemini, type GeminiPermit } from "./gemini-pause";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { OAuth2Client } from "google-auth-library";
import { z } from "zod";
import type { Pool } from "pg";
import { csvHeader, csvResultLine, escapeCsvCell } from "../src/lib/export";
import { DomainPaceError, InputError, cancelJob, createJob, deleteAllJobs, deleteJob, deleteResults, editResult, jobStatus, listJobs, ownerSubmissionUsage, resultPage, retryFailed, type WorkKind } from "./store";
import type { AppConfig } from "./config";
import { previewClassificationRecovery, recoverClassifications } from "./classification-recovery";
import { processTask } from "./worker";
import { pushSheetPartition } from "./sheets";
import { performanceSnapshot } from "./performance";
import { activeWorkerCounts } from "./worker";

const CreateSchema = z.object({
  name: z.string().max(120).default("Screening job"),
  urls: z.array(z.string().max(2048)).min(1),
  sources: z.array(z.object({ row: z.number().int().min(1).max(100000), original: z.string().max(2048), url: z.string().max(2048) })).max(30000).optional(),
  depth: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2),
  provider: z.enum(["auto", "gemini", "groq", "nvidia", "openrouter", "heuristic"]).default("gemini"),
  llmConfig: z.object({
    geminiApiKey: z.string().max(300).optional(), groqApiKey: z.string().max(300).optional(),
    nvidiaApiKey: z.string().max(300).optional(), openrouterApiKey: z.string().max(300).optional(),
    geminiModel: z.string().max(120).optional(), groqModel: z.string().max(120).optional(),
    nvidiaModel: z.string().max(120).optional(), openrouterModel: z.string().max(120).optional(),
  }).optional(),
});
const GeminiRelaySchema = z.object({
  apiKey: z.string().trim().min(5).max(300).optional(),
  model: z.string().trim().regex(/^[a-zA-Z0-9._-]{1,120}$/).optional(),
  jobId: z.string().uuid().optional(),
  timeoutMs: z.number().int().min(1000).max(30000),
  payload: z.object({
    contents: z.array(z.object({ parts: z.array(z.object({ text: z.string().min(1).max(36000) })).length(1) })).length(1),
    generationConfig: z.object({
      temperature: z.number().min(0).max(1).optional(),
      responseMimeType: z.enum(["application/json", "text/plain"]).optional(),
      maxOutputTokens: z.number().int().min(1).max(12000),
      thinkingConfig: z.object({ thinkingBudget: z.literal(0) }).optional(),
    }),
  }),
});
const WorkerSchema = z.object({ taskId: z.string().uuid() });
const ResultTierSchema = z.enum(["all", "organizers", "hybrid", "agencies", "dead", "mismatch", "blocked", "unavailable", "not_organiser", "insufficient"]);
const authClient = new OAuth2Client();

function resultFilters(url: URL) {
  const search = url.searchParams.get("search") || "";
  if (search.length > 100) throw new InputError("Search is too long");
  return {
    search, tier: ResultTierSchema.parse(url.searchParams.get("tier") || "all"),
    freshness: z.enum(["upcoming_within_12_months", "upcoming_beyond_12_months", "historical_only", "stale", "unknown"]).optional()
      .parse(url.searchParams.get("freshness") || undefined),
    contact: z.enum(["complete", "partial", "missing"]).optional().parse(url.searchParams.get("contact") || undefined),
  };
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(data));
}

async function body(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("Request body too large");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sameSecret(actual: string | undefined, expected: string): boolean {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function taskAuthenticated(req: IncomingMessage, kind: WorkKind): Promise<boolean> {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return false;
  const audience = kind === "scrape"
    ? process.env.GCP_SCRAPE_OIDC_AUDIENCE || process.env.GCP_TASKS_OIDC_AUDIENCE
    : process.env.GCP_CLASSIFICATION_OIDC_AUDIENCE || process.env.GCP_TASKS_OIDC_AUDIENCE;
  if (!audience) return false;
  try {
    const ticket = await authClient.verifyIdToken({ idToken: token, audience });
    const payload = ticket.getPayload();
    return Boolean(payload && payload.email === (process.env.GCP_TASKS_SERVICE_ACCOUNT_EMAIL || process.env.GCP_TASK_SERVICE_ACCOUNT) && payload.email_verified &&
      (payload.iss === "https://accounts.google.com" || payload.iss === "accounts.google.com"));
  } catch { return false; }
}

function sourceIsEmail(value: string): boolean {
  return /^[^\s/@]+@[^\s/@]+$/.test(value);
}

async function csvExport(db: Pool, owner: string, id: string, url: URL, res: ServerResponse) {
  const status = await jobStatus(db, owner, id);
  if (!status) return json(res, 404, { error: "Job not found" });
  const options = { includeRank: url.searchParams.get("rank") === "1", includeAddress: url.searchParams.get("address") === "1" };
  const filters = resultFilters(url);
  res.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="warpbay-${id}.csv"`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  const sourceRows = Boolean(status.hasSourceRows);
  res.write("\uFEFF" + csvHeader(options) + (sourceRows ? ",Source row,Original email,Original website,Screened URL" : ""));
  let cursor: { score: number; name: string; id: string } | undefined;
  let rank = 0;
  do {
    const page = await resultPage(db, owner, id, cursor, 500, filters);
    if (!page) break;
    const grouped = new Map<string, Array<{ row: number; original: string; url: string }>>();
    if (sourceRows) {
      const records = await db.query("SELECT t.id,t.source_rows FROM url_tasks t JOIN jobs j ON j.id=t.job_id WHERE j.owner_id=$1 AND j.id=$2 AND t.id=ANY($3::uuid[])",
        [owner, id, page.results.map((row) => row.id)]);
      for (const record of records.rows) grouped.set(record.id, record.source_rows);
    }
    for (const row of page.results) {
      const cells = csvResultLine(row, ++rank, options);
      const records = grouped.get(row.id) || [];
      if (!records.length) {
        if (!res.write("\r\n" + cells + (sourceRows ? ",,,," : ""))) await once(res, "drain");
        continue;
      }
      const websites = new Map(records.filter((record) => !sourceIsEmail(record.original)).map((record) => [record.row, record.original]));
      const emailRows = new Set(records.filter((record) => sourceIsEmail(record.original)).map((record) => record.row));
      for (const record of records) {
        const email = sourceIsEmail(record.original);
        if (!email && emailRows.has(record.row)) continue;
        const source = [record.row, email ? record.original : "", websites.get(record.row) || "", record.url];
        if (!res.write("\r\n" + cells + "," + source.map(escapeCsvCell).join(","))) await once(res, "drain");
      }
    }
    if (!page.nextCursor) break;
    cursor = JSON.parse(Buffer.from(page.nextCursor, "base64url").toString("utf8"));
  } while (!res.destroyed);
  res.end();
}

export function createHttp(db: Pool, cfg: AppConfig, initialized = () => true) {
  const server = createServer(async (req, res) => {
    const started = Date.now();
    const requestId = req.headers["x-request-id"]?.toString() || randomUUID();
    res.setHeader("X-Request-Id", requestId);
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      if (url.pathname === "/healthz") return json(res, 200, { ok: true,
        delivery: cfg.queueMode === "cloud" ? "cloud_tasks" : "local_worker",
        service: "warpbay-prospect", dispatchEnabled: cfg.dispatchEnabled, revision: process.env.K_REVISION || null,
        geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()), geminiRpm: cfg.geminiRpm, geminiCapacity: "process-local" });
      if (url.pathname === "/readyz") {
        if (!initialized()) return json(res, 503, { ok: false });
        try { await db.query("SELECT 1"); }
        catch { return json(res, 503, { ok: false, database: "unavailable" }); }
        return json(res, 200, { ok: true, database: "connected", schema: "ready" });
      }
      if (!initialized()) return json(res, 503, { error: "Backend is starting or shutting down" });
      const workerMatch = url.pathname.match(/^\/internal\/(scrape|classify)$/);
      if (workerMatch && req.method === "POST") {
        const kind = workerMatch[1] as WorkKind;
        if (cfg.queueMode !== "cloud") return json(res, 404, { error: "Not found" });
        if (!(await taskAuthenticated(req, kind))) return json(res, 401, { error: "Unauthorized task" });
        const parsed = WorkerSchema.parse(await body(req, 2048));
        const outcome = await processTask(db, cfg, parsed.taskId, kind);
        return json(res, 200, { outcome });
      }
      if (url.pathname === "/internal/gemini" || url.pathname === "/internal/gemini/status") {
        if (!sameSecret(req.headers["x-internal-api-secret"]?.toString(), cfg.apiSecret)) return json(res, 401, { error: "Unauthorized" });
        if (url.pathname.endsWith("/status") && req.method === "GET") {
          const target = geminiConfig("gemini", null);
          const pause = target ? (await db.query("SELECT category,retry_at FROM gemini_provider_state WHERE scope=$1", [target.scope])).rows[0] : null;
          const usage = await db.query("SELECT max(created_at) AS last_success FROM provider_usage WHERE provider='gemini' AND outcome='ok'");
          return json(res, 200, { credentialPresent: Boolean(target), source: "backend", model: target?.model || process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL,
            rpm: cfg.geminiRpm, scope: "process-local", pause: pause || null, lastSuccessfulGeminiRequest: usage.rows[0].last_success });
        }
        if (url.pathname !== "/internal/gemini" || req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
        const input = GeminiRelaySchema.parse(await body(req, 200_000));
        const snapshot = input.jobId ? (await db.query(
          "SELECT provider,llm_config_encrypted FROM jobs WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL",
          [input.jobId, req.headers["x-owner-id"]],
        )).rows[0] : null;
        if (input.jobId && !snapshot) return json(res, 404, { error: "Job not found" });
        const target = snapshot ? geminiConfig(snapshot.provider, snapshot.llm_config_encrypted) : geminiConfig("gemini", null);
        const apiKey = input.apiKey || target?.key || "";
        const model = (input.apiKey && input.model) || target?.model || process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
        let permit: GeminiPermit | undefined;
        try {
          const response = await sendGemini(apiKey, model, input.payload, input.timeoutMs, async () => {
            permit = await enterGemini(db, geminiScope(apiKey, model));
          });
          if (!response.ok) throw await geminiResponseError(response);
          if (permit) await settleGemini(db, permit);
          const result = await response.json();
          const safeModel = /^[a-zA-Z0-9._/-]{1,120}$/.test(model) ? model : DEFAULT_GEMINI_MODEL;
          res.setHeader("X-Warpbay-Gemini-Model", safeModel);
          return json(res, 200, result);
        } catch (error) {
          if (!(error instanceof GeminiRequestError)) throw error;
          if (permit) await settleGemini(db, permit, error);
          if (error.retryAfterMs) res.setHeader("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
          return json(res, error.category === "LOCAL_RATE_LIMIT" ? 429 : 503, {
            category: error.category, providerStatus: error.status, retryAfterMs: error.retryAfterMs, attempted: error.attempted,
          });
        }
      }
      const owner = req.headers["x-owner-id"]?.toString() || "";
      if (!sameSecret(req.headers["x-internal-api-secret"]?.toString(), cfg.apiSecret) || !/^[0-9a-f-]{36}$/i.test(owner)) {
        return json(res, 401, { error: "Unauthorized" });
      }
      if (url.pathname === "/internal/performance" && req.method === "GET") {
        const backlog = await db.query<{ scrape: number; classify: number; average_wait_ms: number | null }>(
          `SELECT count(*) FILTER (WHERE o.kind='scrape')::int AS scrape,
                  count(*) FILTER (WHERE o.kind='classify')::int AS classify,
                  round(avg(extract(epoch FROM (now()-o.created_at))*1000))::int AS average_wait_ms,
                  max(extract(epoch FROM (now()-o.next_attempt_at))) FILTER (WHERE o.next_attempt_at<=now())::int AS oldest_ready_seconds
           FROM task_outbox o JOIN url_tasks t ON t.id=o.task_id JOIN jobs j ON j.id=t.job_id
           WHERE o.state IN ('pending','dispatching') AND j.status='running'
             AND t.state NOT IN ('completed','failed_terminal','cancelled')`
        );
        const budget = await db.query<{ provider: string; requests_used: number; tokens_reserved: number }>(
          `SELECT provider,requests_used,tokens_reserved FROM provider_budget_windows
           WHERE window_start=date_trunc('minute',now())`
        );
        const workers = activeWorkerCounts();
        return json(res, 200, { ...performanceSnapshot(workers), backlog: backlog.rows[0],
          localWorkerUtilization: cfg.queueMode === "local"
            ? { scrape: workers.scrape / cfg.scrapeConcurrency, classification: workers.classify / cfg.aiConcurrency }
            : null,
          dbPool: { total: db.totalCount, idle: db.idleCount, waiting: db.waitingCount },
          geminiCapacity: { mode: "process-local", rpm: cfg.geminiRpm, concurrencyPerProcess: cfg.geminiRequestConcurrency },
          budgets: budget.rows.filter((row) => row.provider !== "gemini").map((row) => ({ ...row,
            rpmLimit: cfg.providerRpm,
            tpmLimit: cfg.providerTpm })), globalRpmLimit: cfg.aiGlobalRpm });
      }
      if (url.pathname === "/jobs" && req.method === "GET") {
        const [jobs, usage] = await Promise.all([listJobs(db, owner), ownerSubmissionUsage(db, owner)]);
        return json(res, 200, { jobs, usage });
      }
      if (url.pathname === "/jobs" && req.method === "POST") {
        const input = CreateSchema.parse(await body(req, 15_000_000));
        const job = await createJob(db, cfg, owner, input);
        return json(res, 201, job);
      }
      if (url.pathname === "/jobs/archive-all" && req.method === "POST") return json(res, 200, { deleted: await deleteAllJobs(db, owner) });
      const bulkResultsMatch = url.pathname.match(/^\/jobs\/([0-9a-f-]{36})\/results$/i);
      if (bulkResultsMatch && req.method === "DELETE") {
        const { ids } = z.object({ ids: z.array(z.string().uuid()).min(1).max(100) }).parse(await body(req, 8000));
        const deleted = await deleteResults(db, owner, bulkResultsMatch[1], ids);
        return json(res, 200, { deleted });
      }
      const rowMatch = url.pathname.match(/^\/jobs\/([0-9a-f-]{36})\/results\/([0-9a-f-]{36})$/i);
      if (rowMatch && req.method === "PATCH") {
        const fields = z.object({
          score: z.number().int().min(0).max(100).optional(), type: z.string().max(120).optional(),
          organizerName: z.string().max(240).optional(), notes: z.string().max(5000).optional(),
          leadStatus: z.enum(["", "verified", "contacted", "review", "ignore"]).optional(),
        }).parse(await body(req, 8000));
        const row = await editResult(db, owner, rowMatch[1], rowMatch[2], fields);
        return row ? json(res, 200, { row }) : json(res, 404, { error: "Result not found" });
      }
      if (rowMatch && req.method === "DELETE") {
        const ok = (await deleteResults(db, owner, rowMatch[1], [rowMatch[2]])) === 1;
        return json(res, ok ? 200 : 404, { ok });
      }
      const match = url.pathname.match(/^\/jobs\/([0-9a-f-]{36})(?:\/(results|cancel|retry|recover-classification|export\.csv|sheets|ai-usage))?$/i);
      if (!match) return json(res, 404, { error: "Not found" });
      const [, id, action] = match;
      if (!action && req.method === "GET") {
        const status = await jobStatus(db, owner, id);
        return status ? json(res, 200, status) : json(res, 404, { error: "Job not found" });
      }
      if (!action && req.method === "DELETE") return json(res, (await deleteJob(db, owner, id)) ? 200 : 404, { ok: true });
      if (action === "ai-usage" && req.method === "GET") {
        if (!(await jobStatus(db, owner, id))) return json(res, 404, { error: "Job not found" });
        const activity = await db.query<{
          provider: string; model: string; callsMinute: number; callsDay: number;
        }>(`SELECT u.provider,u.model,
            count(*) FILTER (WHERE u.created_at>=now()-interval '1 minute')::int AS "callsMinute",
            count(*)::int AS "callsDay"
          FROM provider_usage u JOIN url_tasks t ON t.id=u.task_id
          WHERE t.job_id=$1 AND u.created_at>=now()-interval '1 day'
          GROUP BY u.provider,u.model ORDER BY "callsDay" DESC LIMIT 8`, [id]);
        return json(res, 200, { models: activity.rows, appLimitRpm: cfg.aiGlobalRpm, providerLimitRpm: cfg.providerRpm });
      }
      if (action === "results" && req.method === "GET") {
        const rawCursor = url.searchParams.get("cursor");
        let cursor: { score: number; name: string; id: string } | undefined;
        if (rawCursor) {
          const decoded = JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8"));
          cursor = z.object({ score: z.number().int(), name: z.string(), id: z.string().uuid() }).parse(decoded);
        }
        const rawLimit = Number(url.searchParams.get("limit") || 100);
        if (!Number.isInteger(rawLimit)) return json(res, 400, { error: "Invalid page limit" });
        const limit = Math.min(500, Math.max(1, rawLimit));
        const page = await resultPage(db, owner, id, cursor, limit, resultFilters(url));
        return page ? json(res, 200, page) : json(res, 404, { error: "Job not found" });
      }
      if (action === "export.csv" && req.method === "GET") return csvExport(db, owner, id, url, res);
      if (action === "sheets" && req.method === "POST") {
        const input = z.object({ webhookUrl: z.string().url(), secret: z.string().max(200).optional(), partition: z.number().int().min(0) }).parse(await body(req, 4096));
        const result = await pushSheetPartition(db, owner, id, input);
        return result ? json(res, 200, result) : json(res, 404, { error: "Job not found" });
      }
      if (action === "cancel" && req.method === "POST") return json(res, (await cancelJob(db, owner, id)) ? 200 : 404, { ok: true });
      if (action === "recover-classification" && req.method === "GET") {
        const preview = await previewClassificationRecovery(db, owner, id);
        return preview ? json(res, 200, preview) : json(res, 404, { error: "Job not found" });
      }
      if (action === "recover-classification" && req.method === "POST") {
        const options = z.object({ limit: z.number().int().min(1).max(1000).default(20), allowOlder: z.boolean().optional(), probe: z.boolean().optional() }).parse(await body(req, 1024));
        const result = await recoverClassifications(db, owner, id, options);
        return result ? json(res, 200, result) : json(res, 404, { error: "Job not found" });
      }
      if (action === "retry" && req.method === "POST") {
        const count = await retryFailed(db, owner, id);
        return count === null ? json(res, 404, { error: "Job not found" }) : json(res, 200, { retried: count });
      }
      return json(res, 405, { error: "Method not allowed" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = error instanceof DomainPaceError ? 429 : error instanceof InputError || error instanceof z.ZodError || error instanceof SyntaxError ? 400 : message.includes("Request body too large") ? 413 : 500;
      console.error(JSON.stringify({ event: "http_error", requestId, status, error: status === 500 ? "Internal error" : message }));
      if (!res.headersSent) json(res, status, { error: status === 500 ? "Internal server error" : message });
      else res.destroy(error instanceof Error ? error : undefined);
    } finally {
      console.log(JSON.stringify({ event: "http_request", requestId, method: req.method, path: req.url?.split("?")[0], status: res.statusCode, ms: Date.now() - started }));
    }
  });
  return server;
}

export function startHttp(db: Pool, cfg: AppConfig) {
  return createHttp(db, cfg).listen(cfg.port);
}
