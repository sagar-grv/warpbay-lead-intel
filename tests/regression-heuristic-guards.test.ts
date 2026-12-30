import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyWebsite,
  detectSignals,
  finalizeClassifiedRow,
} from "@/lib/classifier";
import {
  clearModelCooldowns,
  classifyFailureKind,
  runWithModelFallback,
} from "@/lib/llm-fallback";
import {
  cleanLegalEntityName,
  cleanPhone,
  parseScrapeFromHtml,
  sanitizeAddress,
} from "@/lib/scraper";

describe("heuristic & organizer guard generic patterns", () => {
  it("1. LLM rotation labels model 404 as model-404 (not site 404) and summarizes all rotated failures", async () => {
    clearModelCooldowns();
    assert.equal(classifyFailureKind("LLM HTTP 404: model not found"), "model-404");
    const targets = [
      { provider: "groq" as const, model: "m-rate", apiKey: "k1" },
      { provider: "gemini" as const, model: "g-dead", apiKey: "k2" },
      { provider: "nvidia" as const, model: "n-down", apiKey: "k3" },
    ];
    await assert.rejects(
      () =>
        runWithModelFallback(targets, async (t) => {
          if (t.provider === "groq") throw new Error("LLM HTTP 429: rate limit");
          if (t.provider === "gemini") throw new Error("LLM HTTP 404: model not found");
          throw new Error("The operation was aborted due to timeout");
        }),
      /groq:m-rate \(429\).*gemini:g-dead \(model-404\).*nvidia:n-down \(timeout\)/
    );
  });

  it("2. caps heuristic unverified organizer rows at 66 (never 84)", async () => {
    const html = `<html><head><title>Sample Trade Show 2027</title></head><body>
      <p>Annual B2B exhibition and trade fair with exhibitor booths, visitor registration, stall booking, and floor plan for 2027.</p>
      <footer><p>info@sample-unverified.example</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://sample-unverified.example", "https://sample-unverified.example", 200, html);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.ok(row.score <= 66, `Expected heuristic unverified <= 66, got ${row.score}`);
  });

  it("3. rejects testimonial/speaker person-hyphen-association while keeping compound Sci-Tech names", () => {
    assert.equal(cleanLegalEntityName("Jane Doe - National Heart Association"), "");
    assert.equal(cleanLegalEntityName("Speaker John Smith Global Forum"), "");
    assert.equal(cleanLegalEntityName("Sample Sci-Tech Communications"), "Sample Sci-Tech Communications");
  });

  it("4. rejects region-list + contact/sales/distributor organizer strings", () => {
    assert.equal(
      cleanLegalEntityName("Switzerland - Germany - Holland & France contact Alpha GmbH"),
      ""
    );
    assert.equal(cleanLegalEntityName("Singapore Malaysia India sales office Beta Ltd"), "");
  });

  it("5. strips Head Office prefix and resolves concatenated legal entities by domain match", () => {
    const scrape = parseScrapeFromHtml(
      "https://alphaexhibitors.example",
      "https://alphaexhibitors.example",
      200,
      `<html><head><title>Alpha Exhibitors</title></head><body><p>B2B trade fair organizer with upcoming exhibitions, book your stall, and exhibitor registration open for 2027.</p><footer><p>info@alphaexhibitors.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Alpha Exhibitors",
        rawType: "Organizer",
        eventType: "trade show",
        score: 80,
        organizerName: "Head Office Alpha Exhibitors Pvt. Ltd. Beta Event & Advertising Pvt. Ltd",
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
    assert.equal(out.organizerName, "Alpha Exhibitors Pvt. Ltd.");
  });

  it("6. rejects bare unexpanded 2-4 letter acronyms and keeps expanded ones", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-tech.example",
      "https://sample-tech.example",
      200,
      `<html><head><title>Sample Industrial Expo 2027</title></head><body><p>Trade show with exhibitor booths and visitor registration.</p><footer><p>info@sample-tech.example</p></footer></body></html>`
    );
    const unexpanded = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Industrial Expo",
        rawType: "Organizer",
        eventType: "trade show",
        score: 82,
        organizerName: "XYZ",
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
    assert.notEqual(unexpanded.organizerName, "XYZ");

    const expanded = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Industrial Expo (XYZ)",
        rawType: "Organizer",
        eventType: "trade show",
        score: 82,
        organizerName: "XYZ",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Organized by Xtreme Youth Zone (XYZ).",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(expanded.organizerName, "XYZ");
  });

  it("7. rejects ticketing/registration/travel/hotel/payment partner entities as organizer", () => {
    assert.equal(cleanLegalEntityName("SampleTickets"), "");
    assert.equal(cleanLegalEntityName("Sample Ticketing Partner"), "");
    assert.equal(cleanLegalEntityName("Global Travel Partner"), "");
    assert.equal(cleanLegalEntityName("Official Hotel Partner"), "");
  });

  it("8. marks mobile app terms / privacy policy developer organizer as unverified and caps at 66", () => {
    const scrape = parseScrapeFromHtml(
      "https://app-org.example",
      "https://app-org.example",
      200,
      `<html><head><title>Med Expo 2027</title></head><body><p>Annual medical B2B trade fair with exhibitor registration and stall booking across multiple Indian cities.</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Med Expo",
        rawType: "Organizer",
        eventType: "trade show",
        score: 84,
        organizerName: "Sample Infotech OPC Pvt Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "",
        address: "",
        notes: "Organizer is Sample Infotech OPC Pvt Ltd as per mobile app terms.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.organizerVerified, false);
    assert.ok(out.score <= 66, `Expected <=66, got ${out.score}`);
    assert.match(out.notes, /unverified/i);
  });

  it("9. rejects navigation/skip-link/supporting-association text as Address", () => {
    assert.equal(
      sanitizeAddress("Interested In Expo 2025 Skip to content Toggle navigation Home Organiser Why Expo Supporting Association Event Promotion"),
      ""
    );
  });

  it("10. strips leading Location label and trailing call/email Join Our Community CTA text from Address", () => {
    assert.equal(
      sanitizeAddress("Location Acme Media Pvt. Ltd. D-1, Block A, Sector 10, New Delhi - 110024 call +91 99535 31461 email Join Our Commun"),
      "Acme Media Pvt. Ltd. D-1, Block A, Sector 10, New Delhi - 110024"
    );
  });

  it("11. separates HQ city from venue address when notes state organizer HQ differs from venue city", () => {
    const scrape = parseScrapeFromHtml(
      "https://venue-sep.example",
      "https://venue-sep.example",
      200,
      `<html><head><title>Photonics Sample Trade Show 2027</title></head><body><p>Leading international B2B trade show hosted at Metro Exhibition Centre, Bengaluru featuring laser technology, optical systems, and photonics manufacturers from across Asia and Europe. Book your stall today and meet hundreds of qualified industrial buyers.</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Photonics Sample 2027",
        rawType: "Organizer",
        eventType: "trade show",
        score: 88,
        organizerName: "Sample Trade Fairs India Pvt. Ltd.",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Bengaluru",
        state: "Karnataka",
        country: "India",
        address: "10th Mile, Main Road, Bengaluru, 562123",
        notes: "The event venue is Metro Exhibition Centre, Bengaluru, while the organizer HQ is in Mumbai.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.address, "");
    assert.equal(out.city, "Mumbai");
    assert.match(out.notes, /venue address excluded/i);
  });

  it("12. Supporting Association does not flip private Pvt Ltd organizer to Association", () => {
    const scrape = parseScrapeFromHtml(
      "https://priv-expo.example",
      "https://priv-expo.example",
      200,
      `<html><head><title>Sample Plast Expo 2027</title></head><body><p>Organised by Alpha Exhibitors Pvt. Ltd. Supporting Association partner listed in sidebar. Book your stall and register as exhibitor for our premier annual B2B plastics and manufacturing exhibition featuring 300+ booths and trade delegates nationwide.</p><footer><p>info@priv-expo.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Plast Expo 2027",
        rawType: "Association (also organizes)",
        eventType: "trade show",
        score: 76,
        organizerName: "Alpha Exhibitors Pvt. Ltd.",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Alpha Exhibitors Pvt. Ltd. is the organizer with supporting association partner.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.match(out.type, /^Organizer/);
  });

  it("13. society organizer collaborating with government tourism dept maps to Association, not Government", () => {
    const scrape = parseScrapeFromHtml(
      "https://tourism-soc.example",
      "https://tourism-soc.example",
      200,
      `<html><head><title>State Travel Expo 2027</title></head><body><p>Organized by Sample Tourism Society in collaboration with State Tourism Department. Exhibitor registration open.</p><footer><p>info@tourism-soc.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "State Travel Expo 2027",
        rawType: "Government (also organizes)",
        eventType: "trade show",
        score: 84,
        organizerName: "Sample Tourism Society",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Bengaluru",
        state: "Karnataka",
        country: "India",
        address: "",
        notes: "Organized by Sample Tourism Society in collaboration with State Tourism Department.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Association (also organizes)");
  });

  it("14. representation agency without own B2B series caps at Event agency 32-45", () => {
    const scrape = parseScrapeFromHtml(
      "https://rep-agency.example",
      "https://rep-agency.example",
      200,
      `<html><head><title>Sample Exhibitions & Marketing</title></head><body><p>Representation agency and India representative for foreign trade promotion bodies, representing international events across multiple industries with pavilion sales.</p><footer><p>info@rep-agency.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Exhibitions & Marketing",
        rawType: "Organizer",
        eventType: "trade fair",
        score: 72,
        organizerName: "Sample Exhibitions & Marketing Services",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Gurugram",
        state: "Haryana",
        country: "India",
        address: "",
        notes: "Operates as a representation agency for foreign trade promotion bodies.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score >= 32 && out.score <= 45, `Expected 32-45, got ${out.score}`);
  });

  it("15. media subsidiary organizing events maps to Media + Events 55-69", () => {
    const scrape = parseScrapeFromHtml(
      "https://media-sub.example",
      "https://media-sub.example",
      200,
      `<html><head><title>Digital Sample</title></head><body><p>Digital products and media company offering digital publishing, daily industry news, deep research products, editorial reports, and curated executive industry summits throughout the year across major business hubs worldwide.</p><footer><p>info@media-sub.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Digital Sample",
        rawType: "Organizer",
        eventType: "summit",
        score: 74,
        organizerName: "Sample Media Ventures Pvt. Ltd.",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "",
        address: "",
        notes: "Digital products and media company (subsidiary of Parent Media Ltd) that organizes events alongside digital publishing and research products.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Media + Events");
    assert.ok(out.score >= 55 && out.score <= 69, `Expected 55-69, got ${out.score}`);
  });

  it("16. trust/social/wellness organization caps at <= 32", () => {
    const scrape = parseScrapeFromHtml(
      "https://wellness-trust.example",
      "https://wellness-trust.example",
      200,
      `<html><head><title>Wellness Trust</title></head><body><p>Charitable trust promoting wellness, yoga, and sustainable living through annual community gatherings.</p><footer><p>info@wellness-trust.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Wellness Trust",
        rawType: "Organizer",
        eventType: "conference",
        score: 60,
        organizerName: "Wellness Trust",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Entity is a trust/social organization promoting wellness and sustainable living rather than a dedicated B2B trade show.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.doesNotMatch(out.type, /^Organizer/);
    assert.ok(out.score <= 32, `Expected <=32, got ${out.score}`);
  });

  it("17. explicit exhibition organizer evidence beats stray stall keywords", () => {
    const scrape = parseScrapeFromHtml(
      "https://parent-org.example",
      "https://parent-org.example",
      200,
      `<html><head><title>Alpha Trade Fair Organizers</title></head><body><p>Leading exhibition organizer and trade fair organizer running annual B2B expos. Stall booking and exhibitor registration open for 2027.</p><footer><p>Organised by Alpha Exhibitors Pvt. Ltd. | info@parent-org.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Alpha Trade Fair Organizers",
        rawType: "Stall fabrication",
        eventType: "trade show",
        score: 0,
        organizerName: "Alpha Exhibitors Pvt. Ltd.",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Parent organizer running multiple B2B trade fairs.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "heuristic" }
    );
    assert.notEqual(out.type, "Stall fabrication");
  });

  it("18. rejects malformed glued country code phones and strips spaced slash extensions", () => {
    assert.equal(cleanPhone("+9422255221"), null);
    assert.equal(cleanPhone("+91 990-904 1613 / 18"), "+91 990-904 1613");
  });

  it("19. rejects placeholder sequential phone patterns (1234, 4000 1234, 12345, 00000, 99999)", () => {
    assert.equal(cleanPhone("+91 11 4000 1234"), null);
    assert.equal(cleanPhone("+91 22 5555 1234"), null);
    assert.equal(cleanPhone("+91 98111 12345"), null);
    assert.equal(cleanPhone("+91 98000 00000"), null);
    assert.equal(cleanPhone("+91 99999 88888"), null);
  });

  it("20. recovers thin HTML association/network sites into Association 30-45 (not Not checked 15)", async () => {
    const scrape = parseScrapeFromHtml(
      "https://thin-network.example",
      "https://thin-network.example",
      200,
      `<html><head><title>National HR Network</title></head><body><div id="root"></div></body></html>`
    );
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.type, "Association (also organizes)");
    assert.ok(row.score >= 30 && row.score <= 45, `Expected 30-45, got ${row.score}`);
    assert.match(row.notes, /Thin HTML/i);
  });

  it("21. populates joint organizers from notes 'co-organized by X and Y' as 'X; Y'", () => {
    const scrape = parseScrapeFromHtml(
      "https://joint-fair.example",
      "https://joint-fair.example",
      200,
      `<html><head><title>Joint Expo 2027</title></head><body><p>International B2B trade show. Book your stall.</p><footer><p>info@firstorg.example | sales@secondorg.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Joint Expo 2027",
        rawType: "Organizer",
        eventType: "trade show",
        score: 84,
        organizerName: "",
        organizerVerified: false,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "",
        address: "",
        notes: "Co-organized by Alpha Fair Corp and Beta Expo Group.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.organizerName, "Alpha Fair Corp; Beta Expo Group");
  });

  it("22. prefers Indian subsidiary over parent GmbH when subsidiary evidence exists", () => {
    const scrape = parseScrapeFromHtml(
      "https://globalfair-india.example",
      "https://globalfair-india.example",
      200,
      `<html><head><title>GlobalFair India</title></head><body><p>Subsidiary organizing trade fairs in India. Book your stall.</p><footer><p>GlobalFair India Pvt. Ltd. | info@globalfair-india.in | Tower 1, Gurugram, Haryana 122002, India</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "GlobalFair India",
        rawType: "Organizer",
        eventType: "trade show",
        score: 90,
        organizerName: "GlobalFair GmbH",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Gurugram",
        state: "Haryana",
        country: "India",
        address: "Tower 1, Gurugram, Haryana 122002, India",
        notes: "Subsidiary of GlobalFair GmbH organizing international trade fairs.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.organizerName, "GlobalFair India Pvt. Ltd");
    assert.match(out.notes, /GlobalFair GmbH/i);
  });

  it("23. rejects inner-hyphen, Mc, and O' testimonial person names before spaced hyphen", () => {
    assert.equal(cleanLegalEntityName("Zara Al-Rashid - Global Heart Association"), "");
    assert.equal(cleanLegalEntityName("David McArthur - Regional Medical Institute"), "");
    assert.equal(cleanLegalEntityName("Liam O'Connor - National University"), "");
    assert.equal(cleanLegalEntityName("Bio-Pharma Exhibitions Pvt. Ltd."), "Bio-Pharma Exhibitions Pvt. Ltd.");
  });

  it("24. rejects bare acronym when only stray 'association' appears in body text", () => {
    const scrape = parseScrapeFromHtml(
      "https://ind-expo.example",
      "https://ind-expo.example",
      200,
      `<html><head><title>IndExpo Trade Fair 2027</title></head><body><p>Major industrial exhibition with 200+ booths. Members of an industry association attended our past conference sessions. Book your stall today.</p><footer><p>info@ind-expo.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "IndExpo Trade Fair",
        rawType: "Organizer",
        eventType: "trade show",
        score: 88,
        organizerName: "ZXQ",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Thane",
        state: "Maharashtra",
        country: "India",
        address: "",
        notes: "Trade show organizer with regional offices.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.notEqual(out.organizerName, "ZXQ");
  });

  it("25. finalizer maps Association/industry-body identity to Association (also organizes) even if LLM says Organizer", () => {
    const scrape = parseScrapeFromHtml(
      "https://media-assoc.example",
      "https://media-assoc.example",
      200,
      `<html><head><title>Sample Media Association</title></head><body><p>National trade association organizing pavilions and B2B delegations at international markets worldwide throughout 2027 for member studios and creators.</p><footer><p>secretary@media-assoc.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Media Association of India",
        rawType: "Organizer (B2B conference)",
        eventType: "conference",
        score: 86,
        organizerName: "Sample Media Association of India",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Bengaluru",
        state: "Karnataka",
        country: "India",
        address: "",
        notes: "National trade association organizing pavilions and B2B delegations. Operates as an industry body.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Association (also organizes)");
    assert.ok(out.score <= 84, `Expected <=84, got ${out.score}`);
  });

  it("26. rejects C/o travel partner as organizer and prefers society identity (never Government)", () => {
    const scrape = parseScrapeFromHtml(
      "https://state-travel.example",
      "https://state-travel.example",
      200,
      `<html><head><title>State International Travel Expo 2027</title></head><body><p>Hosted by State Tourism Society in collaboration with State Tourism Department. Exhibitor registration open for 2027 B2B travel trade show with hosted buyers.</p><footer><p>C/o. Horizon Travels Pvt Ltd., 2nd Floor, Main Road, Bengaluru 560001, India</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "State International Travel Expo 2027",
        rawType: "Government (also organizes)",
        eventType: "trade show",
        score: 84,
        organizerName: "Horizon Travels Pvt Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Bengaluru",
        state: "Karnataka",
        country: "India",
        address: "C/o. Horizon Travels Pvt Ltd., 2nd Floor, Main Road, Bengaluru 560001, India",
        notes: "Event organized in collaboration with State Tourism Department.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Association (also organizes)");
    assert.doesNotMatch(out.organizerName, /Travels/i);
  });

  it("27. blanks venue address and city without explicit HQ note when address/notes indicate venue", () => {
    const scrape = parseScrapeFromHtml(
      "https://photonics-sample.example",
      "https://photonics-sample.example",
      200,
      `<html><head><title>Sample Photonics Fair 2027</title></head><body><p>Leading international B2B trade fair hosted at Metro Exhibition Centre in Bengaluru featuring laser technology and optics manufacturers from 30 countries worldwide.</p><footer><p>info@photonics-sample.example | +91 22 4255 4700</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Photonics Fair 2027",
        rawType: "Organizer",
        eventType: "trade show",
        score: 90,
        organizerName: "EuroFair GmbH",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Bengaluru",
        state: "",
        country: "India",
        address: "10th Mile, Tumkur Main Road, Bengaluru, 562123",
        notes: "Event venue is Metro Exhibition Centre in Bengaluru.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.address, "");
    assert.equal(out.city, "");
    assert.equal(out.state, "");
  });

  it("28. flagship event evidence overrides stall fabrication/agency wording into Organizer hybrid 55-84", () => {
    const scrape = parseScrapeFromHtml(
      "https://flagship-agency.example",
      "https://flagship-agency.example",
      200,
      `<html><head><title>Apex Exhibitors Pvt. Ltd.</title></head><body><p>Full-service advertising, PR, stall fabrication, and event execution agency. We also own and run flagship events including AgriTrade Expo every year with 400+ exhibitors and B2B buyers.</p><footer><p>info@flagship-agency.example | +91 98228 42265 | Media House, Gangapur Road, Nashik 422013, India</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Apex Exhibitors Pvt. Ltd.",
        rawType: "Stall fabrication",
        eventType: "agency",
        score: 19,
        organizerName: "Apex Exhibitors Pvt. Ltd.",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Nashik",
        state: "Maharashtra",
        country: "India",
        address: "Media House, Gangapur Road, Nashik 422013, India",
        notes: "Agency provides stall fabrication and event execution. Lists flagship events like AgriTrade Expo.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.match(out.type, /^Organizer/);
    assert.ok(out.score >= 55 && out.score <= 84, `Expected 55-84, got ${out.score}`);
  });

  it("29. Business Media entity running conferences/exhibitions caps at Media + Events <= 69", () => {
    const scrape = parseScrapeFromHtml(
      "https://bizmedia-sample.example",
      "https://bizmedia-sample.example",
      200,
      `<html><head><title>Horizon Worldwide Business Media Pvt Ltd</title></head><body><p>Professional B2B conference, summit, and exhibition organizer delivering business intelligence and executive networking events worldwide across core enterprise sectors.</p><footer><p>info@bizmedia-sample.example | +91 99535 31461 | D-1, Block A, New Delhi 110024</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Horizon Worldwide Business Media Pvt Ltd",
        rawType: "Organizer (trade show)",
        eventType: "conferences",
        score: 76,
        organizerName: "Horizon Worldwide Business Media Pvt Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "New Delhi",
        state: "Delhi",
        country: "India",
        address: "D-1, Block A, New Delhi 110024",
        notes: "Professional B2B conference and exhibition organizer.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Media + Events");
    assert.ok(out.score >= 55 && out.score <= 69, `Expected 55-69, got ${out.score}`);
  });
});
