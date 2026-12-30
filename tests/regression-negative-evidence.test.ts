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
  cleanPhone,
  parseScrapeFromHtml,
  sanitizeAddress,
} from "@/lib/scraper";

const longBody = (txt: string) =>
  `${txt} Additional overview text describing services, annual activities, global partnerships, contact channels, and industry participation across business sectors for verification completeness.`;

describe("negative-evidence override generic guards", () => {
  it("1. representation company in organizer name with blank notes caps at Event agency <= 45 (heuristic too)", async () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-rep.example",
      "https://sample-rep.example",
      200,
      `<html><head><title>Sample Travel Representation Company</title></head><body><p>${longBody("Global tourism and travel representation company connecting international exhibitors and delegates.")}</p><footer><p>Sample Travel Representation Company | +91 98105 42207</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Travel Representation Company",
        rawType: "Organizer (trade show)",
        eventType: "events",
        score: 66,
        organizerName: "Sample Travel Representation Company",
        organizerVerified: true,
        isBrandFallback: false,
        city: "New Delhi",
        state: "Delhi",
        country: "India",
        address: "",
        notes: "",
      },
      scrape,
      detectSignals(scrape),
      { mode: "heuristic" }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
  });

  it("2. event agency/representative for foreign trade fairs rather than owning primary events caps <= 45", () => {
    const scrape = parseScrapeFromHtml(
      "https://foreign-rep.example",
      "https://foreign-rep.example",
      200,
      `<html><head><title>Sample Trade Services</title></head><body><p>${longBody("Event agency and representative for foreign trade fairs in India.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Trade Services",
        rawType: "Organizer (trade show)",
        eventType: "trade fair",
        score: 72,
        organizerName: "Sample Trade Services",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Acts as an event agency/representative for foreign trade fairs rather than owning the primary events.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
  });

  it("3. PCO with association management services maps to Event agency <= 45 (not Association)", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-pco.example",
      "https://sample-pco.example",
      200,
      `<html><head><title>Sample Events</title></head><body><p>${longBody("Professional conference organizer providing congress management services and association management services.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Events",
        rawType: "Association (also organizes)",
        eventType: "conference",
        score: 72,
        organizerName: "Association Management Society",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Hyderabad",
        state: "Telangana",
        country: "India",
        address: "",
        notes: "Sample Events is a professional conference organizer (PCO) providing association management services.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
    assert.equal(out.organizerName, "");
  });

  it("4. event management agency for associations and hospitals caps at Event agency <= 45", () => {
    const scrape = parseScrapeFromHtml(
      "https://med-agency.example",
      "https://med-agency.example",
      200,
      `<html><head><title>Sample Med Agency</title></head><body><p>${longBody("Specialized event management agency for medical associations, hospitals, and pharmaceutical partners.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Med Agency",
        rawType: "Organizer (expo + conference)",
        eventType: "medical conferences",
        score: 72,
        organizerName: "Sample Med Infomedia Pvt. Ltd.",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Mumbai",
        state: "Maharashtra",
        country: "India",
        address: "",
        notes: "Operates as a specialized event management agency for medical associations, hospitals, and pharmaceutical partners.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
  });

  it("5. travel, MICE, tours, and wedding planning agency caps at Event agency <= 45", () => {
    const scrape = parseScrapeFromHtml(
      "https://mice-wed.example",
      "https://mice-wed.example",
      200,
      `<html><head><title>Sample Group</title></head><body><p>${longBody("Travel, MICE, and event agency providing tours, conferences, and wedding planning services.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Group",
        rawType: "Organizer (expo + conference)",
        eventType: "MICE Tours",
        score: 66,
        organizerName: "Sample Group",
        organizerVerified: true,
        isBrandFallback: false,
        city: "New Delhi",
        state: "Delhi",
        country: "India",
        address: "",
        notes: "Professional travel, MICE, and event agency providing tours, conferences, and wedding planning services.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
  });

  it("6. venue provider rather than direct organizer caps at Venue <= 30", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-venue.example",
      "https://sample-venue.example",
      200,
      `<html><head><title>Sample Center</title></head><body><p>${longBody("Large exhibition center operator and venue provider hosting events.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Center",
        rawType: "Organizer (B2B expo)",
        eventType: "exhibitions",
        score: 66,
        organizerName: "Explore Engineering Division",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Mumbai",
        state: "Maharashtra",
        country: "India",
        address: "",
        notes: "Operates the City Exhibition Center, acting as a venue provider rather than a direct trade show organizer.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Venue");
    assert.ok(out.score <= 30, `Expected <=30, got ${out.score}`);
    assert.equal(out.organizerName, "");
  });

  it("7. consultancy hosting webinars with explicit negation caps at <= 30", () => {
    const scrape = parseScrapeFromHtml(
      "https://sample-consult.example",
      "https://sample-consult.example",
      200,
      `<html><head><title>Sample Engineering LLP</title></head><body><p>${longBody("Engineering consultancy firm that occasionally hosts webinars for clients.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Engineering LLP",
        rawType: "Organizer (trade show)",
        eventType: "webinar",
        score: 66,
        organizerName: "Sample Engineering LLP",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Vadodara",
        state: "Gujarat",
        country: "India",
        address: "",
        notes: "Sample Engineering LLP is a consultancy firm that occasionally hosts webinars, not a B2B trade show or exhibition organizer.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.ok(out.score <= 30, `Expected <=30, got ${out.score}`);
    assert.doesNotMatch(out.type, /^Organizer/);
  });

  it("8. internal member-only association conferences cap at Association <= 45", () => {
    const scrape = parseScrapeFromHtml(
      "https://member-assoc.example",
      "https://member-assoc.example",
      200,
      `<html><head><title>Regional Conference Association</title></head><body><p>${longBody("Regional body organizing internal meetings and member-only conferences for its members.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Regional Conference Association",
        rawType: "Association (also organizes)",
        eventType: "conference",
        score: 72,
        organizerName: "Regional Conference Association",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Association that organizes internal meetings and conferences for its members.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Association (also organizes)");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
  });

  it("9. private company organizing events for government agencies stays Organizer, NOT Government", () => {
    const scrape = parseScrapeFromHtml(
      "https://edu-events.example",
      "https://edu-events.example",
      200,
      `<html><head><title>Sample Education Events Pvt. Ltd.</title></head><body><p>${longBody("Specialized organizer of education exhibitions and career fairs with exhibitor booths and upcoming 2027 dates.")}</p><footer><p>info@edu-events.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Education Events Pvt. Ltd.",
        rawType: "Government (also organizes)",
        eventType: "exhibition",
        score: 84,
        organizerName: "Sample Education Events Pvt. Ltd.",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Guwahati",
        state: "Assam",
        country: "India",
        address: "",
        notes: "Specialized organizer organizing events for international government agencies.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.notEqual(out.type, "Government (also organizes)");
    assert.match(out.type, /^Organizer/);
  });

  it("10. private legal entity (Pvt Ltd) stays Organizer even with association/seminar text", () => {
    const scrape = parseScrapeFromHtml(
      "https://priv-seminars.example",
      "https://priv-seminars.example",
      200,
      `<html><head><title>Apex Seminars Pvt Ltd</title></head><body><p>${longBody("Organizes technical conferences and leadership summits across global cities with upcoming 2027 dates.")}</p><footer><p>info@priv-seminars.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Apex Seminars Pvt Ltd",
        rawType: "Association (also organizes)",
        eventType: "conference",
        score: 84,
        organizerName: "Apex Seminars Pvt Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "London",
        state: "",
        country: "UK",
        address: "",
        notes: "Private seminar organizer offering conferences in 2027.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.notEqual(out.type, "Association (also organizes)");
    assert.ok(out.score <= 72, `Expected seminar <=72 without expo, got ${out.score}`);
  });

  it("11. rejects repeated partner-label organizer concatenation", () => {
    assert.equal(cleanLegalEntityName("Partner Outdoor Partner Media Partner Supporting Association"), "");
    assert.equal(cleanLegalEntityName("Official Partner Media Partner"), "");
  });

  it("12. rejects navigation-imperative organizer concatenations", () => {
    assert.equal(cleanLegalEntityName("Explore Engineering Division"), "");
    assert.equal(cleanLegalEntityName("Discover Our Businesses"), "");
    assert.equal(cleanLegalEntityName("Our Companies Group"), "");
    assert.equal(cleanLegalEntityName("View All Divisions"), "");
  });

  it("13. rejects biography sentence-fragment organizer strings", () => {
    assert.equal(cleanLegalEntityName("Her tenure as medical information director at the Palo Alto Foundation"), "");
    assert.equal(cleanLegalEntityName("His role as director at Global Corp"), "");
    assert.equal(cleanLegalEntityName("She worked as lead advisor"), "");
  });

  it("14. splits slash-joined parent/subsidiary organizer pairs to a single matching entity", () => {
    const scrape = parseScrapeFromHtml(
      "https://fair-asia.example",
      "https://fair-asia.example",
      200,
      `<html><head><title>EuroFair Asia Pacific</title></head><body><p>${longBody("International trade fair organizer in Singapore with exhibitor registration open.")}</p><footer><p>info@fair-asia.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "EuroFair Asia Pacific",
        rawType: "Organizer",
        eventType: "trade show",
        score: 90,
        organizerName: "EuroFair (Singapore) / EuroFair GmbH",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Singapore",
        state: "",
        country: "Singapore",
        address: "30 Raffles Place, Singapore 048622",
        notes: "",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.doesNotMatch(out.organizerName, /\//);
    assert.equal(out.organizerName, "EuroFair (Singapore)");
  });

  it("15. cuts Address at inline T:/E:/view on map and second office labels", () => {
    const cleaned = sanitizeAddress(
      "Po. Box: 80260 409/410, Lulu Building, Al Muteena St., Deira, Dubai. T : +971 4 2970 512 E : view on map Alpha Media India C-212, 2nd floor Tower B"
    );
    assert.doesNotMatch(cleaned, /T\s*:|view\s+on\s+map|Alpha\s+Media\s+India|\+971/i);
    assert.match(cleaned, /Lulu Building/i);
  });

  it("16. drops duplicated email local-part and invalid NANP +1 phones while keeping real Gmail", () => {
    assert.equal(cleanEmail("adminadmin@sample.example"), null);
    assert.equal(cleanEmail("infoinfo@sample.example"), null);
    assert.equal(cleanEmail("testtest@sample.example"), null);
    assert.equal(cleanEmail("contact@gmail.com"), "contact@gmail.com");
    assert.equal(cleanPhone("+1-800-456-478-23"), null);
    assert.equal(cleanPhone("+1-212-555-0199"), "+1-212-555-0199");
  });

  it("17. Not checked row blanks unsupported city/location", () => {
    const scrape = parseScrapeFromHtml(
      "https://thin-js.example",
      "https://thin-js.example",
      200,
      `<html><head><title>Sample Portal</title></head><body><div id="root"></div></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Portal",
        rawType: "Not checked",
        eventType: "",
        score: 15,
        organizerName: "Some Random Co",
        organizerVerified: false,
        isBrandFallback: false,
        city: "Chennai",
        state: "Tamil Nadu",
        country: "India",
        address: "",
        notes: "",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Not checked");
    assert.equal(out.city, "");
    assert.equal(out.state, "");
    assert.equal(out.country, "");
    assert.equal(out.organizerName, "");
  });

  it("18. hijacked/gambling domain caps at <= 5 and blanks organizer, emails, phones, and location", () => {
    const scrape = parseScrapeFromHtml(
      "https://hijacked-sample.example",
      "https://hijacked-sample.example",
      200,
      `<html><head><title>Expo Site</title></head><body><p>${longBody("Online gambling and esports misuse page.")}</p><footer><p>wj@unrelated.edu.cn | 025-85811382</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Unrelated University",
        rawType: "Other company",
        eventType: "",
        score: 15,
        organizerName: "Unrelated University",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Nanjing",
        state: "",
        country: "China",
        address: "",
        notes: "The website domain is hijacked/misused to host gambling/esports content.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.ok(out.score <= 5, `Expected <=5, got ${out.score}`);
    assert.equal(out.organizerName, "");
    assert.deepEqual(out.emails, []);
    assert.deepEqual(out.phones, []);
    assert.equal(out.city, "");
    assert.equal(out.country, "");
  });

  it("19. genuine flagship B2B organizer with agency wording is still preserved", () => {
    const scrape = parseScrapeFromHtml(
      "https://flagship-true.example",
      "https://flagship-true.example",
      200,
      `<html><head><title>Alpha Expo Group</title></head><body><p>${longBody("We organize flagship events with book your stall, exhibitor registration, and dated 2027 trade shows alongside event execution services.")}</p><footer><p>Alpha Expo Pvt. Ltd. | info@flagship-true.example | +91 98228 42265 | Tower 1, Mumbai 400001</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Alpha Expo Group",
        rawType: "Organizer (expo + conference)",
        eventType: "trade show",
        score: 78,
        organizerName: "Alpha Expo Pvt. Ltd.",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Mumbai",
        state: "Maharashtra",
        country: "India",
        address: "Tower 1, Mumbai 400001",
        notes: "Agency running flagship events including AgriTrade Expo 2027.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.match(out.type, /^Organizer/);
    assert.ok(out.score >= 70 && out.score <= 95, `Expected 70-95, got ${out.score}`);
  });

  it("20. genuine Association and Government organizers are preserved in heuristic & LLM modes", async () => {
    const assoc = parseScrapeFromHtml(
      "https://true-assoc.example",
      "https://true-assoc.example",
      200,
      `<html><head><title>National Metals Association 2027</title></head><body><p>${longBody("Organised by National Metals Association. Annual B2B trade exhibition with exhibitor registration and book your stall.")}</p><footer><p>info@true-assoc.example | Mumbai, Maharashtra, India</p></footer></body></html>`
    );
    const aRow = await classifyWebsite(assoc, { provider: "heuristic" });
    assert.equal(aRow.type, "Association (also organizes)");
    assert.ok(aRow.score >= 70 && aRow.score <= 84);

    const govt = parseScrapeFromHtml(
      "https://true-dept.gov.in",
      "https://true-dept.gov.in",
      200,
      `<html><head><title>State Industrial Expo 2027</title></head><body><p>${longBody("Organised by Department of Commerce, Ministry of Industry. Exhibitor registration and delegate registration open.")}</p><footer><p>info@true-dept.gov.in | New Delhi, India</p></footer></body></html>`
    );
    const gRow = await classifyWebsite(govt, { provider: "heuristic" });
    assert.equal(gRow.type, "Government (also organizes)");
    assert.ok(gRow.score >= 70 && gRow.score <= 84);
  });

  it("21. resets LLM-returned Association type on private Pvt Ltd entity with conference evidence", () => {
    const scrape = parseScrapeFromHtml(
      "https://priv-conf.example",
      "https://priv-conf.example",
      200,
      `<html><head><title>Apex Global Conferences</title></head><body><p>${longBody("Private organizer running multiple global B2B technology conferences and summits with dated 2027 editions.")}</p><footer><p>info@priv-conf.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Apex Global Conferences",
        rawType: "Association (also organizes)",
        eventType: "Conference / Summit",
        score: 84,
        organizerName: "Apex Conferences Pvt Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "London",
        state: "",
        country: "UK",
        address: "",
        notes: "Organizer of multiple global B2B technology conferences and summits.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.notEqual(out.type, "Association (also organizes)");
    assert.match(out.type, /^Organizer/);
  });

  it("22. resets LLM-returned Government type on private entity organizing for government clients", () => {
    const scrape = parseScrapeFromHtml(
      "https://priv-govclient.example",
      "https://priv-govclient.example",
      200,
      `<html><head><title>Nova Exhibitions LLP</title></head><body><p>${longBody("Exhibition company organizing education exhibitions and career fairs for government clients and agencies.")}</p><footer><p>info@priv-govclient.example</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Nova Exhibitions LLP",
        rawType: "Government (also organizes)",
        eventType: "exhibition",
        score: 84,
        organizerName: "Nova Exhibitions LLP",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Pune",
        state: "Maharashtra",
        country: "India",
        address: "",
        notes: "Organizes exhibitions for international government clients.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.notEqual(out.type, "Government (also organizes)");
    assert.match(out.type, /^Organizer/);
  });

  it("23. seminar-named conference organizer without expo caps at <= 72", () => {
    const scrape = parseScrapeFromHtml(
      "https://apex-seminars.example",
      "https://apex-seminars.example",
      200,
      `<html><head><title>Apex Seminars</title></head><body><p>${longBody("Global B2B technology conferences and leadership summits across Europe and Asia with 2027 dates.")}</p><footer><p>info@apex-seminars.example | 10 Main Street, London EC4N 7HR, UK</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Apex Seminars",
        rawType: "Association (also organizes)",
        eventType: "Conference / Summit",
        score: 84,
        organizerName: "Apex Seminars Pvt Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "London",
        state: "",
        country: "UK",
        address: "10 Main Street, London EC4N 7HR, UK",
        notes: "Organizer of multiple B2B technology conferences and summits.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.notEqual(out.type, "Association (also organizes)");
    assert.ok(out.score <= 72, `Expected <=72, got ${out.score}`);
  });

  it("24. catches agency representing foreign trade fairs verb form and caps at Event agency <= 45", () => {
    const scrape = parseScrapeFromHtml(
      "https://agency-rep.example",
      "https://agency-rep.example",
      200,
      `<html><head><title>Sample Marketing</title></head><body><p>${longBody("Event and marketing agency representing foreign trade fairs and international exhibitions.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Marketing",
        rawType: "Organizer (trade show)",
        eventType: "Exhibitions",
        score: 72,
        organizerName: "Sample Marketing Services",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Operates as an event and marketing agency representing foreign trade fairs and organizing events.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
  });

  it("25. catches 'representing international event organizers' verb form and ignores ordinary legal representative", () => {
    const scrape = parseScrapeFromHtml(
      "https://intl-rep.example",
      "https://intl-rep.example",
      200,
      `<html><head><title>Orbit Sales</title></head><body><p>${longBody("Sales agency representing international event organizers across South Asia.")}</p></body></html>`
    );
    const repOut = finalizeClassifiedRow(
      {
        companyOrEventName: "Orbit Sales",
        rawType: "Organizer",
        eventType: "trade fair",
        score: 75,
        organizerName: "Orbit Sales Pvt Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Sales agency representing international event organizers.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(repOut.type, "Event agency");
    assert.ok(repOut.score <= 45);

    const legalScrape = parseScrapeFromHtml(
      "https://true-fair.example",
      "https://true-fair.example",
      200,
      `<html><head><title>True Expo 2027</title></head><body><p>${longBody("Flagship B2B trade show with book your stall and exhibitor registration. Legal representative listed in privacy terms.")}</p><footer><p>True Expo Pvt Ltd | info@true-fair.example</p></footer></body></html>`
    );
    const legalOut = finalizeClassifiedRow(
      {
        companyOrEventName: "True Expo 2027",
        rawType: "Organizer",
        eventType: "trade show",
        score: 85,
        organizerName: "True Expo Pvt Ltd",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Mumbai",
        state: "Maharashtra",
        country: "India",
        address: "",
        notes: "Authorized representative contact listed in footer privacy policy.",
      },
      legalScrape,
      detectSignals(legalScrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.match(legalOut.type, /^Organizer/);
  });

  it("26. caps internal meetings and general body meetings at <= 45 even when LLM returns Organizer conference", () => {
    const scrape = parseScrapeFromHtml(
      "https://regional-body.example",
      "https://regional-body.example",
      200,
      `<html><head><title>Regional Conference Body</title></head><body><p>${longBody("Regional body organizing internal meetings, general body meetings, and joint conferences for its members.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Regional Conference Body",
        rawType: "Organizer (B2B conference)",
        eventType: "Conference",
        score: 66,
        organizerName: "Regional Conference Body",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Regional body organizing internal meetings, general body meetings, and joint conferences rather than commercial trade shows or expos.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Association (also organizes)");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
  });

  it("27. caps tour operator & MICE agency handling tours and weddings at Event agency <= 45", () => {
    const scrape = parseScrapeFromHtml(
      "https://tour-mice.example",
      "https://tour-mice.example",
      200,
      `<html><head><title>Sample Travel Group</title></head><body><p>${longBody("Travel, tour operator, and MICE event management agency handling tours, conferences, and weddings.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Sample Travel Group",
        rawType: "Organizer (expo + conference)",
        eventType: "MICE Tours",
        score: 66,
        organizerName: "Sample Travel Group",
        organizerVerified: true,
        isBrandFallback: false,
        city: "New Delhi",
        state: "Delhi",
        country: "India",
        address: "",
        notes: "Travel, tour operator, and MICE event management agency handling tours, conferences, and weddings.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
  });

  it("28. caps 'not an organizer of its own independent trade expo' negation at Event agency <= 45", () => {
    const scrape = parseScrapeFromHtml(
      "https://neg-own.example",
      "https://neg-own.example",
      200,
      `<html><head><title>Beta Events</title></head><body><p>${longBody("Full-service event agency delivering corporate meetings and conferences for clients.")}</p></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Beta Events",
        rawType: "Organizer (expo + conference)",
        eventType: "conferences",
        score: 66,
        organizerName: "Beta Events",
        organizerVerified: true,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Beta Events is not an organizer of its own independent trade expo.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Event agency");
    assert.ok(out.score <= 45, `Expected <=45, got ${out.score}`);
  });

  it("29. hijacked domain wipes company/event name as well as organizer, contacts, and location (score <= 5)", () => {
    const scrape = parseScrapeFromHtml(
      "https://compromised-sample.example",
      "https://compromised-sample.example",
      200,
      `<html><head><title>Bad Gambling Title</title></head><body><p>${longBody("Compromised gambling and esports page with unrelated footer.")}</p><footer><p>user@unrelated-school.edu | 025-85811382</p></footer></body></html>`
    );
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Bad Gambling Title",
        rawType: "Other company",
        eventType: "",
        score: 12,
        organizerName: "Unrelated School",
        organizerVerified: true,
        isBrandFallback: false,
        city: "SampleCity",
        state: "",
        country: "SampleCountry",
        address: "",
        notes: "The website content appears to be compromised or hijacked, displaying unrelated gambling meta descriptions.",
      },
      scrape,
      detectSignals(scrape),
      { mode: "llm", quoteVerified: true }
    );
    assert.ok(out.score <= 5, `Expected <=5, got ${out.score}`);
    assert.equal(out.companyOrEventName, "Hijacked domain");
    assert.equal(out.organizerName, "");
    assert.deepEqual(out.emails, []);
    assert.deepEqual(out.phones, []);
    assert.equal(out.city, "");
    assert.equal(out.country, "");
  });
});
