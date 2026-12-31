
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyWebsite, detectSignals, hasIsolatedBatchEvidence } from "../src/lib/classifier";
import { parseScrapeFromHtml } from "../src/lib/scraper";

const website = "https://ownership-fixture.test";
const owner = "Horizon Fairs Ltd";
function scrape(title: string, body: string) {
  return parseScrapeFromHtml(website, website, 200, "<html><head><title>" + title +
    "</title></head><body><h1>" + title + "</h1><p>" + body + "</p></body></html>");
}

async function mocked(title: string, body: string, quote: string, organizerName = owner, score = 80) {
  const evidence = scrape(title, body);
  // Preserve the legacy finalizer contract without routing a Gemini job through it.
  const row = await classifyWebsite(evidence, { provider: "heuristic" }, {
    classificationOverride: {
      providerLabel: "gemini (fixture)",
      classification: { score, companyOrEventName: title, type: "Organizer", eventType: "", organizerName,
        evidenceQuote: quote, city: "", state: "", country: "", address: "", notes: "" },
    },
  });
  return { row, evidence, signals: detectSignals(evidence) };
}

test("verified event ownership survives short HTML and missing contact information", async () => {
  for (const title of ["Horizon Expo", "Horizon Conference", "Horizon Summit"]) {
    const quote = "Register to exhibit at our annual " + title;
    const { row, signals } = await mocked(title, quote + ". Organized by " + owner + ".", quote);
    assert.equal(signals.hasOwnRegistrationProof, true);
    assert.equal(row.quoteVerified, true);
    assert.equal(row.organizerVerified, true);
    assert.ok(row.score >= 70, title + ": " + row.score);
    assert.equal(row.emails.length, 0);
  }
});

test("mixed ownership is accepted only with corroboration and literal evidence", async () => {
  const title = "Horizon Expo";
  const quote = "Register to exhibit at our annual Horizon Expo";
  const body = quote + ". Organized by " + owner + ". We also offer booth fabrication and event equipment rental.";
  const { row } = await mocked(title, body, quote);
  assert.ok(row.score >= 70);
  const invented = await mocked(title, body, "We own every international fair in the country.");
  assert.equal(invented.row.quoteVerified, false);
  assert.ok(invented.row.score < 70);
  const missing = await mocked(title, quote + ". View the programme for details.", quote, "Invented Promoters Ltd");
  assert.ok(missing.row.score < 70);
});

test("service-provider language without first-party ownership cannot unlock confirmation", async () => {
  const providers = [
    ["Event Management Agency", "We offer client event management, venue sourcing and turnkey event planning services"],
    ["Booth Fabricator", "We provide exhibition stand design and booth fabrication for clients"],
    ["Exhibition Stall Seller", "We sell portable exhibition stalls and booth displays to clients"],
    ["Equipment Supplier", "We supply and rent AV equipment for conference and exhibition clients"],
    ["Event Registration Software", "We sell event registration software and ticketing tools for organizers"],
    ["Industrial Exporter", "We manufacture and export industrial pumps and supplies"],
  ];
  for (const [title, quote] of providers) {
    const { row } = await mocked(title, quote + ". Contact sales for more information.", quote);
    assert.ok(row.score < 70, title + " " + row.score);
  }
});

test("shared web evidence cannot confirm a separate batch company", () => {
  const quote = "Register to exhibit at our annual Horizon Expo";
  const relevant = scrape("Horizon Expo", quote + ". Organized by " + owner + ".");
  const peer = scrape("Generic supplier", quote + " as our independent customer's event.");
  assert.equal(hasIsolatedBatchEvidence({ evidenceQuote: quote, companyOrEventName: "Horizon Expo" }, relevant, [peer]), false);
});
