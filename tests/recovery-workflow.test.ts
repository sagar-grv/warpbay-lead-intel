
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { Pool } from "pg";
import { assertScreeningSchema, migrate } from "../server/db";

const databaseUrl = process.env.TEST_DATABASE_URL;

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function eventually<T>(fn: () => Promise<T | undefined>, timeout = 60000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await delay(200);
  }
  assert.fail("Timed out waiting for the local recovery workflow");
}

test("real local dispatcher screens fixtures, paces requests, survives pause and restarts", { skip: !databaseUrl, timeout: 180000 }, async (t) => {
  const address = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(address.hostname) && address.pathname.includes("test"));
  const owner = randomUUID();
  const schema = "workflow_" + owner.replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl });
  await admin.query("CREATE SCHEMA " + schema);
  address.searchParams.set("options", "-c search_path=" + schema);
  const isolatedUrl = address.toString();
  const db = new Pool({ connectionString: isolatedUrl });
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const secret = randomUUID() + randomUUID();
  const headers = { "Content-Type": "application/json", "X-Internal-Api-Secret": secret, "X-Owner-Id": owner };
  const children = new Set<ChildProcess>();
  let logs = () => "";
  let stage = "setup";
  function boot(rpm: number, credential = "fixture-backend-key", setup = false) {
    const proc = fork("server/main.ts", setup ? ["migrate"] : [], {
      env: { ...process.env, DATABASE_URL: isolatedUrl, MIGRATION_DATABASE_URL: "", PORT: String(port), QUEUE_MODE: "local", DISPATCH_ENABLED: "true",
        BACKEND_API_SECRET: secret, GEMINI_API_KEY: credential, GEMINI_MODEL: "fixture-model", GEMINI_RPM: String(rpm), GROQ_API_KEY: "", NVIDIA_API_KEY: "",
        OPENROUTER_API_KEY: "", DOMAIN_PACE_MS: "0", SCRAPE_CONCURRENCY: "10", MAX_RETRIES: "1", CLASSIFICATION_BACKLOG_HIGH: "0",
        REQUEST_TIMEOUT_MS: "1000", SITE_HARD_TIMEOUT_MS: "2000", AI_CONCURRENCY: "2", AI_BATCH_SIZE: "5" },
      execArgv: ["--no-warnings", "--import", "./tests/loader.mjs", "--import", "./tests/fixtures/recovery-transport.mjs"],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    children.add(proc);
    let output = "";
    proc.stdout?.on("data", (data) => { output += data; });
    proc.stderr?.on("data", (data) => { output += data; });
    logs = () => output;
    const exit = once(proc, "exit");
    void exit.then(() => children.delete(proc));
    return {
      proc, exit, logs: () => output,
      requests: () => output.split(/\r?\n/).filter((line) => line.startsWith('{"event":"fixture_gemini"')).map((line) =>
        JSON.parse(line) as { at: number; companies: number; status: number }),
    };
  }
  async function stop(instance: ReturnType<typeof boot>, signal?: "SIGINT" | "SIGTERM") {
    if (instance.proc.connected) instance.proc.send(signal ? "fixture:" + signal : "warpbay:stop");
    const [code] = await instance.exit;
    assert.equal(code, 0, instance.logs());
    assert.match(instance.logs(), /screening_shutdown_completed/);
    if (signal) assert.ok(instance.logs().includes('"signal":"' + signal + '"'));
  }
  const ready = () => eventually(async () => {
    const response = await fetch(base + "/readyz").catch(() => null);
    return response?.ok ? true : undefined;
  }, 15000);
  const url = (kind: string, id: number) => "https://recovery-" + kind + "-" + id + ".test";
  const submit = async (name: string, urls: string[]) => {
    const response = await fetch(base + "/jobs", { method: "POST", headers,
      body: JSON.stringify({ name, urls, depth: 1, provider: "gemini" }) });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json()).id as string;
  };
  const status = async (id: string) => {
    const response = await fetch(base + "/jobs/" + id, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const complete = (id: string) => eventually(async () => {
    const job = await status(id);
    return job.status === "completed" ? job : undefined;
  });
  const results = async (id: string) => {
    const response = await fetch(base + "/jobs/" + id + "/results?limit=100", { headers });
    assert.equal(response.status, 200);
    return (await response.json()).results as Array<{ website: string; score: number; status: string; siteState: string; providerUsed: string; quoteVerified?: boolean }>;
  };
  try {
    await migrate(db);
    await assertScreeningSchema(db);
    await db.query("INSERT INTO prospect_users(id,username,username_normalized,password_hash) VALUES($1,$1,$1,'fixture')", [owner]);
    const setup = boot(15, undefined, true);
    assert.equal((await setup.exit)[0], 0, setup.logs());
    assert.match(setup.logs(), /All migrations already applied/);
    const active = boot(15);
    await ready();
    const duplicate = boot(15);
    assert.equal((await duplicate.exit)[0], 1);
    assert.match(duplicate.logs(), /Port .*occupied.*EADDRINUSE.*WarpBay/);
    assert.doesNotMatch(duplicate.logs(), /screening_queue_ready|Unhandled|at Server/);

    const first = await submit("single", [url("expo", 900)]);
    await complete(first);
    const [row] = await results(first);
    assert.ok(row.score >= 70, JSON.stringify(row));
    assert.equal(row.quoteVerified, true);
    assert.match(row.providerUsed, /^gemini/);
    assert.equal(active.requests().length, 1);
    const singleAt = active.requests()[0].at;

    const probe = await fetch(base + "/internal/gemini", { method: "POST", headers,
      body: JSON.stringify({ timeoutMs: 9000, payload: { contents: [{ parts: [{ text: "Reply OK." }] }], generationConfig: { maxOutputTokens: 16 } } }) });
    assert.equal(probe.status, 429);
    assert.equal((await probe.json()).category, "LOCAL_RATE_LIMIT");
    const second = await submit("shared pacing", [url("expo", 901)]);
    await complete(second);
    assert.equal(active.requests().length, 2);
    assert.ok(active.requests()[1].at - singleAt >= 4000);
    const reused = await submit("fresh screening does not reuse another job result", [url("expo", 901)]);
    await complete(reused);
    assert.equal(active.requests().length, 3);
    assert.ok(active.requests()[2].at - active.requests()[1].at >= 4000);
    assert.equal((await status(reused)).screeningMetrics.cached, 0);
    t.diagnostic("Single organiser score " + row.score + " with verified evidence. Fresh jobs and a rejected diagnostic share one real 15 RPM gate.");
    await stop(active, "SIGINT");

    const fast = boot(600);
    await ready();
    const kinds = ["expo","conference","summit","association","mixed","vendor","software","ambiguous","dead","blocked"];
    stage = "ten";
    const ten = await submit("ten mixed websites", kinds.map((kind, index) => url(kind, 920 + index)));
    const tenSummary = await complete(ten);
    assert.equal(tenSummary.organizerCount, 5);
    assert.equal(tenSummary.hybridCount, 1);
    assert.equal(tenSummary.failedResultCount, 2);
    const found = await results(ten);
    for (const [index, kind] of kinds.entries()) {
      const item = found.find((result) => result.website === url(kind, 920 + index));
      assert.ok(item, kind);
      if (index < 5) assert.ok(item.score >= 70, kind + " " + JSON.stringify(item));
      else assert.ok(item.score < 70, kind);
      if (kind === "ambiguous") assert.ok(item.score >= 50, JSON.stringify(item));
      if (kind === "blocked") assert.equal(item.status, "blocked");
      if (kind === "dead") assert.equal(item.siteState, "dead");
    }
    t.diagnostic("Ten fixtures: " + kinds.map((kind, index) => kind + "=" + found.find((item) => item.website === url(kind, 920 + index))?.score).join(", "));

    const started = performance.now();
    const before = fast.requests().length;
    stage = "hundred";
    const hundred = await submit("100 batched websites", Array.from({ length: 100 }, (_, index) => url("expo", 1000 + index)));
    await complete(hundred);
    const screened = await results(hundred);
    assert.equal(screened.length, 100);
    assert.ok(screened.every((item) => item.score >= 70 && item.quoteVerified));
    const batched = fast.requests().slice(before);
    assert.ok(batched.some((request) => request.companies === 5));
    assert.equal(batched.reduce((sum, request) => sum + request.companies, 0), 100);
    t.diagnostic("100 websites in " + ((performance.now() - started) / 1000).toFixed(1) + " s; " + batched.length +
      " mocked requests; mean batch fill " + (100 / batched.length).toFixed(2));

    for (const [index, kind] of ["outage", "limited"].entries()) {
      stage = kind;
      const id = await submit(kind, [url(kind, 1200 + index)]);
      const category = kind === "outage" ? "PROVIDER_UNAVAILABLE" : "UNKNOWN_CAPACITY_LIMIT";
      await eventually(async () => (await status(id)).geminiPause?.category === category ? true : undefined);
      await eventually(async () => (await db.query("SELECT state FROM url_tasks WHERE job_id=$1", [id])).rows[0]?.state === "retry_wait" ? true : undefined);
      const { rows: [checkpoint] } = await db.query("SELECT scraped, scrape_attempts_count,state FROM url_tasks WHERE job_id=$1", [id]);
      assert.ok(checkpoint.scraped);
      assert.equal(checkpoint.scrape_attempts_count, 1);
      assert.notEqual(checkpoint.state, "failed_terminal");
      await db.query("UPDATE gemini_provider_state SET retry_at=now()-interval '1 second' WHERE retry_at IS NOT NULL AND scope=(SELECT gemini_scope FROM jobs WHERE id=$1)", [id]);
      await complete(id);
      assert.ok((await results(id))[0].score >= 70);
      assert.equal((await db.query("SELECT scrape_attempts_count FROM url_tasks WHERE job_id=$1", [id])).rows[0].scrape_attempts_count, 1);
    }
    await stop(fast);
    assert.equal(await fetch(base + "/readyz").catch(() => null), null);

    stage = "invalid";
    const invalid = boot(600, "fixture-action-required");
    await ready();
    const held = await submit("recover after credential correction", [url("expo", 1300)]);
    await eventually(async () => (await status(held)).geminiPause?.category === "PERMISSION_DENIED" ? true : undefined);
    const independent = await submit("independent deterministic outcomes", [url("blocked", 1301), url("exporter", 1302)]);
    await eventually(async () => (await status(independent)).processedCount === 1 ? true : undefined);
    const independentRows = await results(independent);
    assert.equal(independentRows.length, 1);
    assert.ok(independentRows.some((item) => item.status === "blocked"));
    assert.equal((await status(independent)).classificationSummary.negative, 0);
    assert.equal((await status(independent)).successfullyScrapedCount, 1);
    const beforeProbe = invalid.requests().length;
    const scheduled = await fetch(base + "/jobs/" + held + "/recover-classification", { method: "POST", headers, body: JSON.stringify({ probe: true }) });
    assert.equal(scheduled.status, 200);
    assert.equal((await scheduled.json()).probeScheduled, true);
    await eventually(async () => invalid.requests().length === beforeProbe + 1 ? true : undefined);
    await eventually(async () => {
      const pause = (await status(held)).geminiPause;
      return pause?.category === "PERMISSION_DENIED" && !pause.retryAt ? true : undefined;
    });
    await stop(invalid);

    stage = "resumed";
    const resumed = boot(600);
    await ready();
    await complete(held);
    await complete(independent);
    assert.ok((await results(independent)).some((item) => item.providerUsed.startsWith("gemini") && item.score === 15));
    assert.ok((await results(held))[0].score >= 70);
    assert.equal((await db.query("SELECT scrape_attempts_count FROM url_tasks WHERE job_id=$1", [held])).rows[0].scrape_attempts_count, 1);
    const csv = await fetch(base + "/jobs/" + held + "/export.csv", { headers });
    assert.equal(csv.status, 200);
    assert.match(await csv.text(), /Horizon Expo 1300/);
    await stop(resumed, "SIGTERM");
  } catch (error) {
    const { rows } = await db.query("SELECT j.name,j.status,t.state,t.last_error,count(*)::int AS count FROM jobs j JOIN url_tasks t ON t.job_id=j.id WHERE j.owner_id=$1 GROUP BY 1,2,3,4 ORDER BY 1,3", [owner]);
    t.diagnostic("Fixture stage " + stage + " " + JSON.stringify(rows));
    t.diagnostic(logs().split(/\r?\n/).filter((line) => /error|worker_failed|fixture_gemini|screening_queue_ready/.test(line) && !line.includes("http_request")).slice(-15).join("\n"));
    throw error;
  } finally {
    for (const child of children) {
      const exited = once(child, "exit").catch(() => {});
      if (child.connected) child.send("warpbay:stop", () => {});
      const timeout = setTimeout(() => child.kill("SIGKILL"), 35000);
      await exited;
      clearTimeout(timeout);
    }
    await db.end();
    try { await admin.query("DROP SCHEMA " + schema + " CASCADE"); }
    finally { await admin.end(); }
  }
});
