import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCsv, buildTsvForSheets, csvHeader, csvResultLine, escapeCsvCell, sortRowsByScore } from "@/lib/export";
import { isFailedOrBlockedRow, getRemainingUrls, isLegacyBatchTransportError, markInterruptedLegacyJobs, prepareLegacyRetry } from "@/lib/row-helpers";
import { cleanEmail, cleanPhone, sanitizeAddress } from "@/lib/scraper";
import { isPrivateOrReservedIp, isSafeWebhookUrl } from "@/lib/url-safety";
import { getDeduplicationKey, normalizeUrl, parseAndDedupeUrls } from "@/lib/url-utils";
import type { AnalyzedRow, BatchJob } from "@/lib/types";

function makeRow(overrides: Partial<AnalyzedRow> = {}): AnalyzedRow {
  return {
    id: "r1",
    website: "https://example.com",
    companyOrEventName: "Example Expo",
    type: "Organizer",
    eventType: "B2B expo",
    score: 90,
    organizerName: "Example Ltd",
    emails: ["info@example.com"],
    phones: ["+91 9876543210"],
    address: "",
    city: "Mumbai",
    state: "Maharashtra",
    country: "India",
    notes: "Sample note",
    status: "done",
    siteState: "ok",
    httpStatus: 200,
    emailDomainMismatch: false,
    mismatchedEmailDomains: [],
    positiveSignals: [],
    negativeSignals: [],
    pagesCrawled: [],
    providerUsed: "heuristic",
    processedAt: "2026-12-29T00:00:00.000Z",
    ...overrides,
  };
}

it("streaming CSV helpers match the full CSV format", () => {
  const rows = [makeRow(), makeRow({ id: "r2", score: 95, address: "21 Market St" })];
  for (const options of [{}, { includeRank: true, includeAddress: true }]) {
    const streamed = [
      csvHeader(options),
      ...sortRowsByScore(rows).map((row, index) => csvResultLine(row, index + 1, options)),
    ].join("\r\n");
    assert.equal(streamed, buildCsv(rows, options));
  }
});

describe("url-utils deduplication", () => {
  it("normalizes missing protocol and trailing root slash", () => {
    assert.equal(normalizeUrl("cems-global.com/"), "https://cems-global.com");
    assert.equal(normalizeUrl("website"), null);
  });

  it("preserves meaningful query params while stripping tracking params", () => {
    const a = getDeduplicationKey("https://example.com/event?id=1&utm_source=fb");
    const b = getDeduplicationKey("https://example.com/event?id=2&utm_source=google");
    const c = getDeduplicationKey("https://www.example.com/event/?fbclid=abc&id=1");
    assert.notEqual(a, b);
    assert.equal(a, c);
  });

  it("dedupes repeated URLs and counts invalid tokens", () => {
    const res = parseAndDedupeUrls("https://a.com\nwww.a.com/\nhttps://b.com?id=1\nhttps://b.com?id=2\nnot a url");
    assert.equal(res.urls.length, 3);
    assert.equal(res.duplicatesRemoved, 1);
    assert.equal(res.invalidCount, 1);
  });
});

describe("url-safety SSRF protection", () => {
  it("blocks private, loopback, link-local, and metadata IPs", () => {
    assert.equal(isPrivateOrReservedIp("127.0.0.1"), true);
    assert.equal(isPrivateOrReservedIp("10.0.0.5"), true);
    assert.equal(isPrivateOrReservedIp("172.16.10.1"), true);
    assert.equal(isPrivateOrReservedIp("192.168.1.1"), true);
    assert.equal(isPrivateOrReservedIp("169.254.169.254"), true);
    assert.equal(isPrivateOrReservedIp("::1"), true);
    assert.equal(isPrivateOrReservedIp("fe80::1"), true);
    assert.equal(isPrivateOrReservedIp("8.8.8.8"), false);
    assert.equal(isPrivateOrReservedIp("93.184.216.34"), false);
  });

  it("restricts Google Sheets webhook URL to Apps Script HTTPS origins", () => {
    assert.equal(
      isSafeWebhookUrl("https://script.google.com/macros/s/abc123/exec"),
      true
    );
    assert.equal(
      isSafeWebhookUrl("https://script.googleusercontent.com/macros/echo?user_content_key=1"),
      true
    );
    assert.equal(isSafeWebhookUrl("http://127.0.0.1:3000/api/health"), false);
    assert.equal(isSafeWebhookUrl("http://169.254.169.254/latest/meta-data/"), false);
    assert.equal(isSafeWebhookUrl("https://evil.example.com/macros/s/abc/exec"), false);
    assert.equal(isSafeWebhookUrl("http://script.google.com/macros/s/abc/exec"), false);
  });
});

describe("export formula injection safety", () => {
  it("neutralizes dangerous spreadsheet formula prefixes", () => {
    assert.equal(escapeCsvCell('=HYPERLINK("https://evil.example","Click")'), `"'=HYPERLINK(""https://evil.example"",""Click"")"`);
    assert.equal(escapeCsvCell("@SUM(A1:A2)"), "'@SUM(A1:A2)");
    assert.equal(escapeCsvCell("+1+1"), "'+1+1");
    assert.equal(escapeCsvCell("Safe Expo"), "Safe Expo");
    assert.equal(escapeCsvCell(95), "95");
  });

  it("neutralizes formula prefixes in TSV and matches CSV column count", () => {
    const row = makeRow({
      companyOrEventName: "=CMD|' /C calc'!A0",
      address: "123 Expo Road, Mumbai 400001",
    });
    const csv = buildCsv([row], { includeRank: true, includeAddress: true });
    const tsv = buildTsvForSheets([row], { includeRank: true, includeAddress: true });
    const csvLines = csv.split("\r\n");
    const tsvLines = tsv.split("\n");
    assert.equal(csvLines.length, 2);
    assert.equal(tsvLines.length, 2);
    assert.ok(tsvLines[1].includes("'=CMD|' /C calc'!A0"));
    assert.equal(csvLines[0].split(",").length, tsvLines[0].split("\t").length);
  });
});

