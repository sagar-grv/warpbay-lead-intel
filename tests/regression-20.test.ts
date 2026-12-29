import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  capScoreByTypeAndNotes,
  classifyWebsite,
  resolveOrganizerName,
  verifyClaimsAgainstScrape,
} from "@/lib/classifier";
import {
  cleanEmail,
  cleanPhone,
  deobfuscateEmails,
  extractPhonesWithFaxFilter,
  normalizePhoneKey,
  parseScrapeFromHtml,
} from "@/lib/scraper";
import * as cheerio from "cheerio";

function htmlPage(opts: {
  title?: string;
  body?: string;
  footer?: string;
  jsonLd?: string;
  head?: string;
}): string {
  return `<!doctype html><html><head><title>${opts.title || ""}</title>${opts.head || ""}${
    opts.jsonLd ? `<script type="application/ld+json">${opts.jsonLd}</script>` : ""
  }</head><body>${opts.body || ""}${opts.footer ? `<footer>${opts.footer}</footer>` : ""}</body></html>`;
}

describe("20 regression cases (offline mocked HTML fixtures)", () => {
  it("1. acrex.in: ISHRAE Trade Fairs organizer, HQ Mumbai, event Greater Noida, privacy/contact extraction", async () => {
    const home = htmlPage({
      title: "ACREX India 2027",
      body: "<h1>ACREX India 2027</h1><p>Book your stall at India Expo Mart, Greater Noida. Visitor registration open.</p>",
      footer: "<p>Organised by ISHRAE Trade Fairs | Address: 102, Andheri West, Mumbai - 400053</p>",
      jsonLd: JSON.stringify({
        "@type": "Event",
        name: "ACREX India 2027",
        startDate: "2027-02-18",
        location: { "@type": "Place", name: "India Expo Mart", address: { addressLocality: "Greater Noida", addressRegion: "Uttar Pradesh", addressCountry: "India" } },
      }),
    });
    const privacy = htmlPage({
      title: "Privacy Policy",
      body: "<p>Email us at info [at] ishraetradefairs [dot] com or +91 22 4000 1234</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.acrex.in", "https://www.acrex.in", 200, home, [
      { url: "https://www.acrex.in/privacy-policy", source: "privacy", html: privacy },
    ]);
    assert.equal(scrape.hqCity, "Mumbai");
    assert.equal(scrape.eventCity, "Greater Noida");
    assert.ok(scrape.emails.includes("info@ishraetradefairs.com"));
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.organizerName, "ISHRAE Trade Fairs");
    assert.equal(row.city, "Mumbai");
    assert.ok(row.notes.includes("Mumbai") && row.notes.includes("Greater Noida"));
  });

  it("2. automationindiaexpo.com: organizer IED Communications Ltd., Santacruz West Mumbai HQ", async () => {
    const home = htmlPage({
      title: "Automation Expo 2027",
      body: "<p>Book your stall. Exhibitor registration and visitor registration open. 2027 edition.</p>",
      footer: "<p>Organized by IED Communications Ltd. | Email: jyothi@iedcommunications.com | Tel: +91 7777015667 | Address: 64, Mahendra Chambers, Santacruz West, Mumbai 400054</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.automationindiaexpo.com", "https://www.automationindiaexpo.com", 200, home);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.organizerName, "IED Communications Ltd.");
    assert.equal(row.city, "Mumbai");
    assert.ok(row.address.includes("Santacruz"));
    assert.ok(row.emails.includes("jyothi@iedcommunications.com"));
    assert.equal(row.emailDomainMismatch, true);
  });

  it("3. biofach-india.com: NuernbergMesse India Pvt. Ltd. and nm-india.com email extracted from contact page", async () => {
    const home = htmlPage({
      title: "BIOFACH INDIA 2027",
      body: "<p>Organic trade fair. Book your stand. Visitor registration open.</p>",
      footer: "<p>Organised by NuernbergMesse India Pvt. Ltd.</p>",
    });
    const contact = htmlPage({
      title: "Contact",
      body: "<p>Email: info@nm-india.com | Tel: +91 11 4716 8826 | Address: German House, 2 Nyaya Marg, Chanakyapuri, New Delhi 110021</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.biofach-india.com", "https://www.biofach-india.com", 200, home, [
      { url: "https://www.biofach-india.com/contact", source: "contact", html: contact },
    ]);
    assert.ok(scrape.emails.includes("info@nm-india.com"));
    assert.equal(scrape.emailDomainMismatch, true);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.organizerName, "NuernbergMesse India Pvt. Ltd.");
  });

  it("4. ifsecindia.com: Informa Markets India, HQ Mumbai, event New Delhi, duplicate phone collapsed", async () => {
    const home = htmlPage({
      title: "IFSEC India 2027",
      body: "<p>Security expo. Book your stand. Venue: Bharat Mandapam, New Delhi.</p>",
      footer: "<p>Organised by Informa Markets India | Tel: +91 8655689821 | Mob: +918655689821 | Email: sales@informa.com | Address: BKC, Mumbai 400051</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.ifsecindia.com", "https://www.ifsecindia.com", 200, home);
    assert.equal(scrape.phones.length, 1);
    assert.equal(scrape.hqCity, "Mumbai");
    assert.equal(scrape.eventCity, "New Delhi");
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.organizerName, "Informa Markets India");
    assert.equal(row.city, "Mumbai");
  });

  it("5. businesswomenexpo.in: Venue + Organizer (HITEX), score <= 84 (never 95), domain mismatch noted", async () => {
    const home = htmlPage({
      title: "Business Women EXPO 2027",
      body: "<p>B2B expo at HITEX Exhibition Center. Book a stall and exhibitor registration.</p>",
      footer: "<p>Organised by Hyderabad International Trade Expositions Ltd | Email: kpk@hitex.co.in | Address: HITEX Exhibition Center, Izzat Nagar, Hyderabad 500084</p>",
    });
    const scrape = parseScrapeFromHtml("http://www.businesswomenexpo.in", "http://www.businesswomenexpo.in", 200, home);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.type, "Venue + Organizer");
    assert.ok(row.score <= 84);
    assert.ok(row.emailDomainMismatch);
    assert.ok(row.notes.includes("hitex.co.in"));
  });

  it("6. garmenttechnologyexpo.com: Garment Technology Expo Pvt. Ltd. + co-organizer IEML", async () => {
    const home = htmlPage({
      title: "Garment Technology Expo 2027",
      body: "<p>Book your stall. Exhibitor registration open. Jointly organised by India Exposition Mart Limited.</p>",
      footer: "<p>Organised by Garment Technology Expo Pvt. Ltd. | Email: info@garmenttechnologyexpo.com</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.garmenttechnologyexpo.com", "https://www.garmenttechnologyexpo.com", 200, home);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.organizerName, "Garment Technology Expo Pvt. Ltd.");
    assert.ok((scrape.coOrganizers || []).some((c) => c.includes("India Exposition Mart")));
  });

  it("7. hblfshow.com: HQ Ahmedabad, event Gandhinagar, corporate email preferred over gmail", async () => {
    const home = htmlPage({
      title: "HBLF Show 2027",
      body: "<p>Hardware B2B expo at Helipad Exhibition Centre, Gandhinagar. Stall booking open.</p>",
      footer: "<p>Organised by Kevin Publication Pvt. Ltd. | Email: hblfshow9@gmail.com | Email: exhibition@hblfshow.com | Address: Shivalik Shilp, Iskcon Cross Rd, Ahmedabad 380015</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.hblfshow.com", "https://www.hblfshow.com", 200, home);
    assert.equal(scrape.emails[0], "exhibition@hblfshow.com");
    assert.equal(scrape.hqCity, "Ahmedabad");
    assert.equal(scrape.hqState, "Gujarat");
    assert.equal(scrape.eventCity, "Gandhinagar");
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.organizerName, "Kevin Publication Pvt. Ltd.");
    assert.equal(row.city, "Ahmedabad");
  });

  it("8. hiff.in: explicit organizer on contact page overrides software copyright in footer", async () => {
    const home = htmlPage({
      title: "HIFF 2027",
      body: "<p>B2B furniture expo. Book your stall.</p>",
      footer: "<p>© 2026 Rowbest Software Solutions LLP. All rights reserved.</p>",
    });
    const contact = htmlPage({
      title: "Contact",
      body: "<p>Organised by HIFF Trade and Events Pvt. Ltd. | Email: hello@hiff.in | Address: Indiranagar, Bengaluru 560038</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.hiff.in", "https://www.hiff.in", 200, home, [
      { url: "https://www.hiff.in/contact", source: "contact", html: contact },
    ]);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.organizerName, "HIFF Trade and Events Pvt. Ltd.");
  });

  it("9. ceworld.in / etsipl.in / hitex.co.in: footer and contact page emails & addresses extracted", () => {
    const etsipl = parseScrapeFromHtml(
      "https://www.etsipl.in",
      "https://www.etsipl.in",
      200,
      htmlPage({
        title: "ETSIPL",
        body: "<p>B2B pharma expos.</p>",
        footer: '<div class="site-footer">info@etsipl.in | Address: 1001 Mayuresh Cosmos, CBD Belapur, Navi Mumbai 400614</div>',
      })
    );
    assert.ok(etsipl.emails.includes("info@etsipl.in"));
    assert.equal(etsipl.hqCity, "Navi Mumbai");

    const hitex = parseScrapeFromHtml(
      "https://www.hitex.co.in",
      "https://www.hitex.co.in",
      200,
      htmlPage({
        title: "HITEX",
        body: "<p>Exhibition center and trade fairs.</p>",
        footer: "<p>hitex@hitex.co.in | Head Office: Izzat Nagar, Hyderabad 500084</p>",
      })
    );
    assert.ok(hitex.emails.includes("hitex@hitex.co.in"));
    assert.equal(hitex.hqCity, "Hyderabad");
  });

  it("10. ciitradefairs.in: HQ Gurugram, Haryana, tradefairs@cii.in, not New Delhi", () => {
    const home = htmlPage({
      title: "CII Trade Fairs",
      body: "<p>Trade fairs across India including New Delhi.</p>",
      footer: "<p>Confederation of Indian Industry | Email: tradefairs@cii.in | Tel: +91 124 4014060 | Address: Plot 249F, Sector 18, Udyog Vihar, Gurgaon 122015, Haryana</p>",
    });
    const scrape = parseScrapeFromHtml("http://www.ciitradefairs.in", "http://www.ciitradefairs.in", 200, home);
    assert.equal(scrape.hqCity, "Gurugram");
    assert.equal(scrape.hqState, "Haryana");
    assert.ok(scrape.emails.includes("tradefairs@cii.in"));
    assert.equal(scrape.emailDomainMismatch, true);
  });

  it("11. globalfintechfest.com: Jio World is venue (not HQ), info@ and partnerships@ extracted", () => {
    const home = htmlPage({
      title: "Global Fintech Fest 2027",
      body: "<p>Presented by Payments Council of India (PCI), NPCI and FCC. Held at Jio World Convention Centre, Mumbai. Delegate registration open.</p>",
      footer: "<p>info@globalfintechfest.com | partnerships@globalfintechfest.com</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.globalfintechfest.com", "https://www.globalfintechfest.com", 200, home);
    assert.ok(scrape.emails.includes("info@globalfintechfest.com"));
    assert.ok(scrape.emails.includes("partnerships@globalfintechfest.com"));
    assert.ok(scrape.venueName?.toLowerCase().includes("jio world"));
    assert.equal(scrape.hqAddress, "");
  });

  it("12. globalchemshow.com: never accepts LLM-invented @globalchemshow.com emails; BEC is venue not HQ", () => {
    const home = htmlPage({
      title: "GlobalChemShow 2027",
      body: "<p>Chemical expo at Bombay Exhibition Centre, Nesco, Mumbai. Stall booking open.</p>",
      footer: "<p>Contact: info@technochemshow.in</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.globalchemshow.com", "https://www.globalchemshow.com", 200, home);
    assert.ok(!scrape.emails.some((e) => e.endsWith("@globalchemshow.com")));
    assert.ok(scrape.emails.includes("info@technochemshow.in"));
    assert.ok(scrape.venueName?.toLowerCase().includes("bombay exhibition"));
    assert.equal(scrape.hqAddress, "");

    const verified = verifyClaimsAgainstScrape(
      {
        companyOrEventName: "GlobalChemShow",
        type: "Organizer",
        eventType: "B2B expo",
        score: 90,
        organizerName: "Imaginary Organizer Pvt Ltd",
        city: "InventedCity",
        state: "",
        country: "India",
        address: "Fake 99 Street",
        notes: "",
        evidenceQuote: "",
      },
      scrape
    );
    assert.equal(verified.organizerVerified, false);
    assert.equal(verified.city, "");
    assert.ok(verified.unverifiedClaims.length >= 2);
  });

  it("13. enggexpo.in: newest footer address wins over older footer address", () => {
    const home = htmlPage({
      title: "Engineering Expo",
      body: "<p>B2B industrial expo.</p>",
      footer:
        "<p>Address: Old Office 2019, Plot 5, Lower Parel, Mumbai 400013 | Address: Updated Office 2026, Sagar Complex, Kasarwadi, Pune 411034</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.enggexpo.in", "https://www.enggexpo.in", 200, home);
    assert.ok(scrape.hqAddress?.includes("Pune"));
    assert.equal(scrape.hqCity, "Pune");
  });

  it("14. franchiseindia.net: registered address extracted & expo@franchiseindia.com domain mismatch noted", () => {
    const home = htmlPage({
      title: "Franchise India Exhibitions",
      body: "<p>FROEXPO B2B expo. Book a stall.</p>",
      footer: "<p>Email: expo@franchiseindia.com | Registered Office: 4th Floor, Okhla Phase III, New Delhi 110020</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.franchiseindia.net", "https://www.franchiseindia.net", 200, home);
    assert.ok(scrape.emails.includes("expo@franchiseindia.com"));
    assert.equal(scrape.emailDomainMismatch, true);
    assert.equal(scrape.hqCity, "New Delhi");
  });

  it("15. imtex.in: organizer IMTMA, HQ Bengaluru Karnataka (never Mumbai)", async () => {
    const home = htmlPage({
      title: "IMTEX 2027",
      body: "<p>Machine tool exhibition. Exhibitor registration open.</p>",
      footer: "<p>Organised by Indian Machine Tool Manufacturers' Association (IMTMA) | Address: Tumkur Road, Bengaluru 560022, Karnataka</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.imtex.in", "https://www.imtex.in", 200, home);
    assert.equal(scrape.siteState, "ok");
    assert.equal(scrape.hqCity, "Bengaluru");
    assert.equal(scrape.hqState, "Karnataka");
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.ok(row.organizerName.includes("IMTMA"));
  });

  it("16. indiamedtechexpo.in: EPCMD co-organizers captured and Greater Noida venue separated", () => {
    const home = htmlPage({
      title: "India MedTech Expo 2027",
      body: "<p>Medical device B2B expo at India Expo Centre, Greater Noida. Visitor registration open.</p>",
      footer: "<p>Organised by Export Promotion Council for Medical Devices (EPCMD) | Co-organised by Department of Pharmaceuticals</p>",
    });
    const scrape = parseScrapeFromHtml("https://www.indiamedtechexpo.in", "https://www.indiamedtechexpo.in", 200, home);
    assert.equal(scrape.siteState, "ok");
    assert.ok(scrape.organizerCandidate?.includes("EPCMD"));
    assert.equal(scrape.eventCity, "Greater Noida");
    assert.ok((scrape.coOrganizers || []).some((c) => c.includes("Pharmaceuticals")));
  });

  it("17. 4cornersevents.com: Dubai UAE, event agency, score <= 32, +971 phone, NOT India", async () => {
    const home = htmlPage({
      title: "4 Corners Events | Event Management Company Dubai",
      body: "<p>We produce events for brands and our clients across Dubai. Event organizer and experiential agency.</p>",
      footer: "<p>Email: info@4cornersevents.com | Tel: +971 4 388 1234 | Address: Business Bay, Dubai</p>",
    });
    const scrape = parseScrapeFromHtml("https://4cornersevents.com", "https://4cornersevents.com", 200, home);
    assert.equal(scrape.hqCountry, "UAE");
    assert.equal(scrape.hqCity, "Dubai");
    assert.ok(scrape.emails.includes("info@4cornersevents.com"));
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.type, "Event agency");
    assert.equal(row.country, "UAE");
    assert.ok(row.score <= 32);
  });

  it("18. brainadzexhibits.com: stall fabrication, score <= 19, Dwarka New Delhi address & email", async () => {
    const home = htmlPage({
      title: "BrainADZ Exhibits | Exhibition Stall Design & Fabrication",
      body: "<p>Custom exhibition stall fabrication, booth builder, and modular stands.</p>",
      footer: "<p>Email: sumit@brainadzexhibits.com | Address: Sector 10, Dwarka, New Delhi 110075</p>",
    });
    const scrape = parseScrapeFromHtml("http://www.brainADZexhibits.com", "http://www.brainADZexhibits.com", 200, home);
    assert.ok(scrape.emails.includes("sumit@brainadzexhibits.com"));
    assert.equal(scrape.hqCity, "New Delhi");
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.type, "Stall fabrication");
    assert.ok(row.score <= 19);
  });

  it("19. 3novex.com: live B2B summits organizer in Malaysia, never defaults country to India", async () => {
    const home = htmlPage({
      title: "3novex Global | B2B Executive Summits",
      body: "<p>Organizes B2B summits and executive conferences for 2027. Delegate registration and sponsorship opportunities.</p>",
      footer: "<p>Organised by 3novex Global | Email: info@3novex.com | Tel: +60 3 2706 0160 | Address: Kuala Lumpur, Malaysia</p>",
    });
    const scrape = parseScrapeFromHtml("https://3novex.com", "https://3novex.com", 200, home);
    assert.equal(scrape.siteState, "ok");
    assert.equal(scrape.hqCountry, "Malaysia");
    assert.ok(scrape.emails.includes("info@3novex.com"));
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.country, "Malaysia");
    assert.ok(row.score >= 70);
  });

  it("20. fairfest.com: fax numbers excluded, duplicate & bad +91 033 trunk zero cleaned", () => {
    const html = `<p>Tel: +91 033 2479 0019 | Tel: +91 33 2479 0019 | Fax: +91 033 2479 0020 | Mobile: +91 80 2676 1598</p>`;
    const $ = cheerio.load(html);
    const { phones, faxExcluded } = extractPhonesWithFaxFilter($, null, $.text());
    assert.equal(phones.length, 2);
    assert.ok(phones.some((p) => p === "+91 33 2479 0019"));
    assert.ok(!phones.some((p) => p.includes("0020")));
    assert.ok(faxExcluded.some((p) => p.includes("0020")));
    assert.equal(normalizePhoneKey("+91 033 2479 0019"), normalizePhoneKey("+91 33 2479 0019"));
    assert.equal(cleanPhone("+91 (080) 2676 1598"), "+91 80 2676 1598");
    assert.equal(deobfuscateEmails("contact [at] foo [dot] com"), "contact@foo.com");
    assert.equal(cleanEmail("INFO@FOO.COM"), "info@foo.com");
  });

  it("extra: GoDaddy/parked detection, 5xx distinction, no default India, and strict organizer fallback", async () => {
    const godaddy = parseScrapeFromHtml(
      "https://parked.example",
      "https://parked.example",
      200,
      htmlPage({ title: "Buy this domain", body: "<p>Courtesy of GoDaddy. This domain is for sale.</p>" })
    );
    assert.equal(godaddy.siteState, "for_sale");
    const gdRow = await classifyWebsite(godaddy, { provider: "heuristic" });
    assert.equal(gdRow.score, 0);

    const err503 = parseScrapeFromHtml("https://down.example", "https://down.example", 503, "");
    assert.equal(err503.siteState, "server_error");
    const errRow = await classifyWebsite(err503, { provider: "heuristic" });
    assert.equal(errRow.type, "Server error (verify)");
    assert.equal(errRow.score, 20);

    const noCountry = parseScrapeFromHtml(
      "https://unknown-expo.com",
      "https://unknown-expo.com",
      200,
      htmlPage({ title: "Global Widget Expo 2027", body: "<p>Upcoming trade show.</p>" })
    );
    assert.equal(noCountry.hqCountry, "");
    // Never falls back to event name or domain slug!
    assert.equal(resolveOrganizerName(noCountry).name, "");
    assert.ok(capScoreByTypeAndNotes(95, "Organizer", "", { hasClearLegalOrganizer: false }) <= 84);
  });
});
