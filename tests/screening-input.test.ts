import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAndDedupeUrls } from "@/lib/url-utils";
import { classificationBacklogFraction } from "../server/queue";

test("quoted CSV preserves source rows and keeps free mail from becoming a crawl target", () => {
  const result = parseAndDedupeUrls('Company,Work Email,Website\r\n"Fairs, Ltd.",info@fairs.test,https://fairs.test\r\nOther,team@fairs.test,\r\nPersonal,sample@gmail.com,');
  assert.deepEqual(result.urls, ["https://fairs.test"]);
  assert.equal(result.duplicatesRemoved, 1);
  assert.equal(result.unsupportedEmailCount, 1);
  assert.deepEqual(result.sources.map(({ row, original }) => [row, original]), [
    [2, "https://fairs.test"], [2, "info@fairs.test"], [3, "team@fairs.test"],
  ]);
});

test("case-sensitive tenant paths stay separate", () => {
  const input = parseAndDedupeUrls("shared.test/Tenant\nshared.test/tenant\nshared.test/tenant?utm_source=x");
  assert.equal(input.urls.length, 2);
});

test("scrape admission slows and resumes while classification backlog changes", () => {
  for (const high of [100, 250, 500]) {
    assert.equal(classificationBacklogFraction(0, high), 1);
    assert.equal(classificationBacklogFraction(high * 0.75, high), 0.5);
    assert.equal(classificationBacklogFraction(high, high), 0);
    assert.equal(classificationBacklogFraction(high / 2, high), 1);
  }
});
