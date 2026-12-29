import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  capScoreByTypeAndNotes,
  classifyWebsite,
  detectSignals,
  mapToCanonicalType,
  resolveOrganizerName,
  verifyClaimsAgainstScrape,
} from "@/lib/classifier";
import {
  cleanLegalEntityName,
  cleanPhone,
  extractOrganizerBlocks,
  normalizeCityName,
  normalizeCountryName,
  parseScrapeFromHtml,
  rankAndCapPhones,
} from "@/lib/scraper";
import { CANONICAL_TYPES } from "@/lib/types";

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
    assert.ok(row.score >= 80 && row.score <= 84, `Expected 80-84 in heuristic mode, got ${row.score}`);
    assert.equal(row.type, "Organizer (B2B expo)");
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

  it("maps LLM free-text types strictly to canonical taxonomy", () => {
    const expo = parseScrapeFromHtml(
      "https://sample-show.example",
      "https://sample-show.example",
      200,
      "<html><head><title>Sample Trade Show 2027</title></head><body><p>Book your stall. Exhibitor registration open. B2B trade show.</p></body></html>"
    );
    const sig = detectSignals(expo);
    const freeTexts = ["Event", "Company", "expo", "event_website", "trade show", "Exhibition", "Unclear"];
    for (const ft of freeTexts) {
      const mapped = mapToCanonicalType(ft, "", expo, sig);
      assert.ok(
        (CANONICAL_TYPES as readonly string[]).includes(mapped),
        `Non-canonical type returned for ${ft}: ${mapped}`
      );
      assert.match(mapped, /^Organizer/);
    }
    assert.equal(capScoreByTypeAndNotes(95, "Event agency", ""), 32);
    assert.equal(capScoreByTypeAndNotes(95, "Stall fabrication", ""), 19);
    assert.equal(capScoreByTypeAndNotes(95, "Media + Events", ""), 69);
    assert.equal(capScoreByTypeAndNotes(10, "Venue + Organizer", "", { isVenuePlusOrganizer: true }), 72);
  });

  it("applies brand fallback organizer capped at 88 when domain matches and legal entity is absent", async () => {
    const scrape = parseScrapeFromHtml(
      "https://megaconf.example",
      "https://megaconf.example",
      200,
      `<html><head><title>MegaConf</title></head><body>
        <p>Annual B2B conference 2027. Delegate registration and sponsorship opportunities open. Upcoming exhibitions and summits.</p>
        <footer><p>Email: info@megaconf.example | Bengaluru, Karnataka, India</p></footer>
      </body></html>`
    );
    const brand = resolveOrganizerName(scrape, { allowBrandFallback: true });
    assert.equal(brand.source, "brand");
    assert.equal(brand.name, "MegaConf");
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.organizerName, "MegaConf");
    assert.ok(row.score <= 84, `Expected <=84 for heuristic brand fallback, got ${row.score}`);
    assert.match(row.notes, /Brand organizer, legal entity not listed/i);
  });

  it("parses jointly organised by and in association with into primary + coOrganizers", () => {
    const j1 = extractOrganizerBlocks("Jointly organised by Alpha Council and Beta Federation | Mumbai");
    assert.equal(j1.explicitOrganizer, "Alpha Council");
    assert.ok(j1.coOrganizers.some((c) => c.includes("Beta Federation")));

    const j2 = extractOrganizerBlocks("Organised by Gamma Org in association with Delta Institute.");
    assert.equal(j2.explicitOrganizer, "Gamma Org");
    assert.ok(j2.coOrganizers.some((c) => c.includes("Delta Institute")));
  });

  it("fills HQ from footer/contact address block and never guesses from event city or multi-country branches", () => {
    const goodHq = parseScrapeFromHtml(
      "https://single-city.example",
      "https://single-city.example",
      200,
      `<html><head><title>City Expo 2027</title></head><body>
        <p>Annual B2B trade show. Book a stall.</p>
        <footer><p>Address: 12 SG Highway, Ahmedabad 380015 | Email: info@single-city.example | Tel: +91 79 2222 3333</p></footer>
      </body></html>`
    );
    assert.equal(goodHq.hqCity, "Ahmedabad");
    assert.equal(goodHq.hqState, "Gujarat");
    assert.equal(goodHq.hqCountry, "India");

    const eventOnly = parseScrapeFromHtml(
      "https://event-only.example",
      "https://event-only.example",
      200,
      `<html><head><title>Event Expo 2027</title></head><body>
        <p>Annual B2B trade show in Ahmedabad. Book a stall.</p>
        <footer><p>Email: info@event-only.example</p></footer>
      </body></html>`
    );
    assert.equal(eventOnly.hqCity, "");

    const multiOffice = parseScrapeFromHtml(
      "https://multi-office.example",
      "https://multi-office.example",
      200,
      `<html><head><title>Global Shows</title></head><body>
        <footer><p>New Delhi, India | New York, USA | Dubai, UAE</p></footer>
      </body></html>`
    );
    assert.equal(multiOffice.hqCity, "");
  });

  it("ranks footer/contact emails first, excludes exhibitor/qq.com spam, and caps at 4", () => {
    const scrape = parseScrapeFromHtml(
      "https://ranked-mail.example",
      "https://ranked-mail.example",
      200,
      `<html><head><title>Ranked Expo</title></head><body>
        <div class="exhibitors"><h3>Exhibitors</h3><a href="mailto:vendor@other.example">vendor@other.example</a></div>
        <p>Overseas contact: foo@qq.com</p>
        <p>Support: a@ranked-mail.example b@ranked-mail.example c@ranked-mail.example</p>
        <footer><p>info@ranked-mail.example | sales@ranked-mail.example | free@gmail.com</p></footer>
      </body></html>`
    );
    assert.ok(scrape.emails.length <= 4, `Expected <=4 emails, got ${scrape.emails.length}`);
    assert.ok(scrape.emails.includes("info@ranked-mail.example"));
    assert.ok(!scrape.emails.some((e) => e.endsWith("@qq.com")));
    assert.ok(!scrape.emails.includes("vendor@other.example"));
    assert.equal(scrape.emails[0], "info@ranked-mail.example");
  });

  it("normalizes 0091, Indian STD landlines, slash extensions, dedupes, and caps phones at 4", () => {
    assert.equal(cleanPhone("0091 89046 64414"), "+91 89046 64414");
    assert.equal(cleanPhone("+91 11 4716 8826/834"), "+91 11 4716 8826");
    const phones = rankAndCapPhones(
      [
        "022 49709701",
        "9820093667",
        "+91 98200 93667",
        "+91 11 4716 8826/834",
        "+91 80 2676 1598",
        "+91 40 2311 2121",
        "+91 33 2479 0019",
      ],
      {},
      "India",
      4
    );
    assert.equal(phones.length, 4);
    assert.ok(phones.every((p) => p.startsWith("+91")));
    assert.equal(phones.filter((p) => p.includes("98200")).length, 1);
  });

  it("deterministically classifies Venue + Organizer in 72-84 even when signals look venue-heavy", async () => {
    const scrape = parseScrapeFromHtml(
      "https://venue-org.example",
      "https://venue-org.example",
      200,
      `<html><head><title>Grand Exhibition Center</title></head><body>
        <p>Convention center hosting third-party events plus our own shows! Book your stall and exhibitor registration for 2027.</p>
        <footer><p>Grand Trade Expositions Limited | Hyderabad, Telangana, India</p></footer>
      </body></html>`
    );
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.type, "Venue + Organizer");
    assert.ok(row.score >= 72 && row.score <= 84, `Expected 72-84, got ${row.score}`);
  });

  it("scores stale organizer site 60-72 instead of Unclear 49", async () => {
    const scrape = parseScrapeFromHtml(
      "https://stale-expo.example",
      "https://stale-expo.example",
      200,
      `<html><head><title>Annual Trade Fair 2023</title></head><body>
        <p>Organised by Industry Confederation. Trade fair 2023 edition with exhibitor list and visitor registration.</p>
        <footer><p>Industry Confederation | New Delhi, India</p></footer>
      </body></html>`
    );
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.ok(/^Organizer|^Association/.test(row.type), `Got ${row.type}`);
    assert.ok(row.score >= 60 && row.score <= 72, `Expected 60-72, got ${row.score}`);
  });

  it("handles sparse JS shell: 50-65 with meta organizer proof vs Not checked without proof", async () => {
    const jsWithProof = parseScrapeFromHtml(
      "https://spa-expo.example",
      "https://spa-expo.example",
      200,
      `<html><head><title>Future Expo 2027</title><meta name="description" content="Premier B2B trade show and expo."></head><body><div id="root">Loading</div></body></html>`
    );
    const rowProof = await classifyWebsite(jsWithProof, { provider: "heuristic" });
    assert.match(rowProof.type, /^Organizer/);
    assert.ok(rowProof.score >= 50 && rowProof.score <= 65, `Expected 50-65, got ${rowProof.score}`);

    const jsEmpty = parseScrapeFromHtml(
      "https://blank-spa.example",
      "https://blank-spa.example",
      200,
      `<html><head><title>Home</title></head><body>Home</body></html>`
    );
    const rowEmpty = await classifyWebsite(jsEmpty, { provider: "heuristic" });
    assert.equal(rowEmpty.type, "Not checked");
    assert.ok(rowEmpty.score <= 15);
  });

  it("places Blocked (verify) at 30 and Server error (verify) at 45 with evidence / 20 without", async () => {
    const blocked = parseScrapeFromHtml("https://waf.example", "https://waf.example", 403, "");
    const bRow = await classifyWebsite(blocked, { provider: "heuristic" });
    assert.equal(bRow.type, "Blocked (verify)");
    assert.equal(bRow.score, 30);

    const errWithMail = parseScrapeFromHtml(
      "https://maint.example",
      "https://maint.example",
      503,
      "<html><body><p>Back soon. Contact: help@maint.example</p></body></html>"
    );
    const e1 = await classifyWebsite(errWithMail, { provider: "heuristic" });
    assert.equal(e1.type, "Server error (verify)");
    assert.ok(e1.score >= 40 && e1.score <= 50, `Expected 40-50, got ${e1.score}`);

    const errEmpty = parseScrapeFromHtml("https://down500.example", "https://down500.example", 500, "");
    const e2 = await classifyWebsite(errEmpty, { provider: "heuristic" });
    assert.equal(e2.type, "Server error (verify)");
    assert.equal(e2.score, 20);
  });

  it("normalizes legacy Indian city names and localities cleanly", () => {
    assert.equal(normalizeCityName("Bangalore"), "Bengaluru");
    assert.equal(normalizeCityName("Gurgaon"), "Gurugram");
    assert.equal(normalizeCityName("Bombay"), "Mumbai");
    assert.equal(normalizeCityName("Goregaon"), "Mumbai");
    assert.equal(normalizeCityName("Madras"), "Chennai");
    assert.equal(normalizeCityName("Calcutta"), "Kolkata");
    assert.equal(normalizeCityName("Greater Noida"), "Greater Noida");
    assert.equal(normalizeCountryName("IN"), "India");
    assert.equal(normalizeCountryName("AE"), "UAE");
    assert.equal(normalizeCountryName("GB"), "UK");
    assert.equal(normalizeCountryName("US"), "USA");
    assert.equal(normalizeCountryName("MY"), "Malaysia");
  });

  it("strips nav words, repeated group prefixes, and rejects nav-polluted organizer names", () => {
    assert.equal(
      cleanLegalEntityName("Home About Us Upcoming Exhibitions Life at Co News Alpha Media Private Limited"),
      "Alpha Media Private Limited"
    );
    assert.equal(
      cleanLegalEntityName("Us Connect With Us Copyright 2022 - Beta Trade India Private Limited"),
      "Beta Trade India Private Limited"
    );
    assert.equal(
      cleanLegalEntityName("ACME GROUP Acme Trade Fair & Events Private Limited"),
      "Acme Trade Fair & Events Private Limited"
    );
    assert.equal(
      cleanLegalEntityName("INDIA Gamma Media Concepts Pvt Ltd"),
      "Gamma Media Concepts Pvt Ltd"
    );
    assert.equal(cleanLegalEntityName("Home About Us The Widget Forum"), "The Widget Forum");
    assert.equal(cleanLegalEntityName("Widget Contact Us Login Forum"), "");
  });

  it("strips brand tagline after dash and enforces heuristic <=84 & Association <=84 caps", async () => {
    const scrape = parseScrapeFromHtml(
      "https://megashow.example",
      "https://megashow.example",
      200,
      `<html><head><title>MegaShow - B2B Hardware Exhibition</title></head><body>
        <p>B2B trade show 2027. Book your stall. Exhibitor registration open. Upcoming exhibitions.</p>
        <footer><p>Email: info@megashow.example | Address: 10 Main Rd, Pune 411034</p></footer>
      </body></html>`
    );
    const brand = resolveOrganizerName(scrape, { allowBrandFallback: true });
    assert.equal(brand.name, "MegaShow");

    assert.equal(capScoreByTypeAndNotes(95, "Organizer (trade show)", "", { isHeuristicMode: true }), 84);
    assert.equal(capScoreByTypeAndNotes(95, "Association (also organizes)", "", { isHeuristicMode: false }), 84);
  });

  it("drops unrelated third-party emails when 2+ organizer/site emails exist", () => {
    const scrape = parseScrapeFromHtml(
      "https://org-site.example",
      "https://org-site.example",
      200,
      `<html><head><title>Org Site Expo</title></head><body>
        <footer>
          <p>info@org-site.example | sales@org-site.example | partner@othercorp.example | booth@thirdparty.example</p>
        </footer>
      </body></html>`
    );
    assert.deepEqual(scrape.emails, ["info@org-site.example", "sales@org-site.example"]);
  });
});
