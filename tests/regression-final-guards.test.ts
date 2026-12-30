import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyWebsite,
  detectSignals,
  finalizeClassifiedRow,
} from "@/lib/classifier";
import {
  cleanLegalEntityName,
  parseScrapeFromHtml,
  sanitizeAddress,
} from "@/lib/scraper";

const pad = (txt: string) =>
  `${txt} Additional overview text covering annual operations, industry engagement, global reach, and standard business information for verification completeness.`;

describe("final generic deterministic negative-evidence guards", () => {
  it("1. body representation evidence omitted from LLM notes still caps at Event agency <= 45", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-rep-body.example",
      "https://sample-rep-body.example",
      200,
      `<html><head><title>Sample Trade Services</title></head><body><p>${pad("We are the official sales office representing foreign trade fairs and international exhibitions across Asia.")}</p><footer><p>info@sample-rep-body.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Trade Services",
        rawType: "Organizer (trade show)",
        eventType: "trade fair",
        score: 84,
        organizerName: "Sample Trade Services",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Gurugram",
        state: "",
        country: "India",
        address: "",
        notes: "Organizes trade fairs and conferences; upcoming events listed.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
  });

  it("2. dotted M.I.C.E. travel & tour agency with ticketing and holidays caps at Event agency <= 45", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-travel-mice.example",
      "https://sample-travel-mice.example",
      200,
      `<html><head><title>Sample Group</title></head><body><p>${pad("Travel, tour, and M.I.C.E. event agency providing custom holidays, ticketing, and conference management services.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Group",
        rawType: "Organizer (expo + conference)",
        eventType: "M.I.C.E Tours",
        score: 66,
        organizerName: "Sample Group",
        organizerVerified: true,
        isBrandFallback: false,
        city: "New Delhi",
        state: "Delhi",
        country: "India",
        address: "",
        notes: "Travel, tour, and M.I.C.E. event agency providing custom holidays, ticketing, and conference management services.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
  });

  it("3. exhibition fabrication agency with not-independent-organizer negation caps <= 30", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-fab.example",
      "https://sample-fab.example",
      200,
      `<html><head><title>Sample Experiential</title></head><body><p>${pad("Exhibition fabrication and stall design agency delivering stand building for corporate events, not an independent organizer.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Experiential",
        rawType: "Organizer",
        eventType: "exhibitions",
        score: 70,
        organizerName: "Sample Experiential Pvt Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Mumbai",
        state: "Maharashtra",
        country: "India",
        address: "",
        notes: "Exhibition fabrication agency for client events, not an independent organizer.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Stall fabrication");
    assert.ok(out.score <= 30, `Expected <=30, got ${out.score}`);
  });

  it("4. venue operator providing facilities for external organizers caps at Venue <= 30", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-centre.example",
      "https://sample-centre.example",
      200,
      `<html><head><title>Metro Exhibition Centre</title></head><body><p>${pad("Exhibition centre and venue operator providing facilities for external organizers rather than a primary trade show organizer.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Metro Exhibition Centre",
        rawType: "Venue + Organizer",
        eventType: "venue",
        score: 75,
        organizerName: "Metro Exhibition Centre Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Hyderabad",
        state: "Telangana",
        country: "India",
        address: "",
        notes: "Venue operator providing facilities for external organizers.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Venue");
    assert.ok(out.score <= 30, `Expected <=30, got ${out.score}`);
  });

  it("5. self-described event agency slogan without own-event evidence caps at Event agency <= 45", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-slogan-agency.example",
      "https://sample-slogan-agency.example",
      200,
      `<html><head><title>Alpha Event Management Agency</title></head><body><p>${pad("Your trusted event management company creating memorable experiences for brands and organizations.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Alpha Event Management Agency",
        rawType: "Organizer",
        eventType: "events",
        score: 68,
        organizerName: "Alpha Events",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Event management agency producing client corporate events.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
  });

  it("6. digital marketing agency with client-list association wording caps at Other company <= 10", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-digital.example",
      "https://sample-digital.example",
      200,
      `<html><head><title>Pixel Digital Agency</title></head><body><p>${pad("Digital marketing agency specializing in SEO, PPC, web design, and social media management. Clients include regional associations.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Pixel Digital Agency",
        rawType: "Association (also organizes)",
        eventType: "marketing",
        score: 48,
        organizerName: "Pixel Digital",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "USA",
        address: "",
        notes: "Digital marketing and SEO agency serving association clients.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Other company");
    assert.ok(out.score <= 10, `Expected <=10, got ${out.score}`);
  });

  it("7. rejects long concatenated client-list organizer strings (>8 words, no legal suffix)", () => {
    assert.equal(
      cleanLegalEntityName("Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda"),
      ""
    );
  });

  it("8. strips leading At / Explore / Discover prefixes from organizer candidates", () => {
    assert.equal(cleanLegalEntityName("At Sample Ventures Inc"), "Sample Ventures Inc");
    assert.equal(cleanLegalEntityName("Explore Alpha Exhibitions LLP"), "Alpha Exhibitions LLP");
    assert.equal(cleanLegalEntityName("Discover Beta Media Pvt. Ltd."), "Beta Media Pvt. Ltd.");
  });

  it("9. strips leading country-name prefix concatenated before clean entity", () => {
    assert.equal(cleanLegalEntityName("Germany Alpha Services GmbH"), "Alpha Services GmbH");
    assert.equal(cleanLegalEntityName("Singapore Beta Events Pte Ltd"), "Beta Events Pte Ltd");
  });

  it("10. drops co-organizer tagline fragments (trusted name / leading name)", () => {
    assert.equal(cleanLegalEntityName("Trusted Name in Exhibitions"), "");
    assert.equal(cleanLegalEntityName("Leading Brand in Events"), "");
    const scrape = parseScrapeFromHtml(
      "https://sample-coorg.example",
      "https://sample-coorg.example",
      200,
      `<html><head><title>Chem Expo 2027</title></head><body><p>${pad("Annual B2B chemical exhibition with book your stall and exhibitor registration open.")}</p><footer><p>info@sample-coorg.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Chem Expo 2027",
        rawType: "Organizer",
        eventType: "trade show",
        score: 85,
        organizerName: "Alpha Services Ltd; Trusted Name",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Ahmedabad",
        state: "Gujarat",
        country: "India",
        address: "",
        notes: "",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.organizerName, "Alpha Services Ltd");
  });

  it("11. strips duplicated organizer/company name prefix from start of Address", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-addr-dup.example",
      "https://sample-addr-dup.example",
      200,
      `<html><head><title>Sample Info Ltd</title></head><body><p>${pad("Annual B2B trade show with exhibitor registration and book your stall.")}</p><footer><p>info@sample-addr-dup.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Info Ltd",
        rawType: "Organizer",
        eventType: "trade show",
        score: 85,
        organizerName: "Sample Info Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Ahmedabad",
        state: "Gujarat",
        country: "India",
        address: "Sample Info Ltd, 12 Business Park, SG Highway, Ahmedabad 380054",
        notes: "",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.address, "12 Business Park, SG Highway, Ahmedabad 380054");
    assert.equal(sanitizeAddress("12 Business Park, SG Highway, Ahmedabad 380054"), "12 Business Park, SG Highway, Ahmedabad 380054");
  });

  it("12. agency with named own recurring B2B expo scores Organizer hybrid 55-72", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-hybrid.example",
      "https://sample-hybrid.example",
      200,
      `<html><head><title>Pulse Concepts</title></head><body><p>${pad("Event agency delivering client projects alongside our flagship B2B event Bharat Sample Expo 2027 with book your stall and exhibitor registration.")}</p><footer><p>Pulse Concepts | info@sample-hybrid.example | New Delhi, India</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Pulse Concepts",
        rawType: "Event agency",
        eventType: "expo",
        score: 30,
        organizerName: "Pulse Concepts",
        organizerVerified: true,
        isBrandFallback: true,
        city: "New Delhi",
        state: "Delhi",
        country: "India",
        address: "",
        notes: "Event agency that organizes its own B2B events.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.match(out.type, /^Organizer/);
    assert.ok(out.score >= 55 && out.score <= 72, `Expected 55-72, got ${out.score}`);
  });

  it("13. agency with mixed B2C and wedding events caps at <= 66", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-mixed.example",
      "https://sample-mixed.example",
      200,
      `<html><head><title>Spark Buzz Events</title></head><body><p>${pad("Event management company producing mixed B2C, lifestyle, art show, and wedding events alongside corporate conferences.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Spark Buzz Events",
        rawType: "Organizer",
        eventType: "mixed events",
        score: 88,
        organizerName: "Spark Buzz Events",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Event agency producing mixed B2C and wedding events.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.ok(out.score <= 66, `Expected <=66, got ${out.score}`);
  });

  it("14. recovers blank organizer from explicit 'organizer is X' evidence in notes", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-recover.example",
      "https://sample-recover.example",
      200,
      `<html><head><title>Global Gifts Fair 2027</title></head><body><p>${pad("Annual B2B gifts trade fair with exhibitor registration and stall booking.")}</p><footer><p>info@parent-exhibit.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Global Gifts Fair 2027",
        rawType: "Organizer",
        eventType: "trade show",
        score: 85,
        organizerName: "",
        organizerVerified: false,
        isBrandFallback: false,
        city: "New Delhi",
        state: "Delhi",
        country: "India",
        address: "",
        notes: "Organizer is Alpha Exhibitions Pvt. Ltd. from email domain mismatch.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.organizerName, "Alpha Exhibitions Pvt. Ltd.");
  });

  it("15. seminar-named conference organizer with generic exhibition keyword caps <= 72", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-sem.example",
      "https://sample-sem.example",
      200,
      `<html><head><title>Apex Seminars</title></head><body><p>${pad("Global B2B technology conferences and summits. Includes occasional exhibition area mentions for sponsors in 2027.")}</p><footer><p>info@sample-sem.example | 10 Main St, London EC4N 7HR, UK</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Apex Seminars",
        rawType: "Organizer (B2B conference)",
        eventType: "Conference / Summit",
        score: 90,
        organizerName: "Apex Seminars Pvt Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "London",
        state: "London",
        country: "UK",
        address: "10 Main St, London EC4N 7HR, UK",
        notes: "Organizer of multiple global technology conferences and summits.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.ok(out.score <= 72, `Expected <=72, got ${out.score}`);
    assert.equal(out.state, "");
  });

  it("16. domain for sale with registrar entity sets Dead / parked <= 5 and blanks organizer & contacts", () => {
    const scrape = parseScrapeFromHtml(
      "https://forsale-sample.example",
      "https://forsale-sample.example",
      200,
      `<html><head><title>Buy this domain</title></head><body><p>This domain is for sale on GoDaddy. Parked domain.</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "forsale-sample.example",
        rawType: "Other company",
        eventType: "",
        score: 20,
        organizerName: "GoDaddy LLC",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Scottsdale",
        state: "AZ",
        country: "USA",
        address: "",
        notes: "Domain for sale / parked domain.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Dead / parked");
    assert.ok(out.score <= 5, `Expected <=5, got ${out.score}`);
    assert.equal(out.organizerName, "");
    assert.deepEqual(out.emails, []);
    assert.equal(out.country, "");
  });

  it("17. clean wedding agency floor lands in Event agency 15-30 (never 0)", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-weddings.example",
      "https://sample-weddings.example",
      200,
      `<html><head><title>Starlight Weddings</title></head><body><p>${pad("Luxury wedding planning agency and corporate events team.")}</p><footer><p>hello@sample-weddings.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Starlight Weddings",
        rawType: "Event agency",
        eventType: "weddings",
        score: 0,
        organizerName: "Starlight Weddings",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Mumbai",
        state: "Maharashtra",
        country: "India",
        address: "",
        notes: "Wedding planning agency.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "heuristic" }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score >= 15 && out.score <= 30, `Expected 15-30, got ${out.score}`);
  });

  it("18. preserves genuine flagship B2B organizer, Association, and Government organizers", async () => {
    const org = parseScrapeFromHtml(
      "https://true-expo-org.example",
      "https://true-expo-org.example",
      200,
      `<html><head><title>National Trade Expo 2027</title></head><body><p>${pad("Organised by Omega Exhibitions Pvt. Ltd. Flagship B2B trade show with book your stall, exhibitor registration, visitor registration, and floor plan.")}</p><footer><p>Omega Exhibitions Pvt. Ltd. | info@true-expo-org.example | +91 22 4000 5678 | Tower B, Mumbai 400051, India</p></footer></body></html>`
    );
    const oRow = await classifyWebsite(org, { provider: "heuristic" });
    assert.match(oRow.type, /^Organizer/);
    assert.ok(oRow.score >= 70);

    const assoc = parseScrapeFromHtml(
      "https://true-assoc-final.example",
      "https://true-assoc-final.example",
      200,
      `<html><head><title>Regional Builders Association 2027</title></head><body><p>${pad("Organised by Regional Builders Association. Annual B2B trade show with exhibitor registration and book your stall.")}</p><footer><p>info@true-assoc-final.example | Pune, Maharashtra, India</p></footer></body></html>`
    );
    const aRow = await classifyWebsite(assoc, { provider: "heuristic" });
    assert.equal(aRow.type, "Association (also organizes)");
    assert.ok(aRow.score >= 70 && aRow.score <= 84);

    const govt = parseScrapeFromHtml(
      "https://true-min.gov.in",
      "https://true-min.gov.in",
      200,
      `<html><head><title>National Industry Fair 2027</title></head><body><p>${pad("Organised by Ministry of Commerce. Exhibitor registration and delegate registration open.")}</p><footer><p>info@true-min.gov.in | New Delhi, India</p></footer></body></html>`
    );
    const gRow = await classifyWebsite(govt, { provider: "heuristic" });
    assert.equal(gRow.type, "Government (also organizes)");
    assert.ok(gRow.score >= 70 && gRow.score <= 84);
  });
});
