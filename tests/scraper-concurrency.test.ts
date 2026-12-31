import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchWithVariantFallback } from "@/lib/scraper";

test("bare and www DNS checks start together while private answers remain blocked", async () => {
  const started: string[] = [];
  const resolvers: Array<() => void> = [];
  let fetched = 0;
  const request = fetchWithVariantFallback("https://example.test", 1000, {
    lookupDns: (host) => new Promise((resolve) => {
      started.push(host);
      resolvers.push(() => resolve([{ address: host.startsWith("www.") ? "127.0.0.1" : "93.184.216.34" }]));
    }),
    fetchUrl: async () => { fetched++; return { status: 200, finalUrl: "https://example.test", html: "<html>ok</html>" }; },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ["example.test", "www.example.test"]);
  resolvers.forEach((resolve) => resolve());
  const result = await request;
  assert.equal(result.siteStateOverride, "blocked");
  assert.equal(fetched, 0);
});
