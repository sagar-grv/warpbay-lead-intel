import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyGeminiBatch, classifyWebsite, estimateGeminiBatchPromptLength, GeminiBatchHttpError, hasIsolatedBatchEvidence } from "@/lib/classifier";
import { parseScrapeFromHtml } from "@/lib/scraper";

// These mocked cases exercise provider behavior separately from production pacing.
process.env.GEMINI_RPM = "100000";

const scrape = parseScrapeFromHtml("https://sample-expo.test", "https://sample-expo.test", 200,
  "<html><head><title>Sample Expo</title></head><body><h1>Sample Expo</h1><p>Book a stall at our 2027 trade show.</p><footer>Organized by Sample Fairs Ltd.</footer></body></html>");

test("Gemini batch accepts only unique input IDs and merges claims through the existing verifier", async () => {
  const previous = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_input, init) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    assert.match(body.contents[0].parts[0].text, /company_id/);
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ results: [
        { company_id: "first", classification: { score: 88, type: "Organizer (trade show)", organizerName: "Sample Fairs Ltd.", companyOrEventName: "Sample Expo", evidenceQuote: "Book a stall at our 2027 trade show" } },
        { company_id: "second", classification: { score: 25, type: "Event agency" } },
        { company_id: "second", classification: { score: 90, type: "Organizer (trade show)" } },
        { company_id: "not-requested", classification: { score: 95 } },
      ] }) }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 80 },
    }), { status: 200 });
  };
  try {
    const result = await classifyGeminiBatch([{ companyId: "first", scrape }, { companyId: "second", scrape }], "test-key", "test-model");
    assert.equal(calls, 1);
    assert.deepEqual([...result.classifications.keys()], ["first"]);
    assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 80 });
    const merged = await classifyWebsite(scrape, { provider: "heuristic" }, {
      classificationOverride: { classification: result.classifications.get("first")!, providerLabel: "gemini (test-model)" },
    });
    assert.equal(merged.providerUsed, "gemini (test-model)");
    assert.equal(merged.organizerName, "Sample Fairs Ltd.");
  } finally { globalThis.fetch = previous; }
});

test("Gemini batch estimate safely bounds the actual prompt before peers are claimed", async () => {
  const largeScrape = {
    ...scrape,
    bodyText: "Trade exhibition visitors and exhibitors. ".repeat(150),
    footerText: "Organized by Sample Fairs Ltd. ".repeat(70),
  };
  const items = ["a", "b"].map((companyId) => ({ companyId, scrape: largeScrape }));
  let actualLength = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    actualLength = JSON.parse(String(init?.body)).contents[0].parts[0].text.length;
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"results":[]}' }] } }] }), { status: 200 });
  };
  try {
    await classifyGeminiBatch(items, "test-key", "test-model");
    assert.ok(estimateGeminiBatchPromptLength(items) >= actualLength);
    assert.ok(estimateGeminiBatchPromptLength(Array.from({ length: 8 }, (_, i) => ({ companyId: String(i), scrape: largeScrape }))) > 32000);
  } finally {
    globalThis.fetch = previous;
  }
});

test("durable classification does not complete an AI-eligible site after Gemini failure", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response("unavailable", { status: 503 });
  try {
    await assert.rejects(classifyWebsite(scrape, { provider: "gemini", geminiApiKey: "test-key" }, {
      allowServerKeys: false, requireSuccessfulAi: true,
    }), /Gemini HTTP 503/);
    await assert.rejects(classifyWebsite(scrape, { provider: "gemini" }, {
      allowServerKeys: false, requireSuccessfulAi: true,
    }), /credential missing/);
    const intentional = await classifyWebsite(scrape, { provider: "heuristic" }, { requireSuccessfulAi: true });
    assert.equal(intentional.providerUsed, "heuristic");
  } finally { globalThis.fetch = previous; }
});

test("Gemini batch retains Retry-After on rate limits", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response("busy", { status: 429, headers: { "Retry-After": "17" } });
  try {
    await assert.rejects(classifyGeminiBatch([{ companyId: "first", scrape }], "rate-limit-test-key", "test-model"),
      (error: unknown) => error instanceof GeminiBatchHttpError && error.status === 429 && error.retryAfterMs === 17000);
  } finally { globalThis.fetch = previous; }
});

test("batch evidence rejects a peer quote and a peer company label", () => {
  const peer = parseScrapeFromHtml("https://sample-fairs.test", "https://sample-fairs.test", 200,
    "<html><title>Sample Expo West</title><body>Meet exhibitors at the West Expo in 2027.</body></html>");
  const own = { score: 85, evidenceQuote: "Book a stall at our 2027 trade show" };
  assert.equal(hasIsolatedBatchEvidence(own, scrape, [peer]), true);
  assert.equal(hasIsolatedBatchEvidence({ ...own, evidenceQuote: "Meet exhibitors at the West Expo in 2027" }, scrape, [peer]), false);
  assert.equal(hasIsolatedBatchEvidence({ ...own, companyOrEventName: "Sample Expo West" }, scrape, [peer]), false);
  assert.equal(hasIsolatedBatchEvidence(own, scrape, [scrape]), false);
});
