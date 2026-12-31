import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { scrapeWebsite } from "@/lib/scraper";

test("site budget aborts a hanging homepage probe without starting an alternate", async () => {
  let probes = 0;
  let cancelled = false;
  const result = await scrapeWebsite("https://budget-fixture.test", 6000, 2, {
    hardTimeoutMs: 40,
    homepageTransport: {
      lookupDns: async () => [{ address: "93.184.216.34" }],
      fetchUrl: async (_url, _timeout, _headers, signal) => {
        probes++;
        try {
          await delay(2000, undefined, { signal });
          assert.fail("budget must abort the mock transport");
        } finally {
          cancelled = Boolean(signal?.aborted);
        }
      },
    },
  });
  assert.equal(probes, 1);
  assert.equal(cancelled, true);
  assert.equal(result.siteState, "timeout");
  assert.equal(result.error, "Website budget exceeded");
});
