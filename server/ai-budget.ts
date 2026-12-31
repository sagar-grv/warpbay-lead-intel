import type { Pool } from "pg";
import { ProviderBudgetError } from "../src/lib/llm-fallback";
import type { AppConfig } from "./config";
import { transaction } from "./db";
import { countPerformance, observeDuration } from "./performance";

export function estimateProviderReservationTokens(provider: string, prompt: string, outputTokenBudget = 2000): number {
  const inputEstimate = Math.ceil(prompt.length / 4);
  // Gemini's published TPM limit counts input tokens. Keep output headroom in
  // request generation without charging it against the input-token window.
  return provider === "gemini" ? inputEstimate : inputEstimate + outputTokenBudget;
}

/** Reserve a slot immediately before an outbound model request, including retries. */
export async function reserveAiRequest(db: Pool, cfg: AppConfig, provider: string, prompt: string, outputTokenBudget?: number): Promise<number> {
  try {
    if (provider === "gemini") return Math.ceil(prompt.length / 4);
    const inputEstimate = Math.ceil(prompt.length / 4);
    const tokens = estimateProviderReservationTokens(provider, prompt, outputTokenBudget ?? Math.max(512, Number(process.env.AI_MAX_OUTPUT_TOKENS || 2000)));
    const tpm = cfg.providerTpm;
    if (tokens > tpm) throw new ProviderBudgetError("Request exceeds shared provider token budget", 300_000);
    await transaction(db, async (client) => {
      // All workers take the same lock before checking the sliding global window.
      const lockStarted = Date.now();
      await client.query("SELECT pg_advisory_xact_lock(72849232)");
      observeDuration("aiLockMs", Date.now() - lockStarted);
      const cooldown = await client.query<{ wait_ms: number }>(
        "SELECT ceil(extract(epoch FROM (cooldown_until-clock_timestamp()))*1000)::int AS wait_ms FROM provider_cooldowns WHERE provider=$1 AND cooldown_until>clock_timestamp()",
        [provider]
      );
      if (cooldown.rowCount) throw new ProviderBudgetError(`Shared ${provider} cooldown active`, Math.max(1, cooldown.rows[0].wait_ms));

      const { rows: [clock] } = await client.query<{ db_now: Date }>("SELECT clock_timestamp() AS db_now");
      const windowEnd = clock.db_now;
      const count = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM ai_request_reservations
         WHERE requested_at>$1::timestamptz-interval '60 seconds' AND requested_at<=$1 AND provider<>'gemini'`, [windowEnd]
      );
      if (Number(count.rows[0].count) >= cfg.aiGlobalRpm) {
        const oldest = await client.query<{ first: Date }>(
          "SELECT min(requested_at) AS first FROM ai_request_reservations WHERE requested_at>$1::timestamptz-interval '60 seconds' AND requested_at<=$1 AND provider<>'gemini'", [windowEnd]);
        throw new ProviderBudgetError("Shared AI request budget exhausted", oldest.rows[0]?.first
          ? Math.max(1, oldest.rows[0].first.getTime() + 60_000 - windowEnd.getTime()) : 60_000);
      }
      const allowed = await client.query(
        `INSERT INTO provider_budget_windows(provider,window_start,requests_used,tokens_reserved)
         VALUES($1,date_trunc('minute',$5::timestamptz),1,$2)
         ON CONFLICT(provider,window_start) DO UPDATE SET
           requests_used=provider_budget_windows.requests_used+1,
           tokens_reserved=provider_budget_windows.tokens_reserved+excluded.tokens_reserved
         WHERE provider_budget_windows.requests_used<$3
           AND provider_budget_windows.tokens_reserved+excluded.tokens_reserved<=$4
         RETURNING provider`,
        [provider, tokens, cfg.providerRpm,
          cfg.providerTpm, windowEnd]
      );
      if (!allowed.rowCount) throw new ProviderBudgetError(`Shared ${provider} provider budget exhausted`, 60_000 - (windowEnd.getTime() % 60_000));
      await client.query("INSERT INTO ai_request_reservations(provider,requested_at) VALUES($1,coalesce($2,clock_timestamp()))", [provider, windowEnd]);
    });
    return inputEstimate;
  } catch (error) {
    countPerformance("budgetDenied");
    console.warn(JSON.stringify({ event: "ai_budget_denied", provider,
      reason: error instanceof ProviderBudgetError ? error.message : "budget_check_unavailable" }));
    if (error instanceof ProviderBudgetError) throw error;
    throw new ProviderBudgetError("Shared AI budget check unavailable");
  }
}
