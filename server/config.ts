import { geminiRpm } from "../src/lib/gemini-gateway";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function integer(
  name: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = process.env[name];
  const value = raw ? Number(raw) : fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function config(options: { requireApiSecret?: boolean } = {}) {
  if (process.env.PROVIDER_PRICES_JSON) {
    let prices: unknown;
    try {
      prices = JSON.parse(process.env.PROVIDER_PRICES_JSON);
    } catch {
      throw new Error("PROVIDER_PRICES_JSON must be valid JSON");
    }
    if (
      !prices ||
      typeof prices !== "object" ||
      Array.isArray(prices) ||
      Object.values(prices).some((value) => {
        if (!value || typeof value !== "object") return true;
        const record = value as Record<string, unknown>;
        return (
          typeof record.inputPerMillion !== "number" ||
          record.inputPerMillion < 0 ||
          !Number.isFinite(record.inputPerMillion) ||
          typeof record.outputPerMillion !== "number" ||
          record.outputPerMillion < 0 ||
          !Number.isFinite(record.outputPerMillion)
        );
      })
    )
      throw new Error(
        "PROVIDER_PRICES_JSON values must contain nonnegative inputPerMillion and outputPerMillion numbers"
      );
  }
  // Delivery mode is explicit so a missing Cloud setting cannot silently start a
  // second local executor against the same database.
  const cloudTaskSettings = [
    process.env.GCP_SCRAPE_WORKER_URL,
    process.env.GCP_CLASSIFICATION_WORKER_URL,
    process.env.GCP_TASKS_SERVICE_ACCOUNT_EMAIL ||
      process.env.GCP_TASK_SERVICE_ACCOUNT,
    process.env.GCP_SCRAPE_OIDC_AUDIENCE || process.env.GCP_TASKS_OIDC_AUDIENCE,
    process.env.GCP_CLASSIFICATION_OIDC_AUDIENCE ||
      process.env.GCP_TASKS_OIDC_AUDIENCE,
    process.env.GCP_PROJECT_ID || process.env.GOOGLE_TASK_BASE64,
  ];
  const workerUrls = [
    process.env.GCP_SCRAPE_WORKER_URL,
    process.env.GCP_CLASSIFICATION_WORKER_URL,
  ];
  const validWorkerUrls = workerUrls.every((value) => {
    try {
      return new URL(value || "").protocol === "https:";
    } catch {
      return false;
    }
  });
  const requestedMode = process.env.QUEUE_MODE?.trim() || "local";
  if (requestedMode !== "local" && requestedMode !== "cloud")
    throw new Error("QUEUE_MODE must be local or cloud");
  if (
    requestedMode === "cloud" &&
    (!validWorkerUrls ||
      !cloudTaskSettings.every((value) => Boolean(value?.trim())))
  ) {
    throw new Error(
      "QUEUE_MODE=cloud requires HTTPS worker URLs, OIDC audiences, task service account and GCP project credentials"
    );
  }
  const queueMode = requestedMode;
  const databaseUrl = process.env.DATABASE_URL?.trim() || "";
  const dbHost = process.env.DB_HOST?.trim() || "";
  const dbName = process.env.DB_NAME?.trim() || "";
  const dbUser = process.env.DB_USER?.trim() || "";
  const dbPassword = process.env.DB_PASSWORD || "";
  if (!databaseUrl && !(dbHost && dbName && dbUser && dbPassword))
    throw new Error(
      "Set DATABASE_URL or DB_HOST, DB_NAME, DB_USER and DB_PASSWORD"
    );
  const apiSecret =
    (process.argv[2] === "migrate" || options.requireApiSecret === false)
      ? process.env.BACKEND_API_SECRET || ""
      : required("BACKEND_API_SECRET");
  if (apiSecret && apiSecret.length < 32)
    throw new Error("BACKEND_API_SECRET must be at least 32 characters");
  const aiGlobalRpm = integer("AI_GLOBAL_RPM", 130, 1, 100000);
  return {
    queueMode,
    databaseUrl,
    dbHost,
    dbName,
    dbUser,
    dbPassword,
    apiSecret,
    dispatchEnabled: process.env.DISPATCH_ENABLED !== "false",
    dbPort: integer("DB_PORT", 5432, 1, 65535),
    port: integer("PORT", 8080, 1, 65535),
    dbPoolMax: integer("DB_POOL_MAX", 5, 1, 50),
    maxJobUrls: integer("MAX_JOB_URLS", 10000, 1, 50000),
    maxRetries: integer("MAX_RETRIES", 3, 1, 10),
    requestTimeoutMs: integer("REQUEST_TIMEOUT_MS", 6000, 1000, 30000),
    maxPagesPerSite: integer("MAX_PAGES_PER_SITE", 8, 1, 20),
    leaseSeconds: integer("TASK_LEASE_SECONDS", 300, 30, 900),
    dispatchBatch: integer("DISPATCH_BATCH", 10, 1, 100),
    scrapeConcurrency: integer("SCRAPE_CONCURRENCY", 10, 1, 30),
    domainConcurrency: integer("DOMAIN_CONCURRENCY", 1, 1, 10),
    domainPaceMs: integer("DOMAIN_PACE_MS", 2000, 0, 60000),
    aiConcurrency: integer("AI_CONCURRENCY", 3, 1, 20),
    geminiRequestConcurrency: integer("GEMINI_REQUEST_CONCURRENCY", 5, 1, 20),
    aiBatchMaxInputTokens: integer("AI_BATCH_MAX_INPUT_TOKENS", 8000, 1000, 8000),
    aiBatchMaxOutputTokens: integer("AI_BATCH_MAX_OUTPUT_TOKENS", 8000, 1600, 12000),
    evidenceRanking: process.env.EVIDENCE_PAGE_RANKING === "true",
    siteHardTimeoutMs: integer("SITE_HARD_TIMEOUT_MS", 0, 0, 120000),
    subpageConcurrency: integer("MAX_SUBPAGE_CONCURRENCY", 4, 1, 4),
    pythonFallbackConcurrency: integer("PYTHON_FALLBACK_CONCURRENCY", 2, 1, 10),
    classificationBacklogHigh: integer("CLASSIFICATION_BACKLOG_HIGH", 0, 0, 50000),
    aiBatchSize: integer("AI_BATCH_SIZE", 5, 1, 10),
    aiBatchWindowMs: integer("AI_BATCH_WINDOW_MS", 150, 0, 2000),
    aiGlobalRpm,
    geminiRpm: geminiRpm(),
    providerRpm: integer("PROVIDER_RPM", 30, 1, 100000),
    providerTpm: integer("PROVIDER_TPM", 30000, 100, 10000000),
    aiDeadlineMs: integer("AI_DEADLINE_MS", 30000, 1000, 300000),
  };
}

export type AppConfig = ReturnType<typeof config>;
