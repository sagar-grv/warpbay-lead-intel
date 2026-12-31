import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canClassifyWithoutAi, capScoreByTypeAndNotes, classifyWebsite, detectSignals, verifyQuoteInSource } from "@/lib/classifier";
import { ProviderBudgetError } from "@/lib/llm-fallback";
import type { ScrapeResult } from "@/lib/types";

function makeScrape(overrides: Partial<ScrapeResult> = {}): ScrapeResult {
  return {
    inputUrl: "https://example.com",
    normalizedUrl: "https://example.com",
    finalUrl: "https://example.com",
    domain: "example.com",
    finalDomain: "example.com",
    httpStatus: 200,
    reachable: true,
    siteState: "ok",
    title: "Example Expo",
    ogSiteName: "Example Expo",
    metaDescription: "Annual B2B trade show in Mumbai.",
    headingsText: "Book your stall now",
    bodyText: "Join 300+ exhibitors at our annual B2B expo with visitor registration.",
    footerText: "Copyright 2026 Example Exhibitions Pvt Ltd.",
    jsonLdOrgName: "",
    jsonLdAddress: "",
    jsonLdCity: "",
    jsonLdState: "",
    jsonLdCountry: "",
    upcomingEvents: [],
    pagesCrawled: ["https://example.com"],
    emails: ["info@example.com"],
    footerEmails: ["info@example.com"],
    phones: ["+91 9876543210"],
    footerPhones: [],
    address: "",
    city: "Mumbai",
    state: "Maharashtra",
    country: "India",
    emailDomainMismatch: false,
    mismatchedEmailDomains: [],
    genericEmailsOnly: false,
    copyrightText: "Example Exhibitions Pvt Ltd.",
    redirected: false,
    ...overrides,
  };
}

