import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  buildFallbackPlan,
  clearModelCooldowns,
  classifyFailureKind,
  runWithModelFallback,
} from "@/lib/llm-fallback";

describe("llm-fallback system", () => {
  beforeEach(() => {
    clearModelCooldowns();
  });

  it("places preferred provider first while keeping other configured providers as fallbacks", () => {
    const plan = buildFallbackPlan(
      {
        provider: "groq",
        groqApiKey: "gsk_test",
        groqModel: "openai/gpt-oss-120b",
        geminiApiKey: "AIza_test",
        nvidiaApiKey: "nvapi_test",
      },
      {}
    );

    assert.equal(plan[0].provider, "groq");
    assert.equal(plan[0].model, "openai/gpt-oss-120b");
    assert.equal(plan[1].provider, "groq");
    assert.equal(plan.filter((t) => t.provider === "groq" && t.model === "openai/gpt-oss-120b").length, 1);
    assert.ok(plan.some((t) => t.provider === "gemini"));
    assert.ok(plan.some((t) => t.provider === "nvidia"));
  });

  it("falls back across models and providers on 429, 404, 500, timeout, and bad JSON", async () => {
    const called: string[] = [];
    const targets = [
      { provider: "groq" as const, model: "m1", apiKey: "k1" },
      { provider: "groq" as const, model: "m2", apiKey: "k1" },
      { provider: "gemini" as const, model: "g1", apiKey: "k2" },
    ];

    const res = await runWithModelFallback(targets, async (t) => {
      called.push(`${t.provider}:${t.model}`);
      if (t.model === "m1") throw new Error("LLM HTTP 500: server error");
      if (t.model === "m2") throw new Error("No JSON object found in LLM response");
      return { ok: true };
    });

    assert.deepEqual(called, ["groq:m1", "groq:m2", "gemini:g1"]);
    assert.equal(res.provider, "gemini");
    assert.equal(res.model, "g1");
    assert.equal(res.fallbackFrom, "groq:m1 (500)");
    assert.equal(res.attempts, 3);
  });

  it("cools down a 404 model so subsequent calls skip it immediately", async () => {
    const targets = [
      { provider: "groq" as const, model: "dead-model", apiKey: "k1" },
      { provider: "gemini" as const, model: "alive-model", apiKey: "k2" },
    ];

    const firstCalls: string[] = [];
    const r1 = await runWithModelFallback(targets, async (t) => {
      firstCalls.push(t.model);
      if (t.model === "dead-model") throw new Error("LLM HTTP 404: model not found");
      return "ok";
    });
    assert.deepEqual(firstCalls, ["dead-model", "alive-model"]);
    assert.equal(r1.model, "alive-model");

    const secondCalls: string[] = [];
    const r2 = await runWithModelFallback(targets, async (t) => {
      secondCalls.push(t.model);
      return "ok";
    });
    assert.deepEqual(secondCalls, ["alive-model"]);
    assert.equal(r2.model, "alive-model");
  });

  it("cools down an entire provider on 401/403 auth failure", async () => {
    const targets = [
      { provider: "nvidia" as const, model: "n1", apiKey: "bad" },
      { provider: "nvidia" as const, model: "n2", apiKey: "bad" },
      { provider: "gemini" as const, model: "g1", apiKey: "good" },
    ];

    const calls: string[] = [];
    await runWithModelFallback(targets, async (t) => {
      calls.push(`${t.provider}:${t.model}`);
      if (t.provider === "nvidia") throw new Error("LLM HTTP 401: invalid api key");
      return "ok";
    });

    // Should NOT waste a call on nvidia:n2 after nvidia:n1 returned 401
    assert.deepEqual(calls, ["nvidia:n1", "gemini:g1"]);
  });

  it("still tries targets if all models are currently cooling down", async () => {
    const targets = [{ provider: "groq" as const, model: "m1", apiKey: "k1" }];

    await assert.rejects(() =>
      runWithModelFallback(targets, async () => {
        throw new Error("LLM HTTP 429: rate limit");
      })
    );

    const r = await runWithModelFallback(targets, async () => "recovered");
    assert.equal(r.value, "recovered");
  });

  it("classifies failure messages cleanly for compact UI badges", () => {
    assert.equal(classifyFailureKind("LLM HTTP 429: rate limit"), "429");
    assert.equal(classifyFailureKind("LLM HTTP 404: not found"), "model-404");
    assert.equal(classifyFailureKind("LLM HTTP 401: unauthorized"), "auth");
    assert.equal(classifyFailureKind("The operation was aborted due to timeout"), "timeout");
    assert.equal(classifyFailureKind("No JSON object found"), "bad-json");
  });
});
