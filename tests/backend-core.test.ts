import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import type { Pool } from "pg";
import { decryptLlmConfig, encryptLlmConfig } from "../server/credentials";
import { geminiConfig } from "../server/gemini-pause";
import { config } from "../server/config";
import { estimateProviderReservationTokens, reserveAiRequest } from "../server/ai-budget";
import type { AppConfig } from "../server/config";
import { isPrivateOrReservedIp, resolveSafePublicUrl } from "@/lib/url-safety";
import { geminiScreeningTarget } from "@/lib/gemini-classification";

test("BYOK values are encrypted and authenticated", () => {
  const previous = process.env.JOB_CREDENTIAL_KEY;
  process.env.JOB_CREDENTIAL_KEY = randomBytes(32).toString("base64");
  try {
    const ciphertext = encryptLlmConfig({
      groqApiKey: "test-api-key",
      groqModel: "test-model",
    });
    assert.ok(ciphertext);
    assert.equal(ciphertext.includes("test-api-key"), false);
    assert.equal(decryptLlmConfig(ciphertext).groqApiKey, "test-api-key");
    const damaged = Buffer.from(ciphertext, "base64");
    damaged[damaged.length - 1] ^= 1;
    assert.throws(() => decryptLlmConfig(damaged.toString("base64")));
  } finally {
    if (previous === undefined) delete process.env.JOB_CREDENTIAL_KEY;
    else process.env.JOB_CREDENTIAL_KEY = previous;
  }
});

