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
  sanitizeCityName,
} from "@/lib/scraper";

describe("supplier, software & validator generic patterns", () => {
  it("1. AV rental supplier maps to Event agency <= 25 even with trade show/conference words", async () => {
    const html = `<html><head><title>Apex AV Rental | Audio Visual Equipment Rental for Conferences</title></head><body>
      <p>Full audio visual equipment rental, LED wall rental, sound and lighting rental for trade shows, expos, and conferences.</p>
      <footer><p>Apex Productions LLP | info@apexav.example | +91 22 4111 2222</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://apexav.example", "https://apexav.example", 200, html);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.type, "Event agency");
    assert.ok(row.score <= 25, `Expected <=25 for AV rental supplier, got ${row.score}`);
  });

  it("2. stall builder / booth fabrication maps to Stall fabrication <= 25", async () => {
    const html = `<html><head><title>CraftBooth | Exhibition Stand Builder & Stall Design</title></head><body>
      <p>Custom booth fabrication and exhibition contractor for trade shows, exhibitors, and B2B expos across Europe.</p>
      <footer><p>CraftBooth LLC | sales@craftbooth.example</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://craftbooth.example", "https://craftbooth.example", 200, html);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.type, "Stall fabrication");
    assert.ok(row.score <= 25, `Expected <=25 for stall builder, got ${row.score}`);
  });

  it("3. event management / registration software maps to Software provider <= 25", async () => {
    const html = `<html><head><title>EventOS | All-in-One Event Management Software & Ticketing Platform</title></head><body>
      <p>Registration software, ticketing software, badge printing, and virtual event platform for trade shows and conferences.</p>
      <footer><p>EventOS Inc. | hello@eventos.example</p></footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://eventos.example", "https://eventos.example", 200, html);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(row.type, "Software provider");
    assert.ok(row.score <= 25, `Expected <=25 for software provider, got ${row.score}`);
  });

  it("4. type/notes contradiction overrides Organizer and caps score at 25; Organizer 0-16 remaps", () => {
    const scrape = parseScrapeFromHtml(
      "https://supplier-x.example",
      "https://supplier-x.example",
      200,
      "<html><head><title>Supplier X</title></head><body><p>Supporting conferences and trade shows.</p></body></html>"
    );
    const sig = detectSignals(scrape);
    const out1 = finalizeClassifiedRow(
      {
        companyOrEventName: "Supplier X",
        rawType: "Organizer",
        eventType: "trade show",
        score: 78,
        organizerName: "Supplier X LLP",
        organizerVerified: true,
        isBrandFallback: false,
        city: "Mumbai",
        state: "Maharashtra",
        country: "India",
        address: "",
        notes: "Not a B2B organizer; event production supplier for clients.",
      },
      scrape,
      sig,
      { mode: "llm", quoteVerified: true }
    );
    assert.doesNotMatch(out1.type, /^Organizer/);
    assert.ok(out1.score <= 25, `Expected <=25, got ${out1.score}`);

    const out2 = finalizeClassifiedRow(
      {
        companyOrEventName: "Tiny Corp",
        rawType: "Organizer",
        eventType: "",
        score: 12,
        organizerName: "",
        organizerVerified: false,
        isBrandFallback: false,
        city: "",
        state: "",
        country: "",
        address: "",
        notes: "Minimal relevance.",
      },
      scrape,
      sig,
      { mode: "llm", quoteVerified: false }
    );
    assert.doesNotMatch(out2.type, /^Organizer/);
  });

  it("5. rejects company registration numbers near Reg No / Co No / Sdn Bhd / brackets", () => {
    const html = `<html><head><title>Sample Co</title></head><body>
      <footer>
        <p>Sample Events Sdn. Bhd. (201901012345) | Company No: 1234567-X | Reg No: 987654321012</p>
        <p>Tel: +603 2706 0160</p>
      </footer>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://sampleco.example", "https://sampleco.example", 200, html);
    assert.ok(scrape.phones.some((p) => p.includes("2706 0160")));
    assert.ok(!scrape.phones.some((p) => p.includes("2019010")));
    assert.ok(!scrape.phones.some((p) => p.includes("987654")));
  });

  it("6. rejects CVE IDs, ticket/order IDs, and year-prefixed hyphen IDs as phones", () => {
    assert.equal(cleanPhone("2025-001234"), null);
    const html = `<html><head><title>Security Blog</title></head><body>
      <p>Patched vulnerability CVE-2024-56789 and CVE 2025-991023. Order #2024-441298.</p>
    </body></html>`;
    const scrape = parseScrapeFromHtml("https://secblog.example", "https://secblog.example", 200, html);
    assert.deepEqual(scrape.phones, []);
  });

  it("7. rejects placeholder phone numbers (12345, 123-12345, 00000, repeated sequences)", () => {
    assert.equal(cleanPhone("+91 123-1234567"), null);
    assert.equal(cleanPhone("+1 555-1234567"), null);
    assert.equal(cleanPhone("+91 98765 00000"), null);
    assert.equal(cleanPhone("+91 99999 88888"), null);
    assert.equal(cleanPhone("1234567890"), null);
    assert.equal(cleanPhone("9876543210"), null);
    assert.equal(cleanPhone("+91 22 4970 9701"), "+91 22 4970 9701");
  });

  it("8. drops privacy, data protection, protecciondedatos, dpo, legal, compliance & grievance even if sole email", () => {
    assert.equal(cleanEmail("privacy@corp.example"), null);
    assert.equal(cleanEmail("dataprotection@corp.example"), null);
    assert.equal(cleanEmail("protecciondedatos@corp.example"), null);
    assert.equal(cleanEmail("dpo@corp.example"), null);
    assert.equal(cleanEmail("legal@corp.example"), null);
    assert.equal(cleanEmail("compliance@corp.example"), null);
    assert.equal(cleanEmail("grievance@corp.example"), null);

    const scrape = parseScrapeFromHtml(
      "https://onlypriv.example",
      "https://onlypriv.example",
      200,
      `<html><head><title>Only Privacy</title></head><body><footer><p>privacy@onlypriv.example | dpo@onlypriv.example</p></footer></body></html>`
    );
    assert.deepEqual(scrape.emails, []);
  });

  it("9. drops placeholder emails on free-mail domains (abc@, test@, example@, demo@, yourname@)", () => {
    assert.equal(cleanEmail("abc@gmail.com"), null);
    assert.equal(cleanEmail("test@gmail.com"), null);
    assert.equal(cleanEmail("example@yahoo.com"), null);
    assert.equal(cleanEmail("demo@hotmail.com"), null);
    assert.equal(cleanEmail("yourname@gmail.com"), null);
    assert.equal(cleanEmail("info@realexpo.com"), "info@realexpo.com");
  });

  it("10. rejects form labels, dropdown lists, dept function suffixes & truncated generic legal names", () => {
    assert.equal(cleanLegalEntityName("Company Type"), "");
    assert.equal(cleanLegalEntityName("Select Option"), "");
    assert.equal(cleanLegalEntityName("GF500, MNC, PLC"), "");
    assert.equal(cleanLegalEntityName("Event Accreditations"), "");
    assert.equal(cleanLegalEntityName("Show Licensing"), "");
    assert.equal(cleanLegalEntityName("Event Permits"), "");
    assert.equal(cleanLegalEntityName("Customer Support"), "");
    assert.equal(cleanLegalEntityName("Pharmaceuticals Limited"), "");
    assert.equal(cleanLegalEntityName("Technologies Limited"), "");
    assert.equal(cleanLegalEntityName("Industries Limited"), "");
    assert.equal(cleanLegalEntityName("Horizon Trade Shows Pvt. Ltd."), "Horizon Trade Shows Pvt. Ltd.");
  });

  it("11. rejects generic product descriptors as Organizer Name", () => {
    assert.equal(cleanLegalEntityName("Event Management Software"), "");
    assert.equal(cleanLegalEntityName("Registration Platform"), "");
    assert.equal(cleanLegalEntityName("All-in-One Event Platform"), "");
    assert.equal(cleanLegalEntityName("Ticketing Software"), "");
    assert.equal(cleanLegalEntityName("Exhibition Stand Builder"), "");
    assert.equal(cleanLegalEntityName("Design & Developed Example Agency Pvt. Ltd"), "");
    assert.equal(cleanEmail("protecciondedatosenergia@corp.example"), null);
    assert.equal(cleanEmail("dataprivacyofficer@corp.example"), null);
    assert.equal(cleanPhone("1720611931"), null);
  });

  it("12. rejects news sentences, form text, mixed multi-country addresses, and strips Email/Mobile tails", () => {
    assert.equal(sanitizeAddress("Message Submit First Name Last Name Tower B Mumbai 400001"), "");
    assert.equal(sanitizeAddress("The firm has announced today a new tower on MG Road, Bengaluru 560001"), "");
    assert.equal(sanitizeAddress("12 Main Rd, Mumbai, India | 99 Park Ave, Dubai, UAE"), "");
    assert.equal(
      sanitizeAddress("12 MG Road, Bengaluru 560001 Email: info@acme.example Mobile: +91 98201 44556"),
      "12 MG Road, Bengaluru 560001"
    );
  });

  it("13. rejects full address / road / district centre / comma text inside City field", () => {
    assert.equal(sanitizeCityName("Mumbai, Maharashtra"), "");
    assert.equal(sanitizeCityName("District Centre, Saket"), "");
    assert.equal(sanitizeCityName("12 MG Road"), "");
    assert.equal(sanitizeCityName("Tower B, Cyber Park"), "");
    assert.equal(sanitizeCityName("Bengaluru"), "Bengaluru");
    assert.equal(sanitizeCityName("New Delhi"), "New Delhi");
  });
});
