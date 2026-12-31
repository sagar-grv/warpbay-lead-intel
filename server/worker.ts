import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { classifyWebsite } from "../src/lib/classifier";
import { hasUsableBusinessEvidence } from "../src/lib/classification-evidence";
import {
  buildGeminiBusinessPrompt, GEMINI_CLASSIFICATION_VERSION, GEMINI_OUTPUT_TOKENS_PER_COMPANY,
  GEMINI_PROMPT_VERSION, GeminiEvidenceError, geminiEvidenceRetryMarker, geminiScreeningTarget,
  readGeminiEvidenceRetry, requestGeminiEvidence,
} from "../src/lib/gemini-classification";
import { buildFallbackPlan, classifyFailureKind, ProviderBudgetError, type ModelTarget } from "../src/lib/llm-fallback";
import { scrapeWebsite } from "../src/lib/scraper";
import { withScrapeTelemetry } from "../src/lib/scrape-telemetry";
import type { AnalyzedRow } from "../src/lib/types";
import type { AppConfig } from "./config";
import { decryptLlmConfig } from "./credentials";
import { claimTask, deferProviderClassification, failTask, finishClassification, finishClassificationBatch, finishScrape, type TaskRecord, type WorkKind } from "./store";
import { redactSecrets } from "../src/lib/logger";
import { GeminiRequestError } from "../src/lib/gemini-errors";
import { enterGemini, geminiJobScope, geminiScope, settleGemini, type GeminiPermit } from "./gemini-pause";
import { reserveAiRequest } from "./ai-budget";
import { beginGeminiRequest, countPerformance, observeDuration, observeGeminiRequest } from "./performance";

function cacheKey(task: TaskRecord, fingerprint: string, target: ModelTarget) {
  return createHash("sha256").update(JSON.stringify([
    task.owner_id, task.normalized_url, task.depth, fingerprint, target.provider, target.model,
    geminiScope(target.apiKey, target.model), GEMINI_PROMPT_VERSION, GEMINI_CLASSIFICATION_VERSION,
  ])).digest("hex");
}

async function deferGemini(db: Pool, tasks: TaskRecord[], error: GeminiRequestError) {
  const pacing = error.category === "LOCAL_RATE_LIMIT";
  await deferProviderClassification(db, tasks, pacing ? "local_rpm" : "gemini:" + error.category,
    pacing ? error.retryAfterMs : undefined);
}

function estimatedCost(provider: string, model: string, inputTokens?: number, outputTokens?: number): number | null {
  if (inputTokens === undefined || outputTokens === undefined || !process.env.PROVIDER_PRICES_JSON) return null;
  const prices = JSON.parse(process.env.PROVIDER_PRICES_JSON) as Record<string, { inputPerMillion: number; outputPerMillion: number }>;
  const price = prices[`${provider}:${model}`];
  return price ? (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) / 1_000_000 : null;
}

const activeWorkers = { scrape: 0, classify: 0 };
export function activeWorkerCounts() { return { ...activeWorkers }; }

