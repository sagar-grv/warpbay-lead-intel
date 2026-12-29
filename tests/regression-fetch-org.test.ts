import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyWebsite,
  detectSignals,
  finalizeClassifiedRow,
} from "@/lib/classifier";
import {
  cleanEmail,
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

  it("13. sector-list unrelated guard keeps trade show organizer >= 70 and strips leading At/By/From", () => {
    assert.equal(cleanLegalEntityName("At Alpha Trade Fair & Events Pvt. Ltd"), "Alpha Trade Fair & Events Pvt. Ltd");
    assert.equal(cleanLegalEntityName("By Beta Exhibitions LLP"), "Beta Exhibitions LLP");
    assert.equal(cleanLegalEntityName("From Gamma Expos Ltd."), "Gamma Expos Ltd.");

    const scrape = parseScrapeFromHtml(
      "https://sector-expo.example",
      "https://sector-expo.example",
      200,
      `<html><head><title>National Infra & Energy Trade Show 2027</title></head><body>
        <p>Organised by Alpha Trade Fair & Events Pvt. Ltd. Book your stall today and meet hundreds of qualified B2B buyers, industry delegates, manufacturers, and exhibitors from across India and South Asia at our premier annual trade exhibition.</p>
        <footer><p>info@sector-expo.example | +91 95086 84028</p></footer>
      </body></html>`
    );
    const sig = detectSignals(scrape);
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "National Infra & Energy Trade Show 2027",
        rawType: "Organizer",
        eventType: "trade show",
        score: 84,
        organizerName: "At Alpha Trade Fair & Events Pvt. Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Organizes B2B trade shows, exhibitions, and conferences across sectors like Construction, Infrastructure, and Renewable Energy.",
      },
      scrape,
      sig,
      { mode: "llm", quoteVerified: true }
    );
    assert.match(out.type, /^Organizer/);
    assert.ok(out.score >= 70, `Expected >=70, got ${out.score}`);
    assert.equal(out.organizerName, "Alpha Trade Fair & Events Pvt. Ltd");
  });

  it("14. maps own branded events & exhibition management with named own events to Organizer 60-75", () => {
    const s1 = parseScrapeFromHtml(
      "https://branded-agency.example",
      "https://branded-agency.example",
      200,
      `<html><head><title>Spark Agency</title></head><body><p>Event agency producing corporate conferences, executive summits, exhibitions, and brand launches for leading enterprise clients across India, alongside our own branded B2B flagship event series every year with exhibitors and delegates.</p><footer><p>info@branded-agency.example</p></footer></body></html>`
    );
    const out1 = finalizeClassifiedRow(
      {
        companyOrEventName: "Spark Agency",
        rawType: "Event agency",
        eventType: "expo",
        score: 32,
        organizerName: "Spark Agency",
        organizerVerified: true,
        isBrandFallback: true,
        city: "New Delhi",
        state: "Delhi",
        country: "India",
        address: "",
        notes: "Event agency that organizes its own branded events like Sample Tech Expo & Awards.",
      },
      s1,
      detectSignals(s1),
      { mode: "llm", quoteVerified: true }
    );
    assert.match(out1.type, /^Organizer/);
    assert.ok(out1.score >= 60 && out1.score <= 75, `Expected 60-75, got ${out1.score}`);

    const out2 = finalizeClassifiedRow(
      {
        companyOrEventName: "Nova Exhibitions",
        rawType: "Event agency",
        eventType: "exhibition",
        score: 25,
        organizerName: "Nova Exhibitions Pvt. Ltd.",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Mumbai",
        state: "Maharashtra",
        country: "India",
        address: "",
        notes: "Exhibition management company. Organizes specific events like Film Expo and Craft Fair.",
      },
      s1,
      detectSignals(s1),
      { mode: "llm", quoteVerified: true }
    );
    assert.match(out2.type, /^Organizer/);
    assert.ok(out2.score >= 60 && out2.score <= 75, `Expected 60-75, got ${out2.score}`);
  });

  it("15. rejects nav Solutions / Past Partnered Events, strips heading prefix, and rejects double-domain webmaster emails", () => {
    assert.equal(
      cleanLegalEntityName("Meetings Virtual Meeting Solutions Meeting Marketing Solutions Medical Association"),
      ""
    );
    assert.equal(
      cleanLegalEntityName("MORE Training & Development Past Partnered Events Advisory Council"),
      ""
    );
    assert.equal(
      cleanLegalEntityName("Focused Exhibitions and Trade Shows Alpha Beta Exhibition LLP"),
      "Alpha Beta Exhibition LLP"
    );
    assert.equal(cleanEmail("webmaster@site.com.parent.com"), null);
    assert.equal(cleanEmail("hostmaster@site.example"), null);
    assert.equal(cleanEmail("postmaster@site.example"), null);
    assert.equal(cleanEmail("info@site.example"), "info@site.example");
  });

  it("16. TLS error retries plain HTTP and returns consistent Server error verify score 25 when unrecovered", async () => {
    const tried: string[] = [];
    const res = await fetchWithVariantFallback("https://tls-down.example", 4000, {
      lookupDns: async () => [{ address: "93.184.216.34" }],
      fetchUrl: async (u) => {
        tried.push(u);
        const e = new Error("fetch failed") as Error & { cause: { code: string } };
        e.cause = { code: "CERT_HAS_EXPIRED" };
        throw e;
      },
    });
    assert.ok(tried.some((u) => u.startsWith("http://")));
    assert.equal(res.siteStateOverride, "server_error");
    const tlsRow = await classifyWebsite(
      { ...parseScrapeFromHtml("https://tls-down.example", "https://tls-down.example", null, ""), siteState: "server_error", error: res.error },
      { provider: "heuristic" }
    );
    const http500Row = await classifyWebsite(
      parseScrapeFromHtml("https://http500.example", "https://http500.example", 500, ""),
      { provider: "heuristic" }
    );
    assert.equal(tlsRow.score, http500Row.score);
    assert.equal(tlsRow.score, 25);
  });

  it("17. preserves multiple organizer email domains note even when a brand/org exists", () => {
    const scrape = parseScrapeFromHtml(
      "https://joint-show.example",
      "https://joint-show.example",
      200,
      `<html><head><title>Joint Show 2027</title></head><body>
        <p>Annual B2B exhibition. Book your stall.</p>
        <footer><p>info@firstorg.example | sales@secondorg.example</p></footer>
      </body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Joint Show 2027",
        rawType: "Organizer",
        eventType: "trade show",
        score: 80,
        organizerName: "First Org Pvt. Ltd.",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.match(out.notes, /firstorg\.example.*secondorg\.example|secondorg\.example.*firstorg\.example/i);
  });
});
