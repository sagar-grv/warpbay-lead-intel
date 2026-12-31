import assert from "node:assert/strict";
import { test } from "node:test";
import * as cheerio from "cheerio";
import { classifyWebsite } from "@/lib/classifier";
import { hasUsableBusinessEvidence } from "@/lib/classification-evidence";
import { buildGeminiBusinessPrompt, GEMINI_BUSINESS_PROMPT, geminiEvidenceRetryMarker, readGeminiEvidenceRetry, requestGeminiEvidence } from "@/lib/gemini-classification";
import { discoverDepth2Links, parseScrapeFromHtml } from "@/lib/scraper";
import { businessScore, summarizeClassifications } from "@/lib/row-helpers";
import type { GeminiTransport } from "@/lib/gemini-gateway";
import { decodeGeminiInputs, mockAssessment, mockGeminiResponse, type MockInput } from "./fixtures/gemini-first";

const target = { apiKey: "synthetic-key", model: "mock-model" };
const llm = { provider: "gemini" as const, geminiApiKey: target.apiKey, geminiModel: target.model };

function fixture(body: string, title = "Atlas Collective", url = "https://atlas.example/") {
  return parseScrapeFromHtml(url, url, 200, "<title>" + title + "</title><body><p>" + body + "</p></body>");
}
function mock(fn: (inputs: MockInput[], prompt: string) => Response): GeminiTransport {
  return async (_key, _model, payload, _timeout, before) => {
    await before?.();
    return fn(decodeGeminiInputs({ body: JSON.stringify(payload) }), payload.contents[0].parts[0].text);
  };
}

for (const example of [
  { name: "zero English organiser keywords", body: "Wir stellen industrielle Pumpen für unsere Kunden her.", decision: "NOT_ORGANISER", score: 15 },
  { name: "numerous vendor negatives", body: "Stall fabrication, lighting rental, furniture rental, photography and catering for clients.", decision: "NOT_ORGANISER", score: 15 },
  { name: "brief site without contacts, HQ or dates", body: "Atlas Collective runs its own annual machinery trade fair.", decision: "CONFIRMED_ORGANISER", score: 84 },
  { name: "owner also providing registration software", body: "Atlas Collective organises its own industry summit and sells registration software.", decision: "CONFIRMED_ORGANISER", score: 90, type: "Software provider and summit organiser" },
  { name: "publisher that owns events", body: "Atlas Collective publishes a magazine and operates its own engineering convention.", decision: "CONFIRMED_ORGANISER", score: 88, type: "Magazine publisher" },
  { name: "professional wedding industry conference", body: "Atlas Collective produces its own conference for wedding industry professionals.", decision: "CONFIRMED_ORGANISER", score: 90 },
  { name: "wedding planner", body: "Atlas Collective plans private weddings and parties for clients.", decision: "NOT_ORGANISER", score: 15 },
  { name: "booth supplier despite expo keywords", body: "Atlas Collective fabricates stands for visitors to the major trade exhibitions.", decision: "NOT_ORGANISER", score: 15 },
  { name: "attendee and exhibitor only", body: "Atlas Collective attends and exhibits at third-party annual trade fairs.", decision: "NOT_ORGANISER", score: 15 },
  { name: "outsourced conference manager", body: "Atlas Collective provides professional conference management services on behalf of clients.", decision: "NOT_ORGANISER", score: 15 },
  { name: "association-owned conference", body: "Atlas Collective is an association that produces its own annual conference for members of the industry.", decision: "CONFIRMED_ORGANISER", score: 90 },
  { name: "unresolved ownership", body: "Atlas Collective lists an event for industry delegates without identifying its organiser.", decision: "NEEDS_REVIEW", score: 55 },
] as const) {
  test("Gemini handles " + example.name + " and its verified score is preserved", async () => {
    const scrape = fixture(example.body);
    let calls = 0;
    const row = await classifyWebsite(scrape, llm, { companyId: "atlas", geminiTransport: mock(([input]) => {
      calls++;
      assert.equal(input.originalUrl, scrape.inputUrl);
      return mockGeminiResponse([mockAssessment(input, {
        quote: example.body, score: example.score, decision: example.decision,
        type: "type" in example ? example.type : undefined,
      })]);
    }) });
    assert.equal(calls, 1);
    assert.equal(row.classification?.acceptedDecision, example.decision);
    assert.equal(row.classification?.acceptedScore, example.score);
    assert.equal(row.score, example.score);
    assert.equal(row.classification?.validation, "verified");
    assert.equal(row.classification?.contactCompleteness, "missing");
    if ("type" in example) assert.equal(row.type, example.type);
  });
}