describe("scraper parsers", () => {
  it("preserves valid modern ICANN TLDs instead of truncating them", () => {
    assert.equal(cleanEmail("info@brand.international"), "info@brand.international");
    assert.equal(cleanEmail("hello@expo.company"), "hello@expo.company");
    assert.equal(cleanEmail("team@events.network"), "team@events.network");
    assert.equal(cleanEmail("studio@stand.design"), "studio@stand.design");
    assert.equal(cleanEmail("sales@group.consulting"), "sales@group.consulting");
  });

  it("fixes HTML-glued mail suffixes without breaking real TLDs", () => {
    assert.equal(cleanEmail("coallogindia@gmail.comfor"), "coallogindia@gmail.com");
    assert.equal(cleanEmail("info@gmail.comexpo"), "info@gmail.com");
    assert.equal(cleanEmail("informationinfo@cems-global.com"), "info@cems-global.com");
  });

  it("rejects malformed double-@ emails", () => {
    assert.equal(cleanEmail("foo@bar.com@baz.com"), null);
    assert.equal(cleanEmail("a@b@c.com"), null);
  });

  it("filters junk phones and accepts valid numbers", () => {
    assert.equal(cleanPhone("2026 0830-0930"), null);
    assert.equal(cleanPhone("1798492938438"), null);
    assert.equal(cleanPhone("-4294213"), null);
    assert.equal(cleanPhone("+91 11) 23353353"), "+91 11 23353353");
  });

  it("rejects JS/menu noise in addresses and keeps real street addresses", () => {
    assert.equal(sanitizeAddress("function() { return false; }"), "");
    assert.equal(sanitizeAddress("Opening Hours Quick Links Exhibitors Buyers"), "");
    assert.equal(
      sanitizeAddress("C-103, Okhla Industrial Estate Phase III, New Delhi - 110020"),
      "C-103, Okhla Industrial Estate Phase III, New Delhi - 110020"
    );
  });
});

describe("row helpers for pause/resume and blocked filter", () => {
  it("treats blocked, error, and timeout rows uniformly as failed/retryable", () => {
    assert.equal(isFailedOrBlockedRow(makeRow({ status: "blocked", siteState: "blocked" })), true);
    assert.equal(isFailedOrBlockedRow(makeRow({ status: "error", siteState: "dead" })), true);
    assert.equal(isFailedOrBlockedRow(makeRow({ status: "done", siteState: "timeout" })), true);
    assert.equal(isFailedOrBlockedRow(makeRow({ status: "done", siteState: "ok" })), false);
  });

  it("computes remaining URLs by set-difference so out-of-order parallel chunks never skip URLs", () => {
    const urls = [
      "https://a.com",
      "https://b.com",
      "https://c.com",
      "https://d.com",
    ];
    // Chunk 0 (a) and Chunk 2 (c) finished; b and d did NOT finish
    const results = [
      makeRow({ website: "https://a.com" }),
      makeRow({ website: "https://www.c.com/" }),
    ];
    assert.deepEqual(getRemainingUrls(urls, results), [
      "https://b.com",
      "https://d.com",
    ]);
  });

  it("retries failed rows without dropping URLs still pending in a paused job", () => {
    const urls = ["https://a.com", "https://b.com", "https://c.com", "https://d.com"];
    const batch: BatchJob = {
      id: "job-1", name: "test", createdAt: "2026-12-30T00:00:00Z", updatedAt: "2026-12-30T00:00:00Z",
      totalUrls: 4, duplicatesRemoved: 0, processedCount: 2, status: "paused", provider: "heuristic", urls,
      results: [makeRow({ website: urls[0] }), makeRow({ website: urls[1], status: "error", siteState: "dead" })],
    };
    const retry = prepareLegacyRetry(batch);
    assert.deepEqual(retry.urls, urls);
    assert.equal(retry.processedCount, 1);
    assert.deepEqual(getRemainingUrls(retry.urls, retry.results), urls.slice(1));
  });

  it("recognizes old request-level placeholders so Resume can reprocess those URLs", () => {
    const placeholders = [makeRow({ website: "https://a.com", type: "Error", notes: "Batch error: Invalid quota cookie." })];
    assert.equal(isLegacyBatchTransportError(placeholders[0]), true);
    assert.deepEqual(getRemainingUrls(["https://a.com", "https://b.com"], placeholders.filter((row) => !isLegacyBatchTransportError(row))), ["https://a.com", "https://b.com"]);
  });

  it("turns a browser-interrupted running job into a resumable paused job", () => {
    const batch: BatchJob = {
      id: "job-1", name: "test", createdAt: "2026-12-30T00:00:00Z", updatedAt: "2026-12-30T00:00:00Z",
      totalUrls: 2, duplicatesRemoved: 0, processedCount: 1, status: "running", provider: "heuristic",
      urls: ["https://a.com", "https://b.com"], results: [makeRow({ website: "https://a.com" })],
    };
    const restored = markInterruptedLegacyJobs([batch])[0];
    assert.equal(restored.status, "paused");
    assert.deepEqual(getRemainingUrls(restored.urls, restored.results), ["https://b.com"]);
  });
});
