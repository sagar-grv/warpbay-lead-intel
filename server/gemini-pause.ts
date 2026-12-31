import { DEFAULT_GEMINI_MODEL } from "../src/lib/gemini-gateway";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { decryptLlmConfig } from "./credentials";
import { geminiActionRequired, GeminiRequestError, type GeminiErrorCategory } from "../src/lib/gemini-errors";

export function geminiScope(key: string, model: string): string {
  return createHash("sha256").update(key).update("\0").update(model).digest("hex");
}

export function geminiConfig(provider: string, encrypted: string | null) {
  if (provider !== "auto" && provider !== "gemini") return null;
  const settings = decryptLlmConfig(encrypted);
  const override = settings.geminiApiKey?.trim();
  const key = override || process.env.GEMINI_API_KEY?.trim();
  const model = settings.geminiModel?.trim() || process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
  return key ? { key, model, source: override ? "job" : "backend", scope: geminiScope(key, model) } : null;
}

export function geminiJobScope(provider: string, encrypted: string | null): string | null {
  if (provider !== "gemini" && provider !== "auto") return null;
  const target = geminiConfig(provider, encrypted);
  if (target) return target.scope;
  return geminiScope("", "missing-key");
}

export async function refreshGeminiScopes(db: Pool) {
  const { rows } = await db.query<{ id: string; provider: string; llm_config_encrypted: string | null; gemini_scope: string | null }>(
    "SELECT id,provider,llm_config_encrypted,gemini_scope FROM jobs WHERE status='running'");
  for (const job of rows) {
    let scope: string | null = null;
    try { scope = geminiJobScope(job.provider, job.llm_config_encrypted); }
    catch { /* Worker handles unreadable job credentials. */ }
    if (scope !== job.gemini_scope) await db.query("UPDATE jobs SET gemini_scope=$2 WHERE id=$1", [job.id, scope]);
  }
}

export interface GeminiPermit { scope: string; probe: string | null; recovering?: boolean }

export async function enterGemini(db: Pool, scope: string): Promise<GeminiPermit> {
  const current = await db.query<{ category: GeminiErrorCategory | "RECOVERING" }>("SELECT category FROM gemini_provider_state WHERE scope=$1", [scope]);
  if (!current.rowCount) return { scope, probe: null };
  const probe = randomUUID();
  const acquired = await db.query(
    `UPDATE gemini_provider_state SET probe_id=$2,probe_until=now()+interval '60 seconds'
     WHERE scope=$1 AND category=$3 AND retry_at<=now() AND (probe_until IS NULL OR probe_until<=now())`, [scope, probe, current.rows[0].category]);
  if (acquired.rowCount) return { scope, probe, recovering: current.rows[0].category === "RECOVERING" };
  const savedCategory = current.rows[0].category;
  const category = savedCategory === "RECOVERING" ? "PROVIDER_UNAVAILABLE" : savedCategory;
  throw new GeminiRequestError(0, 0, category, false, category);
}

export async function settleGemini(db: Pool, permit: GeminiPermit, error?: GeminiRequestError) {
  if (!error || error.category === "INVALID_MODEL_OUTPUT") {
    if (permit.probe && permit.recovering) {
      await db.query("DELETE FROM gemini_provider_state WHERE scope=$1 AND probe_id=$2", [permit.scope, permit.probe]);
    } else if (permit.probe) {
      await db.query("UPDATE gemini_provider_state SET category='RECOVERING', retry_at=now()+interval '2 seconds', probe_id=NULL, probe_until=NULL, updated_at=now() WHERE scope=$1 AND probe_id=$2",
        [permit.scope, permit.probe]);
    }
    return;
  }
  if (!error.attempted) return;
  console.info(JSON.stringify({ event: "gemini_provider_error", category: error.category, httpStatus: error.status || null,
    retryAfterMs: error.retryAfterMs, metadata: error.metadata }));
  const action = geminiActionRequired(error.category);
  // An explicit provider daily limit resets at midnight Pacific. The database
  // calculates that boundary in the named timezone so DST is handled.
  await db.query(
    `INSERT INTO gemini_provider_state(scope,category,retry_at)
     SELECT $1,$2,CASE WHEN $3::boolean THEN NULL ELSE greatest(
       now()+($4::double precision*interval '1 millisecond'),
       CASE WHEN $2='DAILY_QUOTA_EXHAUSTED' THEN
         (date_trunc('day',now() AT TIME ZONE 'America/Los_Angeles')+interval '1 day') AT TIME ZONE 'America/Los_Angeles'
         ELSE now()+interval '10 seconds' END) END
     ON CONFLICT(scope) DO UPDATE SET category=excluded.category,failures=gemini_provider_state.failures+1,
       retry_at=CASE WHEN excluded.retry_at IS NULL THEN NULL ELSE greatest(excluded.retry_at,
         gemini_provider_state.retry_at,now()+least(300,10*power(2,least(5,gemini_provider_state.failures)))*interval '1 second'
         +random()*interval '4 seconds') END,
       probe_id=NULL,probe_until=NULL,updated_at=now()
     WHERE ($5::uuid IS NOT NULL AND gemini_provider_state.probe_id=$5)
        OR ($5::uuid IS NULL AND gemini_provider_state.probe_id IS NULL AND gemini_provider_state.retry_at IS NOT NULL)`,
    [permit.scope, error.category, action, Math.min(error.retryAfterMs, 7 * 86_400_000) + Math.floor(Math.random() * 4000), permit.probe]);
}
