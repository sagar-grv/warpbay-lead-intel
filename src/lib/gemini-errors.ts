import { createHash } from "node:crypto";

export type GeminiErrorCategory =
  | "TEMPORARY_RATE_LIMIT" | "TEMPORARY_TOKEN_LIMIT" | "DAILY_QUOTA_EXHAUSTED"
  | "QUOTA_UNAVAILABLE" | "BILLING_OR_SPEND_LIMIT" | "UNKNOWN_CAPACITY_LIMIT"
  | "LOCAL_RATE_LIMIT" | "PROVIDER_UNAVAILABLE" | "INVALID_CREDENTIAL" | "PERMISSION_DENIED"
  | "UNSUPPORTED_MODEL" | "INVALID_REQUEST" | "NETWORK_ERROR" | "TIMEOUT" | "INVALID_MODEL_OUTPUT";

export const geminiActionRequired = (category: GeminiErrorCategory) => [
  "QUOTA_UNAVAILABLE", "BILLING_OR_SPEND_LIMIT", "INVALID_CREDENTIAL", "PERMISSION_DENIED", "UNSUPPORTED_MODEL", "INVALID_REQUEST",
].includes(category);

export interface GeminiErrorMetadata {
  code: number | null;
  status: string | null;
  violations: Array<{ window: "day" | "minute" | "unknown"; dimension: "tokens" | "requests"; quotaValue: number | null; modelScoped: boolean }>;
}

export class GeminiRequestError extends Error {
  readonly status: number;
  readonly retryAfterMs: number;
  readonly retryable: boolean;
  readonly attempted: boolean;
  readonly detail: string;

  readonly category: GeminiErrorCategory;
  readonly metadata?: GeminiErrorMetadata;
  constructor(status: number, retryAfterMs = 0, detail = "", attempted = true,
    category: GeminiErrorCategory = status ? "PROVIDER_UNAVAILABLE" : "NETWORK_ERROR",
    metadata?: GeminiErrorMetadata) {
    super(`Gemini ${status ? `HTTP ${status}` : "request interrupted"}${detail ? `: ${detail}` : ""}`);
    this.status = status;
    this.category = category;
    this.metadata = metadata;
    this.detail = detail;
    this.retryAfterMs = retryAfterMs;
    this.retryable = !geminiActionRequired(category) && category !== "DAILY_QUOTA_EXHAUSTED";
    this.attempted = attempted;
  }
}

function headerDelay(value: string | null): number {
  if (!value) return 0;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, Math.ceil(ms)) : 0;
}

export async function geminiResponseError(response: Response): Promise<GeminiRequestError> {
  const data = await response.json().catch(() => null);
  const details = Array.isArray(data?.error?.details) ? data.error.details : [];
  let retryMs = headerDelay(response.headers.get("retry-after"));
  const quotas = new Set<GeminiErrorCategory>();
  let reason = "";
  const providerStatus = data?.error?.status;
  const metadata: GeminiErrorMetadata = {
    code: Number.isSafeInteger(data?.error?.code) ? data.error.code : null,
    status: typeof providerStatus === "string" && /^[A-Z_]{1,40}$/.test(providerStatus) ? providerStatus : null,
    violations: [],
  };
  for (const detail of details) {
    if (detail?.["@type"] === "type.googleapis.com/google.rpc.RetryInfo" &&
        typeof detail.retryDelay === "string" && /^\d+(?:\.\d+)?s$/.test(detail.retryDelay)) {
      retryMs = Math.max(retryMs, Math.ceil(Number(detail.retryDelay.slice(0, -1)) * 1000));
    }
    if (detail?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo") {
      if (typeof detail.reason === "string") reason = detail.reason;
    }
    if (detail?.["@type"] !== "type.googleapis.com/google.rpc.QuotaFailure" || !Array.isArray(detail.violations)) continue;
    for (const violation of detail.violations) {
      const id = typeof violation?.quotaId === "string" ? violation.quotaId : "";
      const metric = typeof violation?.quotaMetric === "string" ? violation.quotaMetric : "";
      const value = violation?.quotaValue;
      const numeric = typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)) ? Number(value) : null;
      const day = /per_?day|daily/i.test(id);
      const minute = /per_?(?:minute|second)/i.test(id);
      const tokens = /token/i.test(id + metric);
      if (metadata.violations.length < 8) metadata.violations.push({ window: day ? "day" : minute ? "minute" : "unknown",
        dimension: tokens ? "tokens" : "requests", quotaValue: Number.isSafeInteger(numeric) ? numeric : null,
        modelScoped: typeof violation?.quotaDimensions?.model === "string" });
      if (numeric === 0) quotas.add("QUOTA_UNAVAILABLE");
      else if (numeric !== null && numeric > 0 && day) quotas.add("DAILY_QUOTA_EXHAUSTED");
      else if (minute) quotas.add(tokens ? "TEMPORARY_TOKEN_LIMIT" : "TEMPORARY_RATE_LIMIT");
      else quotas.add("UNKNOWN_CAPACITY_LIMIT");
    }
  }
  const status = response.status;
  let category: GeminiErrorCategory;
  if (status === 402 || ["BILLING_DISABLED","BILLING_NOT_ACTIVE","SPEND_LIMIT_EXCEEDED","CREDIT_BALANCE_EXHAUSTED"].includes(reason)) category = "BILLING_OR_SPEND_LIMIT";
  else if (status === 429) category = quotas.size === 1 ? [...quotas][0] : "UNKNOWN_CAPACITY_LIMIT";
  else if (status === 401 || ["API_KEY_INVALID","API_KEY_EXPIRED"].includes(reason)) category = "INVALID_CREDENTIAL";
  else if (status === 403) category = "PERMISSION_DENIED";
  else if (status === 404) category = "UNSUPPORTED_MODEL";
  else if (status === 408) category = "TIMEOUT";
  else if (status >= 500) category = "PROVIDER_UNAVAILABLE";
  else category = "INVALID_REQUEST";
  return new GeminiRequestError(status, retryMs, category, true, category, metadata);
}

// Process-local suppression based on actual provider responses. The stored
// identity contains neither the raw key nor the provider response body.
const cooldowns = new Map<string, { until: number; error: GeminiRequestError }>();

function identity(apiKey: string, model: string): string {
  return createHash("sha256").update(apiKey).update("\0").update(model).digest("hex");
}

export function checkGeminiCooldown(apiKey: string, model: string): void {
  const key = identity(apiKey, model);
  const cooldown = cooldowns.get(key);
  if (!cooldown) return;
  const remainder = cooldown.until - Date.now();
  if (remainder <= 0) { cooldowns.delete(key); return; }
  if (!cooldown.error.retryable) throw cooldown.error;
  throw new GeminiRequestError(cooldown.error.status, remainder, "provider cooldown", false, cooldown.error.category);
}

export function rememberGeminiError(apiKey: string, model: string, error: GeminiRequestError): void {
  if (error.retryable && error.status !== 429 && error.status !== 503) return;
  const key = identity(apiKey, model);
  if (!cooldowns.has(key) && cooldowns.size >= 256) {
    const oldest = cooldowns.keys().next().value;
    if (oldest !== undefined) cooldowns.delete(oldest);
  }
  const duration = Math.max(error.retryAfterMs, error.retryable ? 5000 : 60_000);
  cooldowns.set(key, { until: Math.max(cooldowns.get(key)?.until ?? 0, Date.now() + duration),
    error: new GeminiRequestError(error.status, error.retryAfterMs,
      error.retryable ? "provider cooldown" : error.detail, false, error.category) });
}
