import { GeminiRequestError } from "./gemini-errors";
import type { LLMConfig } from "./types";

export type ConcreteProvider = "groq" | "gemini" | "nvidia" | "openrouter";

export interface ModelTarget {
  provider: ConcreteProvider;
  model: string;
  apiKey: string;
}

export interface FallbackResult<T> {
  value: T;
  provider: ConcreteProvider;
  model: string;
  attempts: number;
  fallbackFrom?: string;
}

export class ProviderBudgetError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs = 0) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

export const MODEL_POOLS: Record<ConcreteProvider, string[]> = {
  groq: ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b"],
  gemini: ["gemini-flash-lite-latest", "gemini-3.1-flash-lite"],
  nvidia: [
    "meta/llama-3.1-8b-instruct",
    "meta/llama-3.1-70b-instruct",
    "nvidia/llama-3.1-nemotron-70b-instruct",
  ],
  openrouter: [
    "meta-llama/llama-3.3-70b-instruct:free",
    "google/gemma-3-12b-it:free",
    "qwen/qwen-2.5-72b-instruct:free",
  ],
};

// In-memory cooldown maps (reset per server cold start)
const modelCooldownUntil = new Map<string, number>();
const providerCooldownUntil = new Map<ConcreteProvider, number>();

export function clearModelCooldowns(): void {
  modelCooldownUntil.clear();
  providerCooldownUntil.clear();
}

export function classifyFailureKind(rawMessage: string): string {
  const m = rawMessage.toLowerCase();
  if (m.includes("429") || m.includes("rate limit")) return "429";
  if (m.includes("model-404") || m.includes("404") || m.includes("410") || m.includes("not found")) return "model-404";
  if (m.includes("401") || m.includes("403") || m.includes("unauthorized") || m.includes("invalid api key")) {
    return "auth";
  }
  if (m.includes("abort") || m.includes("timeout") || m.includes("timed out")) return "timeout";
  if (m.includes("no json") || m.includes("unexpected token") || m.includes("zod")) return "bad-json";
  const codeMatch = m.match(/http\s*(\d{3})/);
  if (codeMatch) return codeMatch[1];
  return rawMessage.slice(0, 24).trim() || "error";
}

function getCooldownMs(kind: string): { scope: "provider" | "model"; ms: number } {
  if (kind === "auth") return { scope: "provider", ms: 5 * 60 * 1000 };
  if (kind === "model-404" || kind === "404") return { scope: "model", ms: 10 * 60 * 1000 };
  if (kind === "429") return { scope: "model", ms: 30 * 1000 };
  return { scope: "model", ms: 15 * 1000 };
}

function modelKey(target: Pick<ModelTarget, "provider" | "model">): string {
  return `${target.provider}:${target.model}`;
}

function getEffectiveCooldownUntil(target: Pick<ModelTarget, "provider" | "model">): number {
  return Math.max(
    providerCooldownUntil.get(target.provider) ?? 0,
    modelCooldownUntil.get(modelKey(target)) ?? 0
  );
}

function recordFailure(target: ModelTarget, rawMessage: string): string {
  const kind = classifyFailureKind(rawMessage);
  const { scope, ms } = getCooldownMs(kind);
  const until = Date.now() + ms;
  if (scope === "provider") {
    providerCooldownUntil.set(target.provider, until);
  } else {
    modelCooldownUntil.set(modelKey(target), until);
  }
  return kind;
}

/**
 * Builds an ordered list of { provider, model, apiKey } targets.
 * Even when a user picks a specific preferred provider, all other configured
 * providers are appended behind it so failures automatically fall back.
 */