test("preserves event microsite and parent identity with a historical event", async () => {
  const source = "The Arctic Conference is organized by Atlas Collective at North Hall on 2 June 2021.";
  const scrape = fixture(source, "Arctic Conference", "https://event-microsite.example");
  const row = await classifyWebsite(scrape, llm, { companyId: "event", geminiTransport: mock(([input]) => {
    const result = mockAssessment(input, { quote: source, organiser: "Atlas Collective" });
    result.ownedEvents[0] = { ...result.ownedEvents[0], name: "Arctic Conference", date: "2021-06-02", venue: "North Hall" };
    return mockGeminiResponse([result]);
  }) });
  assert.equal(row.organizerName, "Atlas Collective");
  assert.equal(row.classification?.freshness, "stale");
  assert.equal(row.classification?.acceptedDecision, "CONFIRMED_ORGANISER");
  assert.equal(row.score, 90);
});

test("unsupported quote gets a single correction and an unscored review if repeated", async () => {
  const scrape = fixture("Atlas Collective produces its own design conference.");
  let calls = 0;
  const row = await classifyWebsite(scrape, llm, { companyId: "atlas", geminiTransport: mock(([input], prompt) => {
    calls++;
    assert.equal(prompt.includes("Correction:"), calls === 2);
    return mockGeminiResponse([mockAssessment(input, { quote: "This quotation does not exist.", score: 84 })]);
  }) });
  assert.equal(calls, 2);
  assert.equal(row.classification?.acceptedDecision, "NEEDS_REVIEW");
  assert.equal(businessScore(row), null);
  assert.equal(row.classification?.proposedScore, 84);
  assert.equal(row.classification?.retryReason, "unsupported-quotation");
});

test("inconsistent score and fabricated event fields require correction", async () => {
  const item = { companyId: "atlas", scrape: fixture("Atlas Collective runs the North Hall Expo.") };
  const badScore = await requestGeminiEvidence([item], target, { transport: mock(([input]) =>
    mockGeminiResponse([mockAssessment(input, { score: 12 })])) });
  assert.equal(badScore.invalid.get("atlas")?.reason, "decision-consistency");
  const invalid = await requestGeminiEvidence([item], target, { transport: mock(([input]) => {
    const result = mockAssessment(input);
    result.ownedEvents[0].date = "2028-11-24";
    return mockGeminiResponse([result]);
  }) });
  const error = invalid.invalid.get("atlas")!;
  assert.equal(error.reason, "unsupported-event-fact");
  assert.deepEqual(readGeminiEvidenceRetry(geminiEvidenceRetryMarker(error))?.proposal, error.proposal);
});

test("batch permits shared local evidence, rejects unknown/duplicate IDs and rejects another company's source", async () => {
  const common = "Join exhibitors at our annual expo.";
  const items = ["one", "two", "three", "four", "five"].map((companyId) => ({
    companyId, scrape: fixture(common, "Brand " + companyId, "https://" + companyId + ".example/"),
  }));
  const result = await requestGeminiEvidence(items, target, { transport: mock(([one, two, three, four, five], prompt) => {
    assert.ok(prompt.startsWith(GEMINI_BUSINESS_PROMPT));
    const foreign = mockAssessment(three, { quote: common });
    foreign.evidence[0].sourceId = one.sources[0].sourceId;
    return mockGeminiResponse([
      mockAssessment(one, { quote: common }), mockAssessment(two, { quote: common }),
      foreign, mockAssessment(four), mockAssessment(four), { ...mockAssessment(five), companyId: "unknown" },
    ]);
  }) });
  assert.deepEqual([...result.accepted.keys()], ["one", "two"]);
  assert.equal(result.invalid.get("three")?.reason, "unsupported-quotation");
  assert.equal(result.invalid.get("four")?.reason, "duplicate-company-id");
  assert.equal(result.invalid.get("five")?.reason, "missing-company-response");
  assert.equal(result.accepted.has("unknown"), false);
});