test("Gemini screening and quota state use the job key before the environment key", (t) => {
  const names = ["JOB_CREDENTIAL_KEY", "GEMINI_API_KEY"] as const;
  const previous = names.map((name) => process.env[name]);
  t.after(() => {
    names.forEach((name, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  });
  process.env.JOB_CREDENTIAL_KEY = randomBytes(32).toString("base64");
  process.env.GEMINI_API_KEY = "fixture-server-key";

  const provider = "gemini" as const;
  const geminiModel = "fixture-model";
  const configured = encryptLlmConfig({ geminiApiKey: " fixture-settings-key ", geminiModel });
  const blank = encryptLlmConfig({ geminiApiKey: "   ", geminiModel });
  const jobTarget = geminiConfig(provider, configured);
  const serverTarget = geminiConfig(provider, blank);

  assert.equal(jobTarget?.source, "job");
  assert.equal(jobTarget.key, "fixture-settings-key");
  assert.equal(serverTarget?.source, "backend");
  assert.equal(serverTarget.key, "fixture-server-key");
  assert.notEqual(jobTarget.scope, serverTarget.scope);
  for (const [encrypted, expected] of [[configured, jobTarget], [blank, serverTarget]] as const) {
    const target = geminiScreeningTarget({ ...decryptLlmConfig(encrypted), provider }, process.env);
    assert.deepEqual(target, { provider, apiKey: expected.key, model: expected.model });
  }
});

test("Non-Gemini reservation includes output headroom", () => {
  const prompt = "x".repeat(4000);
  assert.equal(estimateProviderReservationTokens("groq", prompt, 4000), 5000);
});

test("Gemini bypasses shared reservations and independent provider limits remain", async () => {
  const providerLimits: number[] = [];
  const tokenLimits: number[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM provider_cooldowns")) return { rowCount: 0, rows: [] };
      if (sql.includes("count(*)::text AS count")) return { rowCount: 1, rows: [{ count: "0" }] };
      if (sql.includes("SELECT clock_timestamp() AS db_now")) return { rowCount: 1, rows: [{ db_now: new Date() }] };
      if (sql.includes("INSERT INTO provider_budget_windows")) {
        providerLimits.push(Number(params?.[2]));
        tokenLimits.push(Number(params?.[3]));
      }
      return { rowCount: 1, rows: [] };
    },
    release: () => {},
  };
  const db = { connect: async () => client } as unknown as Pool;
  const cfg = { aiGlobalRpm: 100, providerRpm: 30, providerTpm: 30000 } as AppConfig;
  await reserveAiRequest(db, cfg, "gemini", "Short prompt");
  await reserveAiRequest(db, cfg, "groq", "Short prompt");
  assert.deepEqual(providerLimits, [30]);
  assert.deepEqual(tokenLimits, [30000]);
});

test("Gemini configuration ignores obsolete environment values", () => {
  const names = ["DATABASE_URL", "BACKEND_API_SECRET", "GEMINI_API_KEY", "GEMINI_RPM", "GEMINI_RPM_LIMIT",
    "GEMINI_VERIFIED_RPM", "GEMINI_VERIFIED_TPM", "GEMINI_TPM", "AI_GLOBAL_RPM"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    process.env.DATABASE_URL = "postgres://example:example@localhost:5432/example";
    process.env.BACKEND_API_SECRET = "x".repeat(32);
    process.env.GEMINI_API_KEY = "test-key";
    for (const name of names.slice(3)) delete process.env[name];
    assert.equal(config().geminiRequestConcurrency, 5);
    for (const name of names.slice(4, 8)) process.env[name] = "0";
    process.env.AI_GLOBAL_RPM = "15";
    assert.equal(config().geminiRequestConcurrency, 5);
    assert.equal(config().aiGlobalRpm, 15);
    assert.equal(config().geminiRpm, 15);
    process.env.GEMINI_RPM = "4000";
    assert.equal(config().geminiRpm, 4000);
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

test("screening delivery requires explicit complete Cloud Tasks configuration", () => {
  const names = ["DATABASE_URL", "BACKEND_API_SECRET", "APP_ENV", "SERVICE_ROLE", "QUEUE_MODE",
    "GCP_SCRAPE_WORKER_URL", "GCP_CLASSIFICATION_WORKER_URL", "GCP_TASKS_SERVICE_ACCOUNT_EMAIL",
    "GCP_TASKS_OIDC_AUDIENCE", "GCP_PROJECT_ID", "GOOGLE_TASK_BASE64"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    process.env.DATABASE_URL = "postgres://example:example@localhost:5432/example";
    process.env.BACKEND_API_SECRET = "x".repeat(32);
    process.env.APP_ENV = "production";
    process.env.SERVICE_ROLE = "invalid";
    process.env.QUEUE_MODE = "cloud";
    for (const name of names.slice(5)) delete process.env[name];
    assert.throws(() => config(), /QUEUE_MODE=cloud requires/);
    process.env.GCP_SCRAPE_WORKER_URL = "https://example.com";
    process.env.GCP_CLASSIFICATION_WORKER_URL = "https://example.com";
    process.env.GCP_TASKS_SERVICE_ACCOUNT_EMAIL = "tasks@example.iam.gserviceaccount.com";
    process.env.GCP_TASKS_OIDC_AUDIENCE = "https://example.com";
    process.env.GCP_PROJECT_ID = "example";
    assert.equal(config().queueMode, "cloud");
    process.env.GCP_SCRAPE_WORKER_URL = "http://localhost:8080";
    assert.throws(() => config(), /QUEUE_MODE=cloud requires/);
    process.env.QUEUE_MODE = "local";
    assert.equal(config().queueMode, "local");
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

test("validated DNS address rejects a mixed public/private answer", async () => {
  const publicOnly = await resolveSafePublicUrl(
    "https://example.com/",
    async () => [{ address: "93.184.215.14" }]
  );
  assert.equal(publicOnly.address, "93.184.215.14");
  assert.equal(publicOnly.family, 4);
  await assert.rejects(
    resolveSafePublicUrl("https://example.com/", async () => [
      { address: "93.184.215.14" },
      { address: "127.0.0.1" },
    ]),
    /Blocked private/
  );
  await assert.rejects(
    resolveSafePublicUrl("http://metadata.google.internal/", async () => [
      { address: "93.184.215.14" },
    ]),
    /Blocked private/
  );
  assert.equal(isPrivateOrReservedIp("::ffff:7f00:1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:5db8:d80e"), false);
});