export function buildFallbackPlan(
  config: Partial<LLMConfig>,
  env: Record<string, string | undefined> = process.env,
  preferredOrder?: ConcreteProvider[],
  allowServerEnv = true
): ModelTarget[] {
  const safeEnv = allowServerEnv ? env : {};
  const keys: Record<ConcreteProvider, string> = {
    groq: config.groqApiKey?.trim() || safeEnv.GROQ_API_KEY?.trim() || "",
    gemini: config.geminiApiKey?.trim() || safeEnv.GEMINI_API_KEY?.trim() || "",
    nvidia: config.nvidiaApiKey?.trim() || safeEnv.NVIDIA_API_KEY?.trim() || "",
    openrouter: config.openrouterApiKey?.trim() || safeEnv.OPENROUTER_API_KEY?.trim() || "",
  };

  const customModels: Record<ConcreteProvider, string | undefined> = {
    groq: config.groqModel?.trim() || safeEnv.GROQ_MODEL?.trim(),
    gemini: config.geminiModel?.trim() || safeEnv.GEMINI_MODEL?.trim(),
    nvidia: config.nvidiaModel?.trim() || safeEnv.NVIDIA_MODEL?.trim(),
    openrouter: config.openrouterModel?.trim() || safeEnv.OPENROUTER_MODEL?.trim(),
  };

  const baseOrder: ConcreteProvider[] = ["groq", "gemini", "nvidia", "openrouter"];
  const orderedProviders: ConcreteProvider[] = [];
  const seed =
    preferredOrder && preferredOrder.length > 0
      ? preferredOrder
      : config.provider && config.provider !== "auto" && config.provider !== "heuristic"
      ? [config.provider]
      : [];

  for (const p of [...seed, ...baseOrder]) {
    if (!orderedProviders.includes(p)) orderedProviders.push(p);
  }

  const targets: ModelTarget[] = [];
  for (const provider of orderedProviders) {
    const apiKey = keys[provider];
    if (!apiKey) continue;
    const pool = [customModels[provider], ...MODEL_POOLS[provider]].filter(
      (m): m is string => Boolean(m && m.trim())
    );
    const uniqueModels = Array.from(new Set(pool));
    for (const model of uniqueModels) {
      targets.push({ provider, model, apiKey });
    }
  }

  return targets;
}

/**
 * Executes an LLM call across ordered targets with automatic per-model and
 * per-provider cooldowns. If every target is currently cooling down, retries
 * in soonest-expiry order so the system can recover gracefully.
 */
export async function runWithModelFallback<T>(
  targets: ModelTarget[],
  invoke: (target: ModelTarget) => Promise<T>,
  hooks: {
    beforeAttempt?: (target: ModelTarget) => Promise<void>;
    afterAttempt?: (target: ModelTarget, result: { ok: boolean; latencyMs: number; error?: string; status?: number; geminiError?: GeminiRequestError; value?: T }) => Promise<void>;
  } = {}
): Promise<FallbackResult<T>> {
  if (targets.length === 0) {
    throw new Error("no key");
  }

  const now = Date.now();
  const active = targets.filter((t) => getEffectiveCooldownUntil(t) <= now);
  const bypassCooldown = active.length === 0;
  const candidates = bypassCooldown
    ? [...targets].sort((a, b) => getEffectiveCooldownUntil(a) - getEffectiveCooldownUntil(b))
    : active;

  let attempts = 0;
  let firstFailure: string | undefined;
  let lastError: Error | null = null;
  let geminiFailure: GeminiRequestError | undefined;
  const failedReasons: string[] = [];
  const failedProvidersInRun = new Set<ConcreteProvider>();
  let capacityBlocked: ProviderBudgetError | undefined;

  for (const target of candidates) {
    if (failedProvidersInRun.has(target.provider)) continue;
    if (!bypassCooldown && attempts > 0 && getEffectiveCooldownUntil(target) > Date.now()) {
      continue;
    }

    attempts++;
    const started = Date.now();
    try {
      await hooks.beforeAttempt?.(target);
      const value = await invoke(target);
      await hooks.afterAttempt?.(target, { ok: true, latencyMs: Date.now() - started, value }).catch(() => {});
      return {
        value,
        provider: target.provider,
        model: target.model,
        attempts,
        fallbackFrom: attempts > 1 ? firstFailure : undefined,
      };
    } catch (err) {
      if (err instanceof ProviderBudgetError) {
        if (!capacityBlocked || err.retryAfterMs < capacityBlocked.retryAfterMs) capacityBlocked = err;
        failedProvidersInRun.add(target.provider);
        continue;
      }
      if (err instanceof GeminiRequestError) {
        geminiFailure = err;
        failedProvidersInRun.add(target.provider);
        if (err.attempted) await hooks.afterAttempt?.(target, { ok: false, latencyMs: Date.now() - started,
          error: err.message, status: err.status, geminiError: err }).catch(() => {});
        firstFailure ??= "gemini provider response";
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      await hooks.afterAttempt?.(target, { ok: false, latencyMs: Date.now() - started, error: msg }).catch(() => {});
      const kind = recordFailure(target, msg);
      if (kind === "auth") {
        failedProvidersInRun.add(target.provider);
      }
      const label = `${target.provider}:${target.model} (${kind})`;
      failedReasons.push(label);
      if (!firstFailure) {
        firstFailure = label;
      }
      lastError = err instanceof Error ? err : new Error(msg);
    }
  }

  if (geminiFailure) throw geminiFailure;
  if (failedReasons.length > 0) {
    if (capacityBlocked) throw capacityBlocked;
    const summaryErr = new Error(`All LLM targets failed: ${failedReasons.slice(0, 4).join(" -> ")}`);
    throw summaryErr;
  }
  if (capacityBlocked) throw capacityBlocked;
  throw lastError ?? new Error(firstFailure || "All models failed");
}