async function tryGeminiBatch(db: Pool, cfg: AppConfig, first: TaskRecord, target: ModelTarget): Promise<"completed" | "skipped" | "failed" | null> {
  if (!first.scraped || first.classification_attempts_count - first.classification_retry_base > 1 ||
    !hasUsableBusinessEvidence(first.scraped) || cfg.aiBatchSize < 2) return null;
  const collectionStarted = Date.now();
  const size = cfg.aiBatchSize;
  const findPeers = () => db.query<{ id: string; scraped: NonNullable<TaskRecord["scraped"]> }>(
    "SELECT t.id,t.scraped FROM url_tasks t WHERE t.job_id=$1 AND t.id<>$2 AND t.scraped IS NOT NULL " +
    "AND t.state IN ('classification_pending','queued','retry_wait') " +
    "AND t.classification_attempts_count=t.classification_retry_base AND t.next_attempt_at<=now() " +
    "AND NOT EXISTS (SELECT 1 FROM classification_attempts a WHERE a.task_id=t.id AND a.error LIKE 'gemini-evidence:%') " +
    "ORDER BY t.id LIMIT $3", [first.job_id, first.id, size * 8]
  );
  let peers = await findPeers();
  if (!peers.rows.length && cfg.aiBatchWindowMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, cfg.aiBatchWindowMs));
    peers = await findPeers();
  }
  const batch = [first];
  const item = (task: Pick<TaskRecord, "id" | "scraped">) => ({ companyId: task.id, scrape: task.scraped! });
  for (const peer of peers.rows) {
    if (batch.length >= size) break;
    if (!hasUsableBusinessEvidence(peer.scraped) ||
      buildGeminiBusinessPrompt([...batch.map(item), item(peer)]).length > cfg.aiBatchMaxInputTokens * 4 ||
      (batch.length + 1) * GEMINI_OUTPUT_TOKENS_PER_COMPANY > cfg.aiBatchMaxOutputTokens) continue;
    const claimed = await claimTask(db, peer.id, "classify", cfg);
    if (claimed?.scraped) batch.push(claimed);
  }
  observeDuration("batchCollectionMs", Date.now() - collectionStarted);
  if (batch.length < 2) return null;

  const started = Date.now();
  let permit: GeminiPermit | undefined;
  let release: (() => void) | undefined;
  let responseReceived = false;
  try {
    const response = await requestGeminiEvidence(batch.map(item), target, {
      maxOutputTokens: cfg.aiBatchMaxOutputTokens,
      beforeRequest: async () => {
        permit = await enterGemini(db, geminiScope(target.apiKey, target.model));
        release = beginGeminiRequest();
      },
    });
    responseReceived = true;
    release?.();
    if (permit) await settleGemini(db, permit);
    observeGeminiRequest(200, batch.length, Date.now() - started, response.usage);
    const ready = batch.flatMap((task) => {
      const row = response.accepted.get(task.id);
      return row ? [{ task, row }] : [];
    });
    const writeStarted = Date.now();
    const saved = await finishClassificationBatch(db, ready);
    observeDuration("dbMs", Date.now() - writeStarted);
    countPerformance("completed", saved.size);
    countPerformance("aiClassified", saved.size);
    for (const task of batch) {
      const invalid = response.invalid.get(task.id);
      if (!invalid) continue;
      countPerformance("invalidBatchResults");
      await deferProviderClassification(db, [task], geminiEvidenceRetryMarker(invalid));
    }
    await db.query(
      "INSERT INTO provider_usage(task_id,provider,model,input_tokens,output_tokens,token_source,latency_ms,outcome,attempt_index,estimated_cost_usd) " +
      "VALUES($1,'gemini',$2,$3,$4,$5,$6,'ok',1,$7)",
      [first.id, response.model, response.usage?.inputTokens ?? null, response.usage?.outputTokens ?? null,
        response.usage ? "actual" : "unknown", Date.now() - started,
        estimatedCost("gemini", response.model, response.usage?.inputTokens, response.usage?.outputTokens)]
    ).catch(() => console.error("Gemini batch usage log could not be saved."));
    return saved.has(first.id) ? "completed" : "skipped";
  } catch (error) {
    if (!responseReceived) release?.();
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    if (!responseReceived && release) {
      const status = error instanceof GeminiRequestError ? error.status : 0;
      observeGeminiRequest(status || "network_error", batch.length, Date.now() - started);
      await db.query(
        "INSERT INTO provider_usage(task_id,provider,model,token_source,latency_ms,outcome,attempt_index,failure_reason) " +
        "VALUES($1,'gemini',$2,'unknown',$3,'error',1,$4)",
        [first.id, target.model, Date.now() - started, message.slice(0, 200)]
      ).catch(() => console.error("Gemini batch usage log could not be saved."));
    }
    if (error instanceof GeminiRequestError) {
      if (permit) await settleGemini(db, permit, error);
      await deferGemini(db, batch, error);
      return "skipped";
    }
    if (permit && !responseReceived) await settleGemini(db, permit);
    for (const task of batch) await failTask(db, cfg, task, "classify", "Gemini batch processing: " + message);
    return "failed";
  }
}

