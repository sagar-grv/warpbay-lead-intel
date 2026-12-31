import type { Pool } from "pg";
import { monitorEventLoopDelay } from "node:perf_hooks";

const eventLoop = monitorEventLoopDelay({ resolution: 20 });
eventLoop.enable();
const buckets = new Map<number, Partial<Record<Counter, number>>>();

type Counter = "scraped" | "aiClassified" | "completed" | "technicalFailures" | "blocked" | "invalidBatchResults" | "cacheHits" | "budgetDenied" | "scrapeRetries" | "classificationRetries";
const counters: Record<Counter, number> = {
  technicalFailures: 0, blocked: 0, invalidBatchResults: 0, cacheHits: 0, scraped: 0, aiClassified: 0, completed: 0, budgetDenied: 0, scrapeRetries: 0, classificationRetries: 0,
};
let windowStart = Date.now();
const observations = { batchCollectionMs: [] as number[], claimMs: [] as number[], aiLockMs: [] as number[], scrapeMs: [] as number[], classificationMs: [] as number[], geminiMs: [] as number[], batchSize: [] as number[], dbMs: [] as number[], dbTransactionMs: [] as number[], dbConnectionWaitMs: [] as number[] };
let geminiRequests = 0;
let gemini429 = 0;
let gemini503 = 0;
let inputTokens = 0;
let outputTokens = 0;
let tokenizedCompanies = 0;
let tokenizedRequests = 0;
let activeGeminiRequests = 0;
let peakGeminiRequests = 0;

export function beginGeminiRequest(): () => void {
  activeGeminiRequests++;
  peakGeminiRequests = Math.max(peakGeminiRequests, activeGeminiRequests);
  let done = false;
  return () => { if (!done) { done = true; activeGeminiRequests--; } };
}

export function observeDuration(name: keyof typeof observations, ms: number): void {
  const values = observations[name];
  if (values.length >= 1000) values.shift();
  values.push(ms);
}

export function observeGeminiRequest(status: number | "network_error", companies: number, ms: number, usage?: { inputTokens: number; outputTokens: number }): void {
  geminiRequests++;
  if (status === 429) gemini429++;
  if (status === 503) gemini503++;
  observeDuration("geminiMs", ms);
  observeDuration("batchSize", companies);
  if (usage) {
    tokenizedRequests++;
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    tokenizedCompanies += companies;
  }
}