describe("classifier guardrails", () => {
  it("keeps the obvious-negative rule within explicit legacy heuristic classification", async () => {
    const obvious = makeScrape({ title: "Industrial pump supplier", ogSiteName: "Industrial pump supplier", metaDescription: "Industrial pump manufacturer and exporter", headingsText: "Industrial pumps", bodyText: "We manufacture and export industrial pumps and machinery.", footerText: "" });
    const heuristic = await classifyWebsite(obvious, { provider: "heuristic" });
    assert.equal(canClassifyWithoutAi(obvious), true, JSON.stringify({ score: heuristic.score, signals: detectSignals(obvious) }));
    assert.equal(canClassifyWithoutAi(makeScrape()), false);
    assert.equal(heuristic.providerUsed, "heuristic");
  });
  it("verifies verbatim quotes against scraped corpus", () => {
    const scrape = makeScrape();
    assert.equal(verifyQuoteInSource("Join 300+ exhibitors at our annual B2B expo", scrape), true);
    assert.equal(verifyQuoteInSource("Completely invented fake sentence about rockets", scrape), false);
  });

  it("caps scores for non-organizer categories including B2C, weddings, NGO, media, and product firms", () => {
    assert.ok(capScoreByTypeAndNotes(88, "B2C entertainment", "Fan convention") <= 55);
    assert.ok(capScoreByTypeAndNotes(80, "Wedding/social planner", "Bridal planning") <= 32);
    assert.ok(capScoreByTypeAndNotes(75, "NGO/govt", "Charity drive") <= 32);
    assert.ok(capScoreByTypeAndNotes(70, "Media/directory", "Listing portal") <= 32);
    assert.ok(capScoreByTypeAndNotes(72, "Product/service company", "SaaS vendor") <= 32);
    assert.ok(capScoreByTypeAndNotes(85, "Event agency", "Client events") <= 32);
    assert.ok(capScoreByTypeAndNotes(60, "Domain for sale", "Buy this domain") <= 10);
  });

  it("does not cap true Organizer or Organizer + agency hybrids", () => {
    assert.equal(capScoreByTypeAndNotes(92, "Organizer", "Own annual B2B expo"), 92);
    assert.equal(capScoreByTypeAndNotes(88, "Organizer + agency", "Runs own trade shows"), 88);
    assert.equal(capScoreByTypeAndNotes(84, "Venue + Organizer", "Hosts own flagship expos"), 84);
  });

  it("ignores footer-only negative keywords during signal detection", () => {
    const scrape = makeScrape({
      title: "Global Tech Expo 2027",
      headingsText: "Exhibit with us",
      metaDescription: "Premier B2B trade show",
      bodyText: "Register as exhibitor today. Floor plan available.",
      footerText: "Built by digital marketing and wedding catering sponsors.",
    });
    const sig = detectSignals(scrape);
    assert.equal(sig.negativeSignals.length, 0);
    assert.ok(sig.positiveWeight >= 40);
  });

  it("never calls AI rescue on SSRF-blocked private or metadata URLs", async () => {
    const scrape = makeScrape({
      inputUrl: "http://169.254.169.254/latest/meta-data/",
      domain: "169.254.169.254",
      siteState: "blocked",
      httpStatus: null,
      reachable: false,
      error: "Blocked private or local address",
    });
    const row = await classifyWebsite(scrape, { provider: "auto", geminiApiKey: "fake-key" });
    assert.equal(row.providerUsed, "technical");
    assert.equal(row.status, "blocked");
    assert.equal(row.classification?.acceptedDecision, "INSUFFICIENT_EVIDENCE");
  });

  it("reserves one slot for each real provider request, including a 429 retry", async () => {
    const scrape = makeScrape({
      title: "Example Trade Expo",
      headingsText: "Exhibit with us",
      bodyText: "Book a stand at the trade show. Exhibitor registration is open.",
    });
    const originalFetch = globalThis.fetch;
    let requests = 0;
    let reservations = 0;
    globalThis.fetch = async () => {
      requests++;
      return new Response("rate limited", { status: 429, headers: { "retry-after": "0.001" } });
    };
    try {
      const row = await classifyWebsite(scrape, { provider: "groq", groqApiKey: "test-key" }, {
        allowServerKeys: false,
        maxTargets: 1,
        beforeProviderRequest: async () => { reservations++; },
      });
      assert.equal(row.providerUsed, "heuristic");
      assert.equal(requests, 2);
      assert.equal(reservations, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("defers classification when the shared AI budget is exhausted", async () => {
    const scrape = makeScrape({
      title: "Example Trade Expo",
      headingsText: "Exhibit with us",
      bodyText: "Book a stand at the trade show. Exhibitor registration is open.",
    });
    let requests = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => { requests++; throw new Error("unexpected provider request"); };
    try {
      await assert.rejects(
        classifyWebsite(scrape, { provider: "groq", groqApiKey: "test-key" }, {
          allowServerKeys: false,
          maxTargets: 1,
          beforeProviderRequest: async () => { throw new ProviderBudgetError("capacity full"); },
        }),
        ProviderBudgetError
      );
      assert.equal(requests, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("incident organiser and vendor fixtures", () => {
  const organisers = [
    ["Horizon Exhibition", "We organize our annual industrial exhibition. Exhibitor registration and floor plan."],
    ["Horizon Conference", "We organize our annual B2B conference. Delegate registration and conference programme."],
    ["Horizon Trade Show", "We organize our annual trade show. Exhibitor registration and floor plan."],
    ["Horizon Events", "We offer event management services and organize our own annual trade show. Exhibitor registration and floor plan."],
    ["Horizon Industry Association", "We organize our annual B2B conference for members. Delegate registration and conference programme."],
    ["Horizon Live", "Event management services for clients. Our flagship annual B2B expo offers exhibitor registration and a floor plan."],
    ["Horizon Expo", "Our annual B2B expo. Exhibitor registration and visitor registration. Download the floor plan."],
  ];
  for (const [name, bodyText] of organisers) {
    it("keeps first-party event evidence eligible for AI: " + name, () => {
      const page = makeScrape({ title: name, ogSiteName: name, metaDescription: "", headingsText: "", bodyText });
      assert.equal(canClassifyWithoutAi(page), false);
      assert.ok(detectSignals(page).positiveWeight > 0);
    });
  }
  const vendors = [
    ["Horizon Stall Fabricators", "We offer stall fabrication, booth design and exhibition stand construction for clients."],
    ["Horizon Booth Sales", "We sell trade show booths, modular display stands and exhibition equipment."],
    ["Horizon Event Supplies", "We provide catering and event equipment rental for clients."],
    ["Horizon AV", "We provide AV rental, audio visual equipment and lighting services for client events."],
    ["Horizon Event Management", "We are a full-service event management agency. We plan and execute corporate events for clients."],
    ["Horizon Exporters", "We manufacture and export industrial pumps and machinery."],
  ];
  for (const [name, bodyText] of vendors) {
    it("keeps vendor evidence below the confirmed organiser threshold: " + name, async () => {
      const page = makeScrape({ title: name, ogSiteName: name, metaDescription: "", headingsText: "", bodyText });
      const row = await classifyWebsite(page, { provider: "heuristic" });
      assert.ok(row.score < 70, String(row.score));
      if (name.endsWith("Exporters")) assert.ok(!detectSignals(page).positiveSignals.some((signal) => /expo/i.test(signal)));
    });
  }
  for (const [httpStatus, title] of [[401, "401 Authorization Required"], [403, "403 Forbidden"]] as const) {
    it("replaces the HTTP " + httpStatus + " title on blocked sites", async () => {
      const row = await classifyWebsite(makeScrape({ title, ogSiteName: title, siteState: "blocked", httpStatus, reachable: false }), { provider: "heuristic" });
      assert.equal(row.status, "blocked");
      assert.doesNotMatch(row.companyOrEventName, /401|403|Forbidden|Authorization/);
    });
  }
});

// These mocked cases exercise provider behavior separately from production pacing.
process.env.GEMINI_RPM = "100000";
