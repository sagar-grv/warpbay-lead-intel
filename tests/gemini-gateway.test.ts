import assert from "node:assert/strict";
import { test } from "node:test";
import { GeminiPacer, geminiRpm } from "../src/lib/gemini-gateway";
import { GeminiRequestError } from "../src/lib/gemini-errors";

const mustWait = (error: unknown) => error instanceof GeminiRequestError &&
  error.category === "LOCAL_RATE_LIMIT" && !error.attempted;

test("Gemini RPM defaults to 15 and rejects invalid settings", () => {
  const previous = process.env.GEMINI_RPM;
  delete process.env.GEMINI_RPM;
  try { assert.equal(geminiRpm(), 15); }
  finally { if (previous !== undefined) process.env.GEMINI_RPM = previous; }
  assert.equal(geminiRpm("4000"), 4000);
  for (const value of ["0", "-1", "1.5", "15abc", "", "1e2"]) assert.throws(() => geminiRpm(value), /positive integer/);
});

test("one strictly paced rolling window covers batches, singles and failed attempts", async () => {
  let now = 0;
  const pacer = new GeminiPacer(() => now);
  const sent: number[] = [];
  const send = (size: number) => pacer.send(15, 5, undefined, async () => {
    sent.push(now);
    if (size === 5) throw Error("mock HTTP failure");
    return size;
  });
  for (let i = 0; i < 30; i++) {
    now = i * 4000;
    if (i % 3 === 0) await assert.rejects(send(5), /mock HTTP failure/);
    else assert.equal(await send(1), 1);
    await assert.rejects(send(1), mustWait);
  }
  assert.equal(sent.length, 30);
  for (const end of sent) assert.ok(sent.filter((timestamp) => timestamp > end - 60000 && timestamp <= end).length <= 15);
});

test("provider cooldown rejection does not consume one of the shared slots", async () => {
  const pacer = new GeminiPacer(() => 42);
  const prepare = async () => { throw new Error("provider cooldown"); };
  let sent = 0;
  const send = async () => ++sent;
  await assert.rejects(pacer.send(15, 5, prepare, send), /provider cooldown/);
  const calls = await Promise.allSettled([pacer.send(15, 5, undefined, send), pacer.send(15, 5, undefined, send)]);
  assert.equal(calls.filter((call) => call.status === "fulfilled").length, 1);
  assert.equal(sent, 1);
});
