import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  capScoreByTypeAndNotes,
  classifyWebsite,
  detectSignals,
  finalizeClassifiedRow,
  mapToCanonicalType,
} from "@/lib/classifier";
import {
  cleanEmail,
  cleanLegalEntityName,
  extractOrganizerBlocks,
  fetchWithVariantFallback,
  parseScrapeFromHtml,
  sanitizeAddress,
} from "@/lib/scraper";

describe("unseen-batch generic patterns", () => {
  it("1. rejects IP addresses, malformed TLDs, and Cloudflare/520 challenge page contacts", () => {
    assert.equal(cleanEmail("admin@192.168.1.1"), null);
    assert.equal(cleanEmail("user@10.0.0.1"), null);
    assert.equal(cleanEmail("bad@domain.123"), null);
    assert.equal(cleanEmail("not-an-email"), null);
    assert.equal(cleanEmail("info@validexpo.com"), "info@validexpo.com");

    const cfHtml = `<html><head><title>Attention Required! | Cloudflare</title></head><body>
      <p>Sorry, you have been blocked. Cloudflare Ray ID: abc123. Your IP: 1.2.3.4</p>
      <p>Contact support@blocked.example or +91 9876543210</p>
      <footer>Address: 12 Main Rd, Mumbai 400001</footer>
    </body></html>`;
    const cfScrape = parseScrapeFromHtml("https://waf.example", "https://waf.example", 403, cfHtml);
    assert.equal(cfScrape.siteState, "blocked");
    assert.deepEqual(cfScrape.emails, []);
    assert.deepEqual(cfScrape.phones, []);
    assert.equal(cfScrape.hqAddress, "");
    assert.equal(cfScrape.organizerCandidate, "");

    const cf520 = parseScrapeFromHtml(
      "https://err520.example",
      "https://err520.example",
      200,
      `<html><head><title>Error 520</title></head><body><p>Web server is returning an unknown error. Cloudflare Ray ID: xyz. abuse@err520.example</p></body></html>`
    );
    assert.equal(cf520.siteState, "blocked");
    assert.deepEqual(cf520.emails, []);
  });

  it("1b. deprioritizes privacy@, webmaster@, careers@, itsupport@ when real organizer emails exist", () => {
    const html = `<html><head><title>Sample Expo 2027</title></head><body>
      <footer>
        <p>privacy@sample-expo.example | careers@sample-expo.example | webmaster@sample-expo.example | itsupport@sample-expo.example</p>
        <p>sales@sample-expo.example | info@sample-expo.example</p>
      </footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://sample-expo.example", "https://sample-expo.example", 200, html);
    assert.ok(scrape.emails.includes("sales@sample-expo.example"));
    assert.ok(scrape.emails.includes("info@sample-expo.example"));
    assert.ok(!scrape.emails.some((e) => /^(privacy|careers|webmaster|itsupport)@/.test(e)));
  });

  it("2. excludes emails and phones inside directory, member list, MSME-DI, speaker, and sponsor sections", () => {
    const html = `<html><head><title>Trade Show 2027</title></head><body>
      <section class="member-list"><h3>Member List</h3>
        <a href="mailto:member@other.example">member@other.example</a>
        <a href="tel:+919999888877">+91 99998 88877</a>
      </section>
      <section id="msme-di"><h3>MSME DI Directory</h3>
        <p>officer@msmedi.gov.in | +91 11 2222 3333</p>
      </section>
      <footer><p>info@realtrade.example | +91 22 4444 5555</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://realtrade.example", "https://realtrade.example", 200, html);
    assert.deepEqual(scrape.emails, ["info@realtrade.example"]);
    assert.ok(!scrape.phones.some((p) => p.includes("88877")));
    assert.ok(!scrape.phones.some((p) => p.includes("2222")));
  });

  it("3. DNS fail on bare domain retries www; cert expired tries http and does not mark Dead 5", async () => {
    const dnsTried: string[] = [];
    const res1 = await fetchWithVariantFallback("https://sample-org.example", 5000, {
      lookupDns: async (h) => {
        dnsTried.push(h);
        if (h === "sample-org.example") throw new Error("ENOTFOUND");
        return [{ address: "93.184.216.34" }];
      },
      fetchUrl: async (u) => ({
        status: 200,
        finalUrl: u,
        html: "<html><head><title>Sample Org</title></head><body>" + "x".repeat(400) + "</body></html>",
      }),
    });
    assert.ok(dnsTried.includes("www.sample-org.example"));
    assert.equal(res1.fetched?.status, 200);
    assert.equal(res1.fetched?.finalUrl, "https://www.sample-org.example");

    const fetchTried: string[] = [];
    const res2 = await fetchWithVariantFallback("https://cert-bad.example", 5000, {
      lookupDns: async () => [{ address: "93.184.216.34" }],
      fetchUrl: async (u) => {
        fetchTried.push(u);
        if (u.startsWith("https://")) {
          const e = new Error("fetch failed") as Error & { cause: { code: string } };
          e.cause = { code: "CERT_HAS_EXPIRED" };
          throw e;
        }
        return {
          status: 200,
          finalUrl: u,
          html: "<html><head><title>Recovered Over HTTP</title></head><body>" + "y".repeat(400) + "</body></html>",
        };
      },
    });
    assert.ok(fetchTried.includes("http://cert-bad.example"));
    assert.equal(res2.fetched?.status, 200);
    assert.equal(res2.fetched?.finalUrl, "http://cert-bad.example");

    const res3 = await fetchWithVariantFallback("https://all-tls-bad.example", 5000, {
      lookupDns: async () => [{ address: "93.184.216.34" }],
      fetchUrl: async () => {
        const e = new Error("fetch failed") as Error & { cause: { code: string } };
        e.cause = { code: "CERT_HAS_EXPIRED" };
        throw e;
      },
    });
    assert.equal(res3.fetched, null);
    assert.equal(res3.siteStateOverride, "server_error");
    const row3 = await classifyWebsite(
      {
        ...parseScrapeFromHtml("https://all-tls-bad.example", "https://all-tls-bad.example", null, ""),
        siteState: "server_error",
        error: res3.error,
      },
      { provider: "heuristic" }
    );
    assert.equal(row3.type, "Server error (verify)");
    assert.ok(row3.score >= 20 && row3.score <= 30, `Expected 20-30, got ${row3.score}`);
  });

  it("4. caps B2C expo at 55 and classifies Government / Federation organizers accurately", async () => {
    const b2c = parseScrapeFromHtml(
      "https://popfest.example",
      "https://popfest.example",
      200,
      `<html><head><title>Metro Comic Con & Pop Culture Fair 2027</title></head><body>
        <p>Public tickets open for general public! Book your stall, sponsor opportunities, exhibitor registration.</p>
        <footer><p>Organised by Pop Events Pvt. Ltd. | info@popfest.example</p></footer>
      </body></html>`
    );
    const b2cRow = await classifyWebsite(b2c, { provider: "heuristic" });
    assert.equal(b2cRow.type, "B2C expo");
    assert.ok(b2cRow.score <= 55, `Expected <=55 for B2C expo, got ${b2cRow.score}`);

    const govt = parseScrapeFromHtml(
      "https://industryexpo.gov.in",
      "https://industryexpo.gov.in",
      200,
      `<html><head><title>National Industry Expo 2027</title></head><body>
        <p>Organised by Department of Commerce, Ministry of Industry. Exhibitor registration and delegate registration open.</p>
        <footer><p>Government of India | info@industryexpo.gov.in</p></footer>
      </body></html>`
    );
    const govtRow = await classifyWebsite(govt, { provider: "heuristic" });
    assert.equal(govtRow.type, "Government (also organizes)");
    assert.ok(govtRow.score >= 70 && govtRow.score <= 84, `Expected 70-84, got ${govtRow.score}`);
    assert.match(govtRow.notes, /Government organizer/i);

    const fed = parseScrapeFromHtml(
      "https://samplecongress.org",
      "https://samplecongress.org",
      200,
      `<html><head><title>Annual Engineering Congress 2027</title></head><body>
        <p>Organised by National Engineering Federation. Delegate registration and conference sessions.</p>
        <footer><p>National Engineering Federation | info@samplecongress.org</p></footer>
      </body></html>`
    );
    const fedRow = await classifyWebsite(fed, { provider: "heuristic" });
    assert.equal(fedRow.type, "Association (also organizes)");
    assert.ok(fedRow.score >= 70 && fedRow.score <= 84, `Expected 70-84, got ${fedRow.score}`);
  });

  it("5. prefers local Indian subsidiary & HQ over global parent PLC/GmbH", () => {
    const html = `<html><head><title>Industrial Show India 2027</title></head><body>
      <p>Organised by GlobalParent PLC. Event held in India. Book your stall.</p>
      <footer>
        <p>GlobalParent India Pvt. Ltd. | Branch Office: 99 Side Rd, Pune 411001 | Registered Office: 10 Corporate Tower, Mumbai 400051</p>
        <p>info@industrialshow.in | +91 22 6666 7777</p>
      </footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://industrialshow.in", "https://industrialshow.in", 200, html);
    assert.equal(scrape.organizerCandidate, "GlobalParent India Pvt. Ltd");
    assert.equal(scrape.hqCity, "Mumbai");
    assert.equal(scrape.hqCountry, "India");
    assert.ok((scrape.coOrganizers || []).some((c) => c.includes("GlobalParent PLC")));
  });

  it("6. Association never drops to 0-9 on live site; mentioning venue alone never triggers Venue + Organizer", async () => {
    // Regression for live Association getting capped to 9 due to generic word in notes
    assert.equal(
      capScoreByTypeAndNotes(78, "Association (also organizes)", "2024 edition closed; next edition 2027", {
        siteState: "ok",
        hasRecurringOwnB2BEvent: true,
      }),
      78
    );

    // Mentioning venue name without venue ownership must stay Organizer, NOT Venue + Organizer
    const regularOrg = parseScrapeFromHtml(
      "https://techconf.example",
      "https://techconf.example",
      200,
      `<html><head><title>Cloud Tech Summit 2027</title></head><body>
        <p>Event venue: Metro Convention Center, Bengaluru. Delegate registration and sponsorship open.</p>
        <footer><p>Organised by Cloud Conf LLP | info@techconf.example | Address: 12 MG Road, Bengaluru 560001</p></footer>
      </body></html>`
    );
    const sig = detectSignals(regularOrg);
    const mapped = mapToCanonicalType("Organizer", "", regularOrg, sig);
    assert.notEqual(mapped, "Venue + Organizer");
    const row = await classifyWebsite(regularOrg, { provider: "heuristic" });
    assert.ok(row.score >= 70, `Expected >=70 for clear B2B conference organizer, got ${row.score}`);
  });

  it("7. rejects bad address lines, strips slogans/Team prefix/CHS societies, and uses Association House trigger", () => {
    assert.equal(sanitizeAddress("Home > Contact 12 Main Rd, Mumbai 400001"), "");
    assert.equal(sanitizeAddress("Fill out the form below, Tower B, Pune 411001"), "");
    assert.equal(sanitizeAddress("Mr. Rahul Sharma +91 9876543210 Road 5"), "");
    assert.equal(sanitizeAddress("Secretariat: Room 4"), "");

    assert.equal(cleanLegalEntityName("Team Acme Trade Pvt. Ltd."), "Acme Trade Pvt. Ltd.");
    assert.equal(cleanLegalEntityName("Beta Expos Ltd since 1998"), "Beta Expos Ltd");
    assert.equal(cleanLegalEntityName("Sunrise Premises Co-operative Housing Society Ltd"), "");
    assert.equal(cleanLegalEntityName("Royal Tower CHS"), "");

    const assocHouse = parseScrapeFromHtml(
      "https://assoc-house.example",
      "https://assoc-house.example",
      200,
      `<html><head><title>Trade Expo 2027</title></head><body>
        <p>Annual exhibition presented by Allied Builders Association.</p>
        <footer><p>Address: Association House, 10 Connaught Rd, New Delhi 110001</p></footer>
      </body></html>`
    );
    assert.ok(assocHouse.organizerCandidate?.includes("Allied Builders Association"));
  });

  it("8. drops third-party .gov directory dumps, utility inboxes, Unicode breadcrumbs, bare Mob: lines & state=country", () => {
    const dirHtml = `<html><head><title>Industry Council 2027</title></head><body>
      <p>dcdi-north@example.gov.in | dcdi-south@example.gov.in | dcdi-east@example.gov.in</p>
      <p>+91 11 2222 3333 | +91 22 4444 5555</p>
    </body></html>`;
    const dirScrape = parseScrapeFromHtml("https://council-site.org", "https://council-site.org", 200, dirHtml);
    assert.deepEqual(dirScrape.emails, []);
    assert.deepEqual(dirScrape.phones, []);

    const utilHtml = `<html><head><title>Expo Co</title></head><body>
      <footer><p>itsupport@abbrev-co.example | wood@abbrev-co.example</p></footer>
    </body></html>`;
    const utilScrape = parseScrapeFromHtml("https://expoco.example", "https://expoco.example", 200, utilHtml);
    assert.deepEqual(utilScrape.emails, ["wood@abbrev-co.example"]);

    assert.equal(sanitizeAddress("Home › Contact Contact Expo 2027 Choose a topic"), "");
    assert.equal(sanitizeAddress("Home » About Us 12 Main Rd, Mumbai 400001"), "");
    assert.equal(sanitizeAddress("Rahul Kumar, Vice President Mob: +91 98110 78179"), "");
  });

  it("9. runs Government detection on LLM-resolved org name and prioritizes B2C cap 55 over Government", () => {
    const govBookFair = parseScrapeFromHtml(
      "https://books.gov.in",
      "https://books.gov.in",
      200,
      `<html><head><title>National Book Fair 2027</title></head><body>
        <p>Public book fair with general public entry. Book a stall.</p>
        <footer><p>Department of Culture | info@books.gov.in</p></footer>
      </body></html>`
    );
    const sig1 = detectSignals(govBookFair);
    assert.equal(mapToCanonicalType("Organizer", "", govBookFair, sig1), "B2C expo");
    assert.equal(capScoreByTypeAndNotes(84, "B2C expo", "Government organizer", { siteState: "ok" }), 55);

    const stateSummit = parseScrapeFromHtml(
      "https://statesummit.example",
      "https://statesummit.example",
      200,
      `<html><head><title>State Innovation Summit 2027</title></head><body>
        <p>Exhibitor registration and delegate registration open.</p>
        <footer><p>hello@statesummit.example</p></footer>
      </body></html>`
    );
    const sig2 = detectSignals(stateSummit);
    assert.equal(
      mapToCanonicalType("Organizer", "", stateSummit, sig2, "Government of ExampleState"),
      "Government (also organizes)"
    );
  });

  it("10. tightens Venue + Organizer guard and keeps bare-domain Organizer blank", async () => {
    const renter = parseScrapeFromHtml(
      "https://renter-expo.example",
      "https://renter-expo.example",
      200,
      `<html><head><title>Drinks & Spirits Expo 2027</title></head><body>
        <p>We run our own shows at Metro Convention Centre, Bengaluru. Book your stall.</p>
        <footer><p>Organised by Alpha Ventures Pvt. Ltd. | info@renter-expo.example | Address: 12 MG Road, Bengaluru 560001</p></footer>
      </body></html>`
    );
    const sig = detectSignals(renter);
    assert.notEqual(mapToCanonicalType("Organizer", "", renter, sig, "Alpha Ventures Pvt. Ltd."), "Venue + Organizer");

    const dohRes = await fetchWithVariantFallback("https://local-dns-miss.example", 3000, {
      lookupDns: async () => { throw new Error("ENOTFOUND"); },
      lookupDoh: async () => true,
      fetchUrl: async () => { throw new Error("unreachable"); },
    });
    assert.equal(dohRes.fetched, null);
    assert.equal(dohRes.siteStateOverride, "blocked");
    assert.match(dohRes.error || "", /DNS resolution failed locally/i);

    const bothMiss = await fetchWithVariantFallback("https://truly-dead.example", 3000, {
      lookupDns: async () => { throw new Error("ENOTFOUND"); },
      lookupDoh: async () => false,
      fetchUrl: async () => { throw new Error("unreachable"); },
    });
    assert.equal(bothMiss.siteStateOverride, "dead");
  });

  it("11. heuristic mode blanks foreign parent PLC HQ for India events with India contacts", async () => {
    const html = `<html><head><title>India Tech Trade Show 2027</title></head><body>
      <p>Annual B2B expo in India. Book your stall, exhibitor registration, visitor registration open.</p>
      <footer>
        <p>GlobalEvents PLC | Headquarters: 100 High Street, London, UK</p>
        <p>info@indiatechshow.in | +91 22 4000 5000</p>
      </footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://indiatechshow.in", "https://indiatechshow.in", 200, html);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.city, "");
    assert.equal(row.state, "");
    assert.equal(row.country, "");
    assert.equal(row.address, "");
    assert.match(row.notes, /Parent company, HQ not verified/i);
  });

  it("12. caps heuristic score strictly at 84 even with 4/4 evidence fields and brand-only no-HQ at 82", async () => {
    const html = `<html><head><title>SummitAlpha B2B Expo 2027</title></head><body>
      <p>Flagship B2B trade show series with 25+ shows. Book your stall, exhibitor registration, visitor registration, floor plan, upcoming exhibitions.</p>
      <footer>
        <p>Organised by SummitAlpha Events Pvt. Ltd. | Registered Office: 12 Business Tower, Mumbai 400051, Maharashtra, India</p>
        <p>info@summitalpha.example | +91 22 6123 4567</p>
      </footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://summitalpha.example", "https://summitalpha.example", 200, html);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.ok(row.score <= 84, `Expected heuristic score <=84, got ${row.score}`);

    const brandOnlyNoHq = parseScrapeFromHtml(
      "https://soloexpo.example",
      "https://soloexpo.example",
      200,
      `<html><head><title>SoloExpo</title></head><body>
        <p>B2B trade show 2027. Book your stall. Exhibitor registration open.</p>
        <footer><p>info@soloexpo.example</p></footer>
      </body></html>`
    );
    const brandRow = await classifyWebsite(brandOnlyNoHq, { provider: "heuristic" });
    assert.ok(brandRow.score <= 82, `Expected brand-only no-HQ score <=82, got ${brandRow.score}`);
  });

  it("13. rejects lowercase/stopword organizer captures after hosted by / organized by / presented by", () => {
    const bad1 = extractOrganizerBlocks("An evening hosted by our exhibitors across brewing and craft sectors.");
    assert.equal(bad1.explicitOrganizer, "");

    const bad2 = extractOrganizerBlocks("Presented by the leading industry voice | Organized by your partners in growth.");
    assert.equal(bad2.explicitOrganizer, "");

    const badThenGood = extractOrganizerBlocks(
      "Hosted by visitors and delegates from 40 countries. Organised by Beta Expos Pvt. Ltd. in Mumbai."
    );
    assert.equal(badThenGood.explicitOrganizer, "Beta Expos Pvt. Ltd.");
  });

  it("14. drops 3+ third-party .gov/.nic directory emails & phones even when 1 non-gov email exists", () => {
    const dirHtml = `<html><head><title>Trade Council 2027</title></head><body>
      <p>dcdi-north@alpha.gov.in | dcdi-south@beta.gov.in | dcdi-east@gamma.nic.in | info@partner.example</p>
      <p>+91 11 2222 3333 | +91 22 4444 5555</p>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://sample-council.org", "https://sample-council.org", 200, dirHtml);
    assert.ok(!scrape.emails.some((e) => /\.(gov|nic)\.[a-z]{2}$/i.test(e)));
    assert.deepEqual(scrape.phones, []);
  });

  it("15. caps government book fair at 55 even when book fair is only in body text", async () => {
    const govBook = parseScrapeFromHtml(
      "https://readingtrust.gov.in",
      "https://readingtrust.gov.in",
      200,
      `<html><head><title>Annual National Trust Event 2027</title></head><body>
        <p>Welcome to our world-famous book fair celebrating publishers and readers. Stall booking and exhibitor registration open.</p>
        <footer><p>Ministry of Education | info@readingtrust.gov.in | +91 11 2333 4444</p></footer>
      </body></html>`
    );
    const row = await classifyWebsite(govBook, { provider: "heuristic" });
    assert.equal(row.type, "B2C expo");
    assert.ok(row.score <= 55, `Expected <=55 for government book fair, got ${row.score}`);
  });

  it("16. maps Export Promotion Council to Association (also organizes) capped at 84", async () => {
    const epc = parseScrapeFromHtml(
      "https://sample-epc.org",
      "https://sample-epc.org",
      200,
      `<html><head><title>Sample Trade Show 2027</title></head><body>
        <p>Flagship B2B expo and trade show. Book your stall, exhibitor registration, visitor registration, floor plan open.</p>
        <footer>
          <p>Organised by Sample Export Promotion Council | Address: 10 Trade Tower, Mumbai 400051, India</p>
          <p>info@sample-epc.org | +91 22 4222 8888</p>
        </footer>
      </body></html>`
    );
    const row = await classifyWebsite(epc, { provider: "heuristic" });
    assert.equal(row.type, "Association (also organizes)");
    assert.ok(row.score >= 70 && row.score <= 84, `Expected 70-84 for Export Promotion Council, got ${row.score}`);
  });

  it("17. blanks foreign parent PLC HQ for India event even with foreign-only phone and .com domain", () => {
    const html = `<html><head><title>Global Food Expo India 2027</title></head><body>
      <p>Leading B2B trade show held in Mumbai, India. Book your stall and register as exhibitor.</p>
      <footer><p>Organised by ParentCorp PLC | Headquarters: 10 King Street, London, UK | +31 20 555 0199</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://globalfoodindia.com", "https://globalfoodindia.com", 200, html);
    const sig = detectSignals(scrape);
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Global Food Expo India 2027",
        rawType: "Organizer",
        eventType: "trade show",
        score: 88,
        organizerName: "ParentCorp PLC",
        organizerVerified: true,
        isBrandFallback: false,
        city: "London",
        state: "",
        country: "UK",
        address: "",
        notes: "Event held in Mumbai, India.",
      },
      scrape,
      sig,
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.city, "");
    assert.equal(out.state, "");
    assert.equal(out.country, "");
    assert.match(out.notes, /Parent company, HQ not verified/i);
  });

  it("18. strips trailing honorifics (Dr, Mr, Mrs, Ms, Shri, Smt, Hon) and dangling initials", () => {
    assert.equal(cleanLegalEntityName("Government of ExampleState Dr"), "Government of ExampleState");
    assert.equal(cleanLegalEntityName("Ministry of Trade Shri"), "Ministry of Trade");
    assert.equal(cleanLegalEntityName("Department of Science Hon. K."), "Department of Science");
    assert.equal(cleanLegalEntityName("Alpha Events Pvt. Ltd. Mr."), "Alpha Events Pvt. Ltd.");
    assert.equal(cleanLegalEntityName("Apex Foundation Smt."), "Apex Foundation");

    const govHtml = `<html><head><title>State Tech Summit 2027</title></head><body>
      <p>Presented by Government of ExampleState Dr. Rahul Verma. Delegate registration open.</p>
      <footer><p>Managed by Sample Sci-Tech Communications | info@statetech.example</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://statetech.example", "https://statetech.example", 200, govHtml);
    const sig = detectSignals(scrape);
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "State Tech Summit 2027",
        rawType: "Organizer",
        eventType: "summit",
        score: 84,
        organizerName: "Sample Sci-Tech Communications",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Bengaluru",
        state: "Karnataka",
        country: "India",
        address: "",
        notes: "",
      },
      scrape,
      sig,
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Government (also organizes)");
    assert.equal(out.organizerName, "Government of ExampleState");
    assert.doesNotMatch(out.organizerName, /\bDr\.?$/i);
  });

  it("19. maps abbreviated council organizer with expansion in page text to Association capped at 84", () => {
    const html = `<html><head><title>Mobility Expo 2027</title></head><body>
      <p>Organised by Widget Export Promotion Council (WEPC) together with industry partners. Book your stall.</p>
      <footer><p>WEPC India | info@mobility-sample.example | +91 11 4000 5000</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://mobility-sample.example", "https://mobility-sample.example", 200, html);
    const sig = detectSignals(scrape);
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Mobility Expo 2027",
        rawType: "Organizer",
        eventType: "trade show",
        score: 92,
        organizerName: "WEPC India",
        organizerVerified: true,
        isBrandFallback: false,
        city: "New Delhi",
        state: "Delhi",
        country: "India",
        address: "10 Tolstoy Marg, New Delhi 110001",
        notes: "",
      },
      scrape,
      sig,
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Association (also organizes)");
    assert.ok(out.score <= 84, `Expected <=84, got ${out.score}`);
  });

  it("20. maps government initiative in notes to Government (also organizes) capped at 84", () => {
    const html = `<html><head><title>Global Investment Summit 2027</title></head><body>
      <p>Biennial B2B summit and exhibition. Delegate registration and sponsorship open.</p>
      <footer><p>+91 79 2324 0000</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://summit-sample.example", "https://summit-sample.example", 200, html);
    const sig = detectSignals(scrape);
    const out = finalizeClassifiedRow(
      {
        companyOrEventName: "Global Investment Summit 2027",
        rawType: "Organizer",
        eventType: "summit",
        score: 90,
        organizerName: "Global Investment Summit",
        organizerVerified: false,
        isBrandFallback: true,
        city: "",
        state: "",
        country: "India",
        address: "",
        notes: "Organizer identified as a state government initiative.",
      },
      scrape,
      sig,
      { mode: "llm", quoteVerified: true }
    );
    assert.equal(out.type, "Government (also organizes)");
    assert.ok(out.score <= 84, `Expected <=84, got ${out.score}`);
    assert.match(out.notes, /Government organizer/i);
  });
});
