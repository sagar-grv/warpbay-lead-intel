import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { reserveAiRequest } from "../server/ai-budget";
import type { AppConfig } from "../server/config";
import { checkGeminiCooldown, geminiResponseError, GeminiRequestError, rememberGeminiError } from "@/lib/gemini-errors";

test("Gemini reservation compatibility path needs no database or quota settings", async () => {
  const db = { connect: async () => assert.fail("Gemini must not reserve a slot") } as unknown as Pool;
  assert.equal(await reserveAiRequest(db, {} as AppConfig, "gemini", "12345678"), 2);
});

test("Gemini rate limits use the longer response hint and isolate credential cooldowns", async () => {
  const response = Response.json({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "19.5s" }] } }, { status: 429, headers: { "Retry-After": "6" } });
  const error = await geminiResponseError(response);
  assert.equal(error.retryAfterMs, 19500);
  rememberGeminiError("synthetic-key", "synthetic-model", error);
  assert.throws(() => checkGeminiCooldown("synthetic-key", "synthetic-model"),
    (e: unknown) => e instanceof GeminiRequestError && !e.attempted && e.retryable && e.retryAfterMs >= 19_000);
  assert.doesNotThrow(() => checkGeminiCooldown("different-key", "synthetic-model"));
});

test("structured Gemini quota violations distinguish allocation, dimension and ambiguity", async () => {
  const cases = [
    [[{quotaId:"GenerateRequestsPerMinute"}], "TEMPORARY_RATE_LIMIT"],
    [[{quotaId:"GenerateTokensPerMinute"}], "TEMPORARY_TOKEN_LIMIT"],
    [[{quotaId:"GenerateRequestsPerDay",quotaValue:"250"}], "DAILY_QUOTA_EXHAUSTED"],
    [[{quotaId:"GenerateRequestsPerDay",quotaValue:"0"}], "QUOTA_UNAVAILABLE"],
    [[{quotaId:"GenerateRequestsPerMinute"},{quotaId:"GenerateRequestsPerDay",quotaValue:"250"}], "UNKNOWN_CAPACITY_LIMIT"],
    [[], "UNKNOWN_CAPACITY_LIMIT"],
  ] as const;
  for (const [violations, expected] of cases) {
    const response = Response.json({ error: { message: "See quotas per day.", details: [
      { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations }
    ] } }, { status: 429 });
    assert.equal((await geminiResponseError(response)).category, expected);
  }
});

test("Gemini distinguishes invalid credentials, unsupported model and provider outage", async () => {
  for (const [status, category] of [[401,"INVALID_CREDENTIAL"],[403,"PERMISSION_DENIED"],[404,"UNSUPPORTED_MODEL"],[503,"PROVIDER_UNAVAILABLE"]] as const) {
    const error = await geminiResponseError(Response.json({ error: { message: "sensitive provider text" } }, { status }));
    assert.equal(error.category, category);
    assert.doesNotMatch(error.message, /sensitive provider text/);
  }
});