test("single and batch include equivalent sources using the canonical prompt", async () => {
  const first = { companyId: "one", scrape: fixture("Atlas Collective runs the annual industry expo.") };
  const second = { ...first, companyId: "two" };
  let single: MockInput | undefined;
  const a = await requestGeminiEvidence([first], target, { transport: mock(([item], prompt) => {
    assert.ok(prompt.startsWith(GEMINI_BUSINESS_PROMPT));
    single = item;
    return mockGeminiResponse([mockAssessment(item)]);
  }) });
  const b = await requestGeminiEvidence([first, second], target, { transport: mock((items) => {
    assert.deepEqual(items[0], single);
    return mockGeminiResponse(items.map((item) => mockAssessment(item)));
  }) });
  assert.equal(a.accepted.get("one")?.score, b.accepted.get("one")?.score);
});

test("handles Unicode, capitalization, entities and punctuation within one source excerpt", async () => {
  const scrape = fixture("Ferias Ibéricas &amp; Hijos — produce su exposición anual.");
  const row = await classifyWebsite(scrape, llm, { companyId: "unicode", geminiTransport: mock(([input]) =>
    mockGeminiResponse([mockAssessment(input, { quote: "FERIAS IBÉRICAS &amp; HIJOS, produce su exposición anual" })])) });
  assert.equal(row.classification?.validation, "verified");
});

test("late evidence, button context, external portfolio and JSON-LD stay attributable", () => {
  const home = "https://atlas.example/";
  const html = "<title>Atlas</title><body><nav><a href='/careers'>Contact our Careers team</a><a href='/events'>Our Events</a></nav>"
    + "<p>General introductory content and ordinary company facts.</p>".repeat(200)
    + "<section><h2>Our flagship Expo</h2><p>Our flagship Expo is produced by Atlas Collective.</p>"
    + "<button data-url='https://other.example/register'>Book your stand</button></section>"
    + '<script type="application/ld+json">{"@type":"Event","name":"Atlas Expo","startDate":"2028-05-02"}</script></body>';
  const scrape = parseScrapeFromHtml(home, home, 200, html, [
    { url: home + "events", source: "homepage", html: "<p>Our Expo venue is Trade Hall.</p>" },
  ]);
  const prompt = buildGeminiBusinessPrompt([{ companyId: "one", scrape }]);
  assert.match(prompt, /Our flagship Expo is produced by Atlas Collective/);
  assert.match(prompt, /other\.example\/register/);
  assert.match(prompt, /Atlas Expo \| 2028-05-02/);
  assert.match(prompt, /one\/page_02/);
  assert.equal(scrape.evidencePages?.[0].links.some((link) => link.external), true);
  assert.equal(discoverDepth2Links(cheerio.load(html), home).contact.length, 0);
});

test("blocked and empty sites are neutral; usable timeout evidence reaches Gemini", async () => {
  const shell = fixture("Enable JavaScript to run this app.", "Example website");
  const denied = { ...fixture("You must authenticate"), siteState: "blocked" as const, httpStatus: 403 };
  for (const scrape of [shell, denied]) {
    const row = await classifyWebsite(scrape, llm, { geminiTransport: mock(() => assert.fail("no provider call expected")) });
    assert.equal(row.classification?.acceptedDecision, "INSUFFICIENT_EVIDENCE");
    assert.equal(businessScore(row), null);
  }
  const partial = { ...fixture("Atlas Collective owns the annual trade fair."), siteState: "timeout" as const };
  assert.equal(hasUsableBusinessEvidence(partial), true);
  const row = await classifyWebsite(partial, llm, { companyId: "partial", geminiTransport: mock(([input]) => {
    assert.equal(input.incompleteCoverage, true);
    return mockGeminiResponse([mockAssessment(input)]);
  }) });
  assert.equal(row.score, 90);
  assert.equal(row.status, "done");
  assert.equal(summarizeClassifications([row]).confirmed, 1);
});

