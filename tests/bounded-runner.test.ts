import assert from "node:assert/strict";
import { test } from "node:test";
import { BoundedRunner } from "../server/bounded-runner";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("a completed scrape slot replenishes while another website is slow", async () => {
  const runner = new BoundedRunner(2, 1);
  const slow = deferred();
  const fast = deferred();
  const classified = deferred();
  const started: string[] = [];
  const errors: unknown[] = [];
  assert.equal(runner.start("scrape", async () => { started.push("slow"); await slow.promise; }, (e) => errors.push(e)), true);
  assert.equal(runner.start("scrape", async () => { started.push("fast"); await fast.promise; }, (e) => errors.push(e)), true);
  assert.equal(runner.start("scrape", async () => { started.push("overflow"); }, (e) => errors.push(e)), false);
  assert.equal(runner.start("classify", async () => { started.push("classify"); await classified.promise; }, (e) => errors.push(e)), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ["slow", "fast", "classify"]);
  fast.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(runner.available(), { scrape: 1, classify: 0 });
  assert.equal(runner.start("scrape", async () => { started.push("replacement"); }, (e) => errors.push(e)), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(started.includes("replacement"));
  assert.equal(errors.length, 0);
  slow.resolve();
  classified.resolve();
  assert.equal(await runner.drain(1000), true);
  assert.equal(runner.start("scrape", async () => {}, (e) => errors.push(e)), false);
});

test("failed work frees a slot and bounded drain times out safely", async () => {
  const runner = new BoundedRunner(1, 1);
  const slow = deferred();
  const errors: unknown[] = [];
  runner.start("scrape", async () => { throw new Error("database write failed"); }, (e) => errors.push(e));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errors.length, 1);
  assert.equal(runner.available().scrape, 1);
  assert.equal(runner.start("scrape", async () => { await slow.promise; }, (e) => errors.push(e)), true);
  assert.equal(await runner.drain(1), false);
  slow.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(runner.counts(), { scrape: 0, classify: 0 });
});

test("adaptive scrape limit never cancels running work or consumes classification capacity", async () => {
  const runner = new BoundedRunner(3, 1);
  const gate = deferred();
  for (let i = 0; i < 3; i++) assert.equal(runner.start("scrape", () => gate.promise, () => {}), true);
  runner.setLimit("scrape", 1);
  assert.deepEqual(runner.available(), { scrape: 0, classify: 1 });
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(runner.available(), { scrape: 1, classify: 1 });
  assert.equal(await runner.drain(1000), true);
});
