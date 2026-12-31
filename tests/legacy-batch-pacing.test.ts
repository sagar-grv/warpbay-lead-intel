import assert from "node:assert/strict";
import { test } from "node:test";
import { minimumLegacyEtaSeconds, reserveLegacyBatchSlot } from "../src/lib/legacy-batch-pacing";

test("legacy scheduler remains below 20 requests in every 60-second window", () => {
  const times: number[] = [];
  let nextRequestAt = 0;
  for (let i = 0; i < 100; i++) {
    const slot = reserveLegacyBatchSlot(0, nextRequestAt);
    times.push(slot.scheduledAt);
    nextRequestAt = slot.nextRequestAt;
  }
  for (const start of times) {
    assert.ok(times.filter((time) => time >= start && time < start + 60_000).length <= 20);
  }
});

test("large-job estimate shows the pacing floor before website timing is known", () => {
  assert.equal(Math.ceil(minimumLegacyEtaSeconds(18_342, 6)), 9477);
});