function summarize(values: number[]) {
  if (!values.length) return { count: 0, avg: null, p95: null };
  const sorted = [...values].sort((a, b) => a - b);
  return { count: values.length, avg: Math.round(values.reduce((sum, value) => sum + value, 0) / values.length),
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

export function performanceSnapshot(active: { scrape: number; classify: number }) {
  const elapsedMs = Math.max(1, Date.now() - windowStart);
  return {
    windowSeconds: Math.round(elapsedMs / 1000),
    scrapedPerMinute: Math.round(counters.scraped * 60_000 / elapsedMs),
    aiClassifiedPerMinute: Math.round(counters.aiClassified * 60_000 / elapsedMs),
    completedPerMinute: Math.round(counters.completed * 60_000 / elapsedMs),
    scope: "process",
    eventLoopP95Ms: Math.round(eventLoop.percentile(95) / 1e6),
    cumulativeCpuMicroseconds: process.cpuUsage(),
    recent: [1, 5, 15].map((minutes) => {
      const current = Math.floor(Date.now() / 60_000);
      const totals = { technicalFailures: 0, blocked: 0, completed: 0, cacheHits: 0, scrapeRetries: 0, classificationRetries: 0 };
      for (const [minute, values] of buckets) {
        if (minute <= current - minutes) continue;
        for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += values[key] || 0;
      }
      return { minutes, granularity: "calendar minutes including current partial minute", ...totals };
    }),
    cacheHits: counters.cacheHits,
    invalidBatchResults: counters.invalidBatchResults,
    memory: process.memoryUsage(),
    batchCollectionMs: summarize(observations.batchCollectionMs),
    claimMs: summarize(observations.claimMs),
    aiLockMs: summarize(observations.aiLockMs),
    activeWorkers: active,
    retries: { scrape: counters.scrapeRetries, classification: counters.classificationRetries },
    budgetDenied: counters.budgetDenied,
    gemini: { requestsPerMinute: Math.round(geminiRequests * 60_000 / elapsedMs), requests: geminiRequests,
      activeRequests: activeGeminiRequests, peakConcurrentRequests: peakGeminiRequests,
      errors429: gemini429, errors503: gemini503, latencyMs: summarize(observations.geminiMs),
      batchSize: summarize(observations.batchSize), inputTokensPerRequest: tokenizedRequests ? Math.round(inputTokens / tokenizedRequests) : null,
      inputTokensPerCompany: tokenizedCompanies ? Math.round(inputTokens / tokenizedCompanies) : null,
      outputTokensPerRequest: tokenizedRequests ? Math.round(outputTokens / tokenizedRequests) : null },
    scrapeMs: summarize(observations.scrapeMs), classificationMs: summarize(observations.classificationMs),
    dbWriteMs: summarize(observations.dbMs), dbTransactionMs: summarize(observations.dbTransactionMs),
    dbConnectionWaitMs: summarize(observations.dbConnectionWaitMs),
  };
}

export function countPerformance(name: Counter, amount = 1): void {
  counters[name] += amount;
  const minute = Math.floor(Date.now() / 60_000);
  let bucket = buckets.get(minute);
  if (!bucket) {
    for (const key of buckets.keys()) if (key <= minute - 15) buckets.delete(key);
    bucket = {};
    buckets.set(minute, bucket);
  }
  bucket[name] = (bucket[name] || 0) + amount;
}

/** A one-minute summary; no company text or credentials are emitted. */
export async function logPerformanceWindow(db: Pool, active: { scrape: number; classify: number }): Promise<void> {
  const now = Date.now();
  const elapsedMs = now - windowStart;
  if (elapsedMs < 60_000) return;
  const done = { ...counters };
  for (const name of Object.keys(counters) as Counter[]) counters[name] = 0;
  for (const values of Object.values(observations)) values.length = 0;
  geminiRequests = 0; gemini429 = 0; gemini503 = 0;
  inputTokens = 0; outputTokens = 0; tokenizedCompanies = 0; tokenizedRequests = 0; peakGeminiRequests = activeGeminiRequests;
  windowStart = now;
  let pending: { scrape: number; classify: number } | null = null;
  try {
    const result = await db.query<{ scrape: number; classify: number }>(
      `SELECT count(*) FILTER (WHERE kind='scrape')::int AS scrape,
              count(*) FILTER (WHERE kind='classify')::int AS classify
       FROM task_outbox o JOIN url_tasks t ON t.id=o.task_id JOIN jobs j ON j.id=t.job_id
       WHERE o.state IN ('pending','dispatching') AND j.status='running'
         AND t.state NOT IN ('completed','failed_terminal','cancelled')`
    );
    pending = result.rows[0];
  } catch (error) {
    console.error(JSON.stringify({ event: "performance_backlog_read_failed", error: error instanceof Error ? error.name : "UnknownError" }));
  }
  console.info(JSON.stringify({ event: "performance_window", elapsedMs, scrapedPerMinute: Math.round(done.scraped * 60_000 / elapsedMs),
    aiClassifiedPerMinute: Math.round(done.aiClassified * 60_000 / elapsedMs), completedPerMinute: Math.round(done.completed * 60_000 / elapsedMs),
    budgetDenied: done.budgetDenied, scrapeRetries: done.scrapeRetries, classificationRetries: done.classificationRetries,
    activeScrapeWorkers: active.scrape, activeClassificationWorkers: active.classify,
    pendingScrapeTasks: pending?.scrape ?? null, pendingClassificationTasks: pending?.classify ?? null }));
}
