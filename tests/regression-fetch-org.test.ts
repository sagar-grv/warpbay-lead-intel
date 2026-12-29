import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyWebsite,
  detectSignals,
  finalizeClassifiedRow,
} from "@/lib/classifier";
import {
  cleanLegalEntityName,
  extractOrganizerBlocks,
  fetchWithVariantFallback,
  parseScrapeFromHtml,
  sanitizeAddress,
} from "@/lib/scraper";

describe("fetch resilience & organizer extraction generic patterns", () => {
  it("1. retries alternate host (non-www <-> www) and alt UA on 403/503/timeout", async () => {
    const seen: Array<{ url: string; ua?: string }> = [];
    const res = await fetchWithVariantFallback("https://sample-host.example", 5000, {
      lookupDns: async () => [{ address: "93.184.216.34" }],
      fetchUrl: async (url, _ms, hdrs) => {
        seen.push({ url, ua: hdrs?.userAgent });
        if (url === "https://sample-host.example") {
          return { status: 403, finalUrl: url, html: "<html><title>Just a moment</title></html>" };
        }
        if (url === "https://www.sample-host.example") {
          return { status: 200, finalUrl: url, html: "<html><title>Recovered</title><body>" + "a".repeat(400) + "</body></html>" };
        }
        return { status: 503, finalUrl: url, html: "" };
      },
    });
    assert.equal(res.fetched?.status, 200);
    assert.equal(res.fetched?.finalUrl, "https://www.sample-host.example");
    assert.ok(seen.length >= 2);
    assert.ok(seen[1].ua, "Expected alternate generic browser UA on retry");
  });

  it("2. distinguishes socket error from DNS dead in type and notes", async () => {
    const sockRes = await fetchWithVariantFallback("https://sock-drop.example", 4000, {
      lookupDns: async () => [{ address: "93.184.216.34" }],
      fetchUrl: async () => {
        const e = new Error("fetch failed") as Error & { cause: { code: string } };
        e.cause = { code: "UND_ERR_SOCKET" };
        throw e;
      },
    });
    assert.equal(sockRes.siteStateOverride, "server_error");
    const row = await classifyWebsite(
      {
        ...parseScrapeFromHtml("https://sock-drop.example", "https://sock-drop.example", null, ""),
        siteState: "server_error",
        error: sockRes.error,
      },
      { provider: "heuristic" }
    );
    assert.match(row.notes, /Socket error/i);
    assert.doesNotMatch(row.notes, /DNS dead/i);
  });

  it("3. rejects sentence/bio organizer fragments (spearheaded, headquartered, committee, lowercase start)", () => {
    assert.equal(cleanLegalEntityName("USA and spearheaded the Regional Film Chamber"), "");
    assert.equal(cleanLegalEntityName("Headquartered in Mumbai since 1998"), "");
    assert.equal(cleanLegalEntityName("Founded by industry leaders in trade"), "");
    assert.equal(cleanLegalEntityName("Organizing Committee Members"), "");
    assert.equal(cleanLegalEntityName("member of global association"), "");
  });

  it("4. rejects navigation concatenations with 3+ nav tokens", () => {
    assert.equal(cleanLegalEntityName("Overview Our Team Our Journey Alliances Services Association"), "");
    assert.equal(cleanLegalEntityName("Videos Our Clients Feedback Books Advisory Council"), "");
    assert.equal(cleanLegalEntityName("Marketing Mailshots Newsletter Sponsorship Articles Social Media Inc"), "");
  });

  it("5. strips repeated short tagline prefixes before legal entity suffix", () => {
    assert.equal(
      cleanLegalEntityName("Exhibitions. Connections. Opportunities. Alpha Expos Pvt. Ltd."),
      "Alpha Expos Pvt. Ltd."
    );
    assert.equal(
      cleanLegalEntityName("Connect. Inspire. Grow. Beta Trade LLP"),
      "Beta Trade LLP"
    );
  });

  it("6. rejects clipped lowercase fragment organizer names", () => {
    assert.equal(cleanLegalEntityName("raa Exhibition"), "");
    assert.equal(cleanLegalEntityName("vents Media Pvt Ltd"), "");
  });

  it("7. never uses lone copyright entity as Organizer Name without corroborating evidence", () => {
    const html = `<html><head><title>Sample Trade Show 2027</title></head><body>
      <p>Annual trade show with exhibitor booths.</p>
      <footer><p>© 2026 Random Footer Holdings Pvt. Ltd. All rights reserved.</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://sample-show.example", "https://sample-show.example", 200, html);
    assert.equal(scrape.organizerCandidate, "");
  });

  it("8. preserves up to 3 joint organizers separated by semicolons", () => {
    const html = `<html><head><title>Joint Summit 2027</title></head><body>
      <p>Jointly organised by Alpha Council, Beta Federation and Gamma Institute.</p>
      <footer><p>info@joint-summit.example</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://joint-summit.example", "https://joint-summit.example", 200, html);
    const parts = (scrape.organizerCandidate || "").split(";").map((s) => s.trim()).filter(Boolean);
    assert.ok(parts.length >= 2 && parts.length <= 3, `Expected 2-3 joint organizers, got: ${scrape.organizerCandidate}`);
    assert.ok(extractOrganizerBlocks("Co-organised by Delta Corp and Epsilon Group").coOrganizers.length >= 1);
  });

  it("9. clears brand organizer when footer has 2 distinct non-free mismatched email domains", () => {
    const html = `<html><head><title>MegaShow</title></head><body>
      <p>Annual B2B trade show. Book your stall. Exhibitor registration open.</p>
      <footer><p>info@partner-one.example | sales@partner-two.example</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://megashow.example", "https://megashow.example", 200, html);
    const sig = detectSignals(scrape);
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "MegaShow",
        rawType: "Organizer",
        eventType: "trade show",
        score: 82,
        organizerName: "MegaShow",
        organizerVerified: true,
        isBrandFallback: true,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "",
      },
      scrape,
      sig,
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.organizerName, "");
    assert.match(out.notes, /Multiple organizer email domains/i);
  });

  it("10. maps own-event hybrid agency with flagship own expo/summit to Organizer 60-75", () => {
    const html = `<html><head><title>Pulse Events Agency</title></head><body>
      <p>Event agency delivering client projects plus our flagship event series Bharat Tech Expo & Awards 2027.</p>
      <footer><p>Pulse Events | info@pulse-agency.example | New Delhi, India</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://pulse-agency.example", "https://pulse-agency.example", 200, html);
    const sig = detectSignals(scrape);
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Pulse Events",
        rawType: "Event agency",
        eventType: "expo",
        score: 32,
        organizerName: "Pulse Events",
        organizerVerified: true,
        isBrandFallback: true,
        city: "New Delhi",
        state: "Delhi",
        country: "India",
        address: "",
        notes: "Event agency that organizes its own B2B events.",
      },
      scrape,
      sig,
      { mode: "llm", quoteVerified: true }
    );
    assert.match(out.type, /^Organizer/);
    assert.ok(out.score >= 60 && out.score <= 75, `Expected 60-75, got ${out.score}`);
  });

  it("11. maps manufacturers association to Association (not Government or Other company)", () => {
    const html = `<html><head><title>Regional Plastics Expo 2027</title></head><body>
      <p>Organised by Regional Plastics Manufacturers Association with government support for policy dialogue. Book your stall.</p>
      <footer><p>info@plastics-expo.example | Hyderabad, Telangana, India</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://plastics-expo.example", "https://plastics-expo.example", 200, html);
    const sig = detectSignals(scrape);
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Regional Plastics Expo 2027",
        rawType: "Other company",
        eventType: "trade show",
        score: 84,
        organizerName: "Regional Plastics Manufacturers Association",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Hyderabad",
        state: "Telangana",
        country: "India",
        address: "",
        notes: "Event organized by Regional Plastics Manufacturers Association.",
      },
      scrape,
      sig,
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Association (also organizes)");
    assert.ok(out.score >= 70 && out.score <= 84);
  });

  it("12. rejects form/CTA/event-date text in Address and clears venue city when HQ not provided", () => {
    assert.equal(
      sanitizeAddress("Company / Organization Primary Sector Select your sector Logistics Tower B"),
      ""
    );
    assert.equal(
      sanitizeAddress("+91-9167364282 Mobile Mail to us Global Conference 18th December 2026 Kolkata"),
      ""
    );
    assert.equal(
      sanitizeAddress("Register Now 12 Main Road, Mumbai 400001"),
      ""
    );

    const scrape = parseScrapeFromHtml(
      "https://venue-hq.example",
      "https://venue-hq.example",
      200,
      `<html><head><title>Conf 2027</title></head><body><p>Held at Grand Expo Centre, Kolkata on 18 December 2026.</p></body></html>`
    );
    const sig = detectSignals(scrape);
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Conf 2027",
        rawType: "Organizer",
        eventType: "conference",
        score: 84,
        organizerName: "Alpha Management LLP",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Kolkata",
        state: "West Bengal",
        country: "India",
        address: "",
        notes: "HQ location is not explicitly provided; Kolkata is the event venue.",
      },
      scrape,
      sig,
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.city, "");
  });
});
