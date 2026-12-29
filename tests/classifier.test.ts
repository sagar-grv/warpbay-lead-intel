import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { capScoreByTypeAndNotes, classifyWebsite, detectSignals, verifyQuoteInSource } from "@/lib/classifier";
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
  it("verifies verbatim quotes against scraped corpus", () => {
    const scrape = makeScrape();
    assert.equal(verifyQuoteInSource("Join 300+ exhibitors at our annual B2B expo", scrape), true);
    assert.equal(verifyQuoteInSource("Completely invented fake sentence about rockets", scrape), false);
  });

  it("caps scores for non-organizer categories including B2C, weddings, NGO, media, and product firms", () => {
    assert.ok(capScoreByTypeAndNotes(88, "B2C entertainment", "Fan convention") <= 35);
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
    assert.equal(row.providerUsed, "heuristic");
    assert.equal(row.status, "blocked");
  });
});