export async function processTask(db: Pool, cfg: AppConfig, taskId: string, kind: WorkKind,
  scrapeSite: typeof scrapeWebsite = scrapeWebsite): Promise<"completed" | "skipped" | "failed"> {
  const claimStarted = Date.now();
  const task = await claimTask(db, taskId, kind, cfg);
  observeDuration("claimMs", Date.now() - claimStarted);
  if (!task) return "skipped";
  activeWorkers[kind]++;
  const started = Date.now();
  console.info(JSON.stringify({ event: "worker_started", jobId: task.job_id, taskId, kind,
    attempt: kind === "scrape" ? task.scrape_attempts_count : task.classification_attempts_count }));
  try {
    const config = { ...decryptLlmConfig(task.llm_config_encrypted), provider: task.provider };
    const semanticTarget = geminiScreeningTarget(config, process.env);
    if (kind === "scrape") {
      const { value: scrape, telemetry } = await withScrapeTelemetry(() => scrapeSite(task.normalized_url, cfg.requestTimeoutMs, task.depth, {
        hardTimeoutMs: cfg.siteHardTimeoutMs, subpageConcurrency: cfg.subpageConcurrency, evidenceRanking: cfg.evidenceRanking, businessEvidence: Boolean(semanticTarget),
      }));
      const transient = scrape.siteState === "timeout" || scrape.siteState === "server_error" || scrape.httpStatus === 429 || (scrape.httpStatus !== null && scrape.httpStatus >= 500);
      if (transient && !(semanticTarget && hasUsableBusinessEvidence(scrape)) && task.scrape_attempts_count - task.scrape_retry_base < cfg.maxRetries) {
        throw new Error(`Transient website response: ${scrape.siteState} HTTP ${scrape.httpStatus ?? "none"}`);
      }
      const writeStarted = Date.now();
      const geminiRequired = Boolean(semanticTarget && hasUsableBusinessEvidence(scrape));
      const saved = await finishScrape(db, task, scrape, telemetry, geminiRequired);
      observeDuration("dbMs", Date.now() - writeStarted);
      console.info(JSON.stringify({ event: "database_write", stage: "scrape", count: saved ? 1 : 0, ms: Date.now() - writeStarted }));
      if (saved && scrape.siteState === "ok") countPerformance("scraped");
      observeDuration("scrapeMs", Date.now() - started);
      console.log(JSON.stringify({ event: "scrape_finished", jobId: task.job_id, taskId, saved, ms: Date.now() - started, pages: scrape.pagesCrawled.length, siteState: scrape.siteState, ...telemetry }));
      return saved ? "completed" : "skipped";
    }
    if (!task.scraped) throw new Error("Missing scrape checkpoint");
    const fallbackPlan = buildFallbackPlan(config, process.env).filter((target) => target.provider !== "gemini");
    const primary = semanticTarget || (config.provider === "heuristic" ? undefined : fallbackPlan[0]);
    const cacheable = !semanticTarget && (config.provider !== "auto" || new Set(fallbackPlan.map((target) => target.provider)).size <= 1);
    if (semanticTarget && !semanticTarget.apiKey && hasUsableBusinessEvidence(task.scraped)) {
      const scope = geminiJobScope(task.provider, task.llm_config_encrypted);
      if (scope) {
        await settleGemini(db, { scope, probe: null }, new GeminiRequestError(0, 0, "Gemini credential missing", true, "INVALID_CREDENTIAL"));
        await deferGemini(db, [task], new GeminiRequestError(0, 0, "Gemini credential missing", false, "INVALID_CREDENTIAL"));
        return "skipped";
      }
    }
    const fp = createHash("sha256").update(JSON.stringify(task.scraped)).digest("hex");
    let row: AnalyzedRow | undefined;
    if (cacheable && primary && task.scraped.siteState === "ok") {
      const hit = await db.query<{ row_data: AnalyzedRow }>("SELECT row_data FROM classification_cache WHERE cache_key=$1 AND expires_at>now()", [cacheKey(task, fp, primary)]);
      if (hit.rows[0]?.row_data.status === "done" && hit.rows[0].row_data.siteState === "ok") row = { ...hit.rows[0].row_data, id: task.id, processedAt: new Date().toISOString() };
    }
    const cacheHit = Boolean(row);
    if (cacheHit) countPerformance("cacheHits");
    if (!row) {
      const prior = semanticTarget && task.classification_attempts_count > 1
        ? await db.query<{ error: string }>(
          "SELECT error FROM classification_attempts WHERE task_id=$1 AND error LIKE 'gemini-evidence:%' ORDER BY attempt_no DESC LIMIT 1", [task.id])
        : undefined;
      const geminiCorrection = readGeminiEvidenceRetry(prior?.rows[0]?.error);
      if (semanticTarget?.apiKey && !geminiCorrection) {
        const batched = await tryGeminiBatch(db, cfg, task, semanticTarget);
        if (batched) return batched;
      }
      const tokenEstimates = new Map<string, number>();
      let attemptIndex = 0;
      let requestReserved = false;
      let finishSingleGemini: (() => void) | undefined;
      let singlePermit: GeminiPermit | undefined;
      const deadline = Date.now() + cfg.aiDeadlineMs;
      row = await classifyWebsite(task.scraped, config, {
        requireSuccessfulAi: true,
        companyId: task.id,
        geminiCorrection,
        maxTargets: Math.min(3, Math.max(1, Math.floor(cfg.aiDeadlineMs / 9000))),
        preferDistinctProviders: true,
        beforeTarget: async () => {
          attemptIndex++;
          if (Date.now() >= deadline) throw new Error("AI deadline reached");
        },
        beforeProviderRequest: async (target: ModelTarget, prompt: string) => {
          if (Date.now() >= deadline) throw new Error("AI deadline reached");
          const estimate = target.provider === "gemini" ? Math.ceil(prompt.length / 4)
              : await reserveAiRequest(db, cfg, target.provider, prompt);
          requestReserved = true;
          if (target.provider === "gemini") {
            singlePermit = await enterGemini(db, geminiScope(target.apiKey, target.model));
            finishSingleGemini = beginGeminiRequest();
          }
          tokenEstimates.set(`${target.provider}:${target.model}`, estimate);
        },
        afterTarget: async (target, outcome) => {
          finishSingleGemini?.();
          finishSingleGemini = undefined;
          if (target.provider === "gemini" && singlePermit) await settleGemini(db, singlePermit, outcome.geminiError);
          if (target.provider === "gemini" && requestReserved) {
            const status = outcome.ok ? 200 : outcome.status || "network_error";
            observeGeminiRequest(status, 1, outcome.latencyMs,
              outcome.inputTokens !== undefined && outcome.outputTokens !== undefined
                ? { inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens } : undefined);

          }
          requestReserved = false;
          const failureKind = outcome.error ? classifyFailureKind(outcome.error) : "";
          if (target.provider !== "gemini" && (failureKind === "429" || failureKind === "auth")) {
            await db.query(
              `INSERT INTO provider_cooldowns(provider,cooldown_until,reason) VALUES($1,now()+($2 || ' seconds')::interval,$3)
               ON CONFLICT(provider) DO UPDATE SET cooldown_until=greatest(provider_cooldowns.cooldown_until,excluded.cooldown_until),reason=excluded.reason,updated_at=now()`,
              [target.provider, failureKind === "auth" ? 300 : 30, failureKind]
            );
          }
          await db.query(
            `INSERT INTO provider_usage(task_id,provider,model,input_tokens,output_tokens,token_source,latency_ms,outcome,attempt_index,failure_reason,estimated_cost_usd)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
            [task.id, target.provider, target.model, outcome.inputTokens ?? tokenEstimates.get(`${target.provider}:${target.model}`) ?? null,
              outcome.outputTokens ?? null, outcome.inputTokens !== undefined && outcome.outputTokens !== undefined ? "actual" : "estimated",
              outcome.latencyMs, outcome.ok ? "ok" : "error", attemptIndex,
              outcome.error ? redactSecrets(outcome.error).slice(0, 200) : null,
              estimatedCost(target.provider, target.model, outcome.inputTokens, outcome.outputTokens)]
          );
        },
      });
    }
    const writeStarted = Date.now();
    const saved = await finishClassification(db, task, row, cacheHit);
    // Cache only a committed result from the primary model.
    const used = row.providerUsed.match(/^(groq|gemini|nvidia|openrouter) \((.+)\)$/);
    if (saved && !cacheHit && cacheable && used && primary && used[1] === primary.provider && used[2] === primary.model && row.status === "done" && row.siteState === "ok") {
      const key = cacheKey(task, fp, primary);
      const ttlHours = row.upcomingEvents?.length ? 6 : 24;
      await db.query(
        `INSERT INTO classification_cache(cache_key,owner_id,normalized_url,content_fingerprint,provider,model,prompt_version,schema_version,row_data,expires_at,task_id)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,now()+($10 || ' hours')::interval,t.id
         FROM url_tasks t JOIN company_results r ON r.task_id=t.id
         WHERE t.id=$11 AND t.state='completed' AND r.row_data->>'processedAt'=($9::jsonb->>'processedAt')
         ON CONFLICT(cache_key) DO UPDATE SET row_data=excluded.row_data,expires_at=excluded.expires_at,task_id=excluded.task_id`,
        [key, task.owner_id, task.normalized_url, fp, used[1], used[2], GEMINI_PROMPT_VERSION, GEMINI_CLASSIFICATION_VERSION, JSON.stringify(row), ttlHours, task.id]
      ).catch(() => console.error("Classification saved, but the optional cache write failed."));
    }
    observeDuration("dbMs", Date.now() - writeStarted);
    observeDuration("classificationMs", Date.now() - started);
    console.info(JSON.stringify({ event: "database_write", stage: "classification", count: saved ? 1 : 0, ms: Date.now() - writeStarted }));
    if (saved && row.status === "blocked") countPerformance("blocked");
    if (saved && (row.status === "error" || row.siteState === "dead")) countPerformance("technicalFailures");
    if (saved && !cacheHit && row.status === "done" && (row.siteState === "ok" || row.classification?.source === "gemini")) {
      countPerformance("completed");
      if (row.providerUsed !== "heuristic") countPerformance("aiClassified");
    }
    console.log(JSON.stringify({ event: "classification_finished", jobId: task.job_id, taskId, saved, ms: Date.now() - started, provider: row.providerUsed }));
    return saved ? "completed" : "skipped";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (kind === "classify" && error instanceof GeminiEvidenceError) {
      await deferProviderClassification(db, [task], geminiEvidenceRetryMarker(error));
      return "skipped";
    }
    if (kind === "classify" && error instanceof GeminiRequestError && error.category !== "INVALID_MODEL_OUTPUT") {
      await deferGemini(db, [task], error);
      return "skipped";
    }
    await failTask(db, cfg, task, kind, redactSecrets(message), error instanceof ProviderBudgetError,
      error instanceof ProviderBudgetError ? error.retryAfterMs : 0);
    console.error(JSON.stringify({ event: "worker_failed", jobId: task.job_id, taskId, kind, ms: Date.now() - started, error: redactSecrets(message) }));
    return "failed";
  } finally {
    activeWorkers[kind]--;
  }
}
