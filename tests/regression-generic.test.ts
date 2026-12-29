import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyWebsite,
  detectSignals,
  verifyClaimsAgainstScrape,
} from "@/lib/classifier";
import { parseScrapeFromHtml } from "@/lib/scraper";

function buildLargeSsrHtml(body: string, footer: string, padBytes = 420_000): string {
  const cssPad = "/*x*/".repeat(Math.ceil(padBytes / 5));
  return `<!doctype html><html><head><title>Summit Corp 2027</title><style>${cssPad}</style></head><body>${body}<footer>${footer}</footer></body></html>`;
}

describe("generic live-validation regressions", () => {
  it("parses organizer, email, and venue from large >300KB SSR pages", async () => {
    const html = buildLargeSsrHtml(
      "<h1>Annual B2B Industry Summit 2027</h1><p>Delegate registration and sponsorship opportunities open. Trade conference.</p>",
      "<p>Organised by Summit Corp LLP | Email: info@summitcorp.example | Address: Kuala Lumpur, Malaysia</p>"
    );
    const scrape = parseScrapeFromHtml("https://summitcorp.example", "https://summitcorp.example", 200, html);
    assert.ok(scrape.emails.includes("info@summitcorp.example"));
    assert.equal(scrape.hqCountry, "Malaysia");
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.organizerName, "Summit Corp LLP");
    assert.ok(row.score >= 70);
  });

  it("ignores lowercase prose and leading dates in venue extraction", () => {
    const scrape = parseScrapeFromHtml(
      "https://expo-sample.example",
      "https://expo-sample.example",
      200,
      `<html><head><title>Sample Expo 2027</title></head><body>
        <p>We host events at a vast and meticulously designed convention center.</p>
        <p>29 March 2027 Metro Expo Centre, Noida.</p>
      </body></html>`
    );
    assert.equal(scrape.venueName, "Metro Expo Centre");
    assert.equal(scrape.eventCity, "Noida");
  });

  it("does not cap a real B2B organizer to agency <=32 just for mentioning clients or turnkey", async () => {
    const scrape = parseScrapeFromHtml(
      "https://real-organizer.example",
      "https://real-organizer.example",
      200,
      `<html><head><title>Industrial Trade Expo 2027</title></head><body>
        <p>Our clients and sponsors trust our turnkey event platform. Book your stall. Exhibitor registration open.</p>
        <footer><p>Organised by Alpha Exhibitions Pvt. Ltd. | Email: info@alpha-exhibitions.example | Address: Pune 411034, Maharashtra</p></footer>
      </body></html>`
    );
    const sig = detectSignals(scrape);
    assert.equal(sig.hasClientWorkSignals, false);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.ok(row.score >= 85, `Expected >=85, got ${row.score}`);
    assert.equal(row.type, "Organizer");
  });

  it("still caps a genuine client-service event agency to <=32", async () => {
    const scrape = parseScrapeFromHtml(
      "https://client-agency.example",
      "https://client-agency.example",
      200,
      `<html><head><title>Spark Creative | Event Management Company</title></head><body>
        <p>We produce events for brands and corporate launches across Dubai.</p>
        <footer><p>Email: hello@client-agency.example | Tel: +971 4 555 0100 | Address: Business Bay, Dubai</p></footer>
      </body></html>`
    );
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.type, "Event agency");
    assert.ok(row.score <= 32, `Expected <=32, got ${row.score}`);
  });

  it("enforces cross-field HQ city/state/country consistency when regional offices appear in footer", () => {
    const scrape = parseScrapeFromHtml(
      "https://global-org.example",
      "https://global-org.example",
      200,
      `<html><head><title>Global Org Expos</title></head><body>
        <p>Global trade shows across Asia and USA.</p>
        <footer><p>HQ: New York, USA | Regional office: Delhi, India</p></footer>
      </body></html>`
    );
    const verified = verifyClaimsAgainstScrape(
      {
        companyOrEventName: "Global Org",
        type: "Organizer",
        eventType: "trade shows",
        score: 90,
        organizerName: "",
        city: "New York",
        state: "Delhi",
        country: "USA",
        address: "",
        notes: "",
        evidenceQuote: "",
      },
      scrape
    );
    assert.equal(verified.city, "New York");
    assert.equal(verified.country, "USA");
    assert.equal(verified.state, "New York");
  });

  it("labels TLS certificate errors accurately instead of DNS dead", async () => {
    const scrape = {
      ...parseScrapeFromHtml("https://expired-cert.example", "https://expired-cert.example", null, ""),
      siteState: "dead" as const,
      error: "fetch failed (CERT_HAS_EXPIRED)",
    };
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.match(row.notes, /TLS certificate/i);
    assert.doesNotMatch(row.notes, /DNS dead/i);
  });
});
