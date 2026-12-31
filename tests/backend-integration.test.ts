import { decodeGeminiInputs, mockAssessment, mockGeminiResponse } from "./fixtures/gemini-first";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import { Pool } from "pg";
import { once } from "node:events";
import { config } from "../server/config";
import { migrate } from "../server/db";
import { cancelJob, claimTask, createJob, deleteAllJobs, deleteJob, deleteResults, failTask, finishClassification, finishClassificationBatch, finishScrape, jobStatus, ownerSubmissionUsage, recoverExpired, resultPage, retryFailed } from "../server/store";
import { parseScrapeFromHtml } from "@/lib/scraper";
import { classifyWebsite } from "@/lib/classifier";
import { startHttp } from "../server/http";
import { processTask } from "../server/worker";
import { activeWorkerCounts } from "../server/worker";
import { claimOutbox } from "../server/queue";
import { previewClassificationRecovery, recoverClassifications } from "../server/classification-recovery";
import { reserveAiRequest } from "../server/ai-budget";
import { ProviderBudgetError } from "@/lib/llm-fallback";
import { NextRequest } from "next/server.js";
import { ACCOUNT_COOKIE, accountFromRequest, consumeRegistrationProof, createAccountSession, deleteAccountSession, issueRegistrationChallenge, registerAccount, reserveAuthAttempt, verifyAccount } from "@/lib/account";
import { POST as importHistory } from "../src/app/api/account/import/route";

// These mocked cases exercise provider behavior separately from production pacing.
process.env.GEMINI_RPM = "100000";

const testUrl = process.env.TEST_DATABASE_URL;

test("1,000 scraped sites survive Gemini outage and recover through one shared probe", { skip: !testUrl }, async () => {
  const address = new URL(testUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(address.hostname) && address.pathname.includes("test"));
  const previous = { ...process.env };
  const originalFetch = globalThis.fetch;
  const owner = crypto.randomUUID();
  process.env.DATABASE_URL = testUrl;
  process.env.BACKEND_API_SECRET = "test-secret".repeat(4);
  process.env.GEMINI_API_KEY = "outage-simulation-" + owner;
  process.env.GEMINI_MODEL = "simulation-model";
  const cfg = { ...config(), aiBatchSize: 1 };
  const db = new Pool({ connectionString: testUrl, max: 5 });
  const secondWorker = new Pool({ connectionString: testUrl, max: 5 });
  try {
    await migrate(db);
    await db.query("INSERT INTO prospect_users(id,username,username_normalized,password_hash) VALUES($1,$2,$2,'test')", [owner, "fixture-" + owner]);
    const urls = Array.from({ length: 1000 }, (_, i) => `https://expo-${i}-${owner}.test`);
    const job = await createJob(db, cfg, owner, {
      name: "synthetic outage", urls, depth: 1, provider: "gemini",
      sources: [{ row: 1, original: "fixture@example.test", url: urls[0] }],
    });
    const { rows: [scope] } = await db.query("SELECT gemini_scope FROM jobs WHERE id=$1", [job.id]);
    const evidence = parseScrapeFromHtml(urls[0], urls[0], 200,
      "<html><title>Example Trade Show</title><body>Register to exhibit at our annual trade show. Organized by Example Fairs Ltd.</body></html>");
    assert.equal(evidence.siteState, "ok");
    const { rows: tasks } = await db.query<{ id: string }>(
      `UPDATE url_tasks SET state='classification_pending',scraped=$2::jsonb,scrape_attempts_count=1
       WHERE job_id=$1 RETURNING id`, [job.id, JSON.stringify({ ...evidence, geminiRequired: true })]);
    await db.query("DELETE FROM task_outbox WHERE task_id=ANY($1::uuid[])", [tasks.map((t) => t.id)]);
    await db.query(`INSERT INTO task_outbox(task_id,kind,delivery_key)
      SELECT id,'classify','classify:'||id||':1' FROM url_tasks WHERE job_id=$1`, [job.id]);

    let calls = 0;
    globalThis.fetch = async (url) => {
      assert.match(String(url), /^https:\/\/generativelanguage\.googleapis\.com\//);
      calls++;
      return Response.json({ error: { message: "See per day limits." } }, { status: 429 });
    };
    assert.equal(await processTask(db, cfg, tasks[0].id, "classify"), "skipped");
    for (let i = 0; i < 3; i++) {
      const items = await claimOutbox(secondWorker, 10, { scrape: 0, classify: 10 });
      assert.ok(!items.some((item) => tasks.some((task) => task.id === item.task_id)));
    }
    assert.equal(await processTask(secondWorker, cfg, tasks[1].id, "classify"), "skipped");
    assert.equal(calls, 1);
    assert.deepEqual(activeWorkerCounts(), { scrape: 0, classify: 0 });
    assert.equal((await jobStatus(db, owner, job.id)).geminiPause.category, "UNKNOWN_CAPACITY_LIMIT");
    const pausedJob = await jobStatus(db, owner, job.id);
    assert.equal(pausedJob.processedCount, 0);
    assert.equal(pausedJob.successfullyScrapedCount, 1000);
    assert.equal(pausedJob.screeningMetrics.heuristic, 0);
    assert.equal(pausedJob.screeningMetrics.ai, 0);
    const { rows: [preserved] } = await db.query(`SELECT
      count(*) FILTER(WHERE scraped->>'siteState'='ok')::int AS retained,
      count(*) FILTER(WHERE state='failed_terminal')::int AS terminal,
      sum(classification_attempts_count-classification_retry_base)::int AS ordinary_attempts
      FROM url_tasks WHERE job_id=$1`, [job.id]);
    assert.deepEqual(preserved, { retained: 1000, terminal: 0, ordinary_attempts: 0 });

    await db.query("UPDATE gemini_provider_state SET retry_at=now()-interval '1 second' WHERE scope=$1", [scope.gemini_scope]);
    globalThis.fetch = async () => {
      calls++;
      return Response.json({}, { status: 503 });
    };
    await Promise.all([processTask(db, cfg, tasks[2].id, "classify"), processTask(secondWorker, cfg, tasks[3].id, "classify")]);
    assert.equal(calls, 2);
    assert.equal((await jobStatus(db, owner, job.id)).geminiPause.category, "PROVIDER_UNAVAILABLE");

    await db.query("UPDATE gemini_provider_state SET retry_at=now()-interval '1 second' WHERE scope=$1", [scope.gemini_scope]);
    globalThis.fetch = async (_url, init) => {
      calls++;
      return mockGeminiResponse(decodeGeminiInputs(init).map((input) => mockAssessment(input, {
        score: 75, quote: "Register to exhibit at our annual trade show",
      })));
    };
    assert.equal(await processTask(secondWorker, cfg, tasks[4].id, "classify"), "completed");
    assert.equal((await jobStatus(db, owner, job.id)).geminiPause.category, "RECOVERING");
    assert.equal(await processTask(db, cfg, tasks[4].id, "classify"), "skipped");
    assert.equal((await jobStatus(db, owner, job.id)).processedCount, 1);
    assert.equal(calls, 3);

    const retired = await claimTask(db, tasks[5].id, "classify", cfg);
    assert.ok(retired);
    await failTask(db, cfg, retired, "classify", "Gemini HTTP 429: daily quota exhausted", false, 0, true);
    await db.query("INSERT INTO extracted_evidence(task_id,job_id,evidence,content_fingerprint,extracted_at) VALUES($1,$2,$3::jsonb,'fixture',now()-interval '2 days')",
      [retired.id, job.id, JSON.stringify(evidence)]);
    const preview = await previewClassificationRecovery(db, owner, job.id);
    assert.equal(preview?.olderEvidence, 1);
    assert.equal(preview?.freshEvidence, 0);
    assert.equal(await previewClassificationRecovery(db, crypto.randomUUID(), job.id), null);
    assert.equal((await recoverClassifications(db, owner, job.id, { limit: 20 }))?.requeued, 0);
    assert.equal((await recoverClassifications(db, owner, job.id, { limit: 20, allowOlder: true }))?.requeued, 1);
    assert.equal((await recoverClassifications(db, owner, job.id, { limit: 20, allowOlder: true }))?.requeued, 0);
    await db.query("UPDATE gemini_provider_state SET retry_at=now() WHERE scope=$1", [scope.gemini_scope]);
    assert.equal(await processTask(db, cfg, retired.id, "classify"), "completed");
    assert.equal((await jobStatus(db, owner, job.id)).geminiPause, null);
    const { rows: [recovered] } = await db.query("SELECT scrape_attempts_count FROM url_tasks WHERE id=$1", [retired.id]);
    assert.equal(recovered.scrape_attempts_count, 1);
    assert.equal((await resultPage(db, owner, job.id))?.totalCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of ["DATABASE_URL", "BACKEND_API_SECRET", "GEMINI_API_KEY", "GEMINI_MODEL"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await db.query("DELETE FROM jobs WHERE owner_id=$1", [owner]);
    await db.query("DELETE FROM prospect_users WHERE id=$1", [owner]);
    await secondWorker.end();
    await db.end();
  }
});

test("durable Gemini retries and partial batches run without Gemini reservations", { skip: !testUrl }, async () => {
  const address = new URL(testUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(address.hostname) && address.pathname.includes("test"));
  const db = new Pool({ connectionString: testUrl, max: 5 });
  const owner = crypto.randomUUID();
  const originalFetch = globalThis.fetch;
  const keys = ["DATABASE_URL", "BACKEND_API_SECRET", "GEMINI_API_KEY", "GEMINI_MODEL", "GEMINI_VERIFIED_RPM", "GEMINI_VERIFIED_TPM"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.DATABASE_URL = testUrl;
  process.env.BACKEND_API_SECRET = "x".repeat(32);
  process.env.GEMINI_API_KEY = "synthetic-" + owner;
  process.env.GEMINI_MODEL = "gemini-test";
  delete process.env.GEMINI_VERIFIED_RPM;
  delete process.env.GEMINI_VERIFIED_TPM;
  const cfg = { ...config(), aiBatchSize: 5, aiBatchWindowMs: 0, maxRetries: 3 };
  const evidence = new Map<string, string>();
  async function ready(count: number) {
    const urls = Array.from({ length: count }, (_, index) => "https://expo-" + index + "-" + crypto.randomUUID() + ".test");
    const job = await createJob(db, cfg, owner, { name: "provider fixture", urls, depth: 1, provider: "gemini" });
    const { rows } = await db.query<{ id: string; normalized_url: string }>("SELECT id,normalized_url FROM url_tasks WHERE job_id=$1 ORDER BY id", [job.id]);
    for (const [index, entry] of rows.entries()) {
      const quote = "Register to exhibit at the Sample Expo number " + index;
      evidence.set(entry.id, quote);
      const task = await claimTask(db, entry.id, "scrape", cfg);
      assert.ok(task);
      const scraped = parseScrapeFromHtml(entry.normalized_url, entry.normalized_url, 200,
        "<html><title>Sample Expo</title><body><p>" + quote + "</p><p>Organized by Sample Fairs Ltd for business exhibitors.</p></body></html>");
      assert.equal(await finishScrape(db, task, scraped), true);
    }
    return { job, ids: rows.map((row) => row.id) };
  }
  function reply(init: RequestInit | undefined, exclude?: string) {
    return mockGeminiResponse(decodeGeminiInputs(init).filter((input) => input.companyId !== exclude)
      .reverse().map((input) => mockAssessment(input, { score: 80, quote: evidence.get(input.companyId) })));
  }
  try {
    await migrate(db);
    await db.query("INSERT INTO prospect_users(id,username,username_normalized,password_hash) VALUES($1,$2,$2,'test')", [owner, "fixture-" + owner]);
    const before = await db.query("SELECT count(*) AS count FROM ai_request_reservations WHERE provider='gemini'");
    const batch = await ready(5);
    const missing = batch.ids.at(-1)!;
    let calls = 0;
    globalThis.fetch = async (url, init) => {
      assert.match(String(url), /^https:\/\/generativelanguage\.googleapis\.com\//);
      calls++;
      return reply(init, missing);
    };
    assert.equal(await processTask(db, cfg, batch.ids[0], "classify"), "completed");
    assert.equal(await processTask(db, cfg, batch.ids[0], "classify"), "skipped");
    assert.equal(calls, 1);
    assert.equal((await jobStatus(db, owner, batch.job.id)).screeningMetrics.fresh, 4);
    const omitted = await db.query("SELECT state,scraped IS NOT NULL AS retained FROM url_tasks WHERE id=$1", [missing]);
    assert.deepEqual(omitted.rows[0], { state: "retry_wait", retained: true });
    await db.query("UPDATE url_tasks SET next_attempt_at=now() WHERE id=$1", [missing]);
    globalThis.fetch = async (_url, init) => {
      const inputs = decodeGeminiInputs(init);
      assert.deepEqual(inputs.map((input) => input.companyId), [missing]);
      assert.match(String(init?.body), /Correction:/);
      return mockGeminiResponse([mockAssessment(inputs[0], { score: 88, quote: "A fabricated quote from a different company." })]);
    };
    assert.equal(await processTask(db, cfg, missing, "classify"), "completed");
    const reviewed = (await resultPage(db, owner, batch.job.id, undefined, 100, { tier: "hybrid" }))!;
    assert.equal(reviewed.totalCount, 1);
    assert.equal(reviewed.results[0].classification?.validation, "failed");
    assert.equal(reviewed.results[0].classification?.proposedScore, 88);
    assert.equal(reviewed.results[0].classification?.acceptedScore, null);


    const single = await ready(1);
    process.env.GEMINI_VERIFIED_RPM = "0";
    process.env.GEMINI_VERIFIED_TPM = "0";
    globalThis.fetch = async () => Response.json({}, { status: 429, headers: { "Retry-After": "1" } });
    assert.equal(await processTask(db, cfg, single.ids[0], "classify"), "skipped");
    const limited = await db.query("SELECT state,scraped IS NOT NULL AS retained FROM url_tasks WHERE id=$1", [single.ids[0]]);
    assert.deepEqual(limited.rows[0], { state: "retry_wait", retained: true });
    await db.query("UPDATE gemini_provider_state SET retry_at=now()-interval '1 second' WHERE scope=(SELECT gemini_scope FROM jobs WHERE id=$1)", [single.job.id]);
    await db.query("UPDATE url_tasks SET next_attempt_at=now() WHERE id=$1", [single.ids[0]]);
    globalThis.fetch = async (_url, init) => reply(init);
    assert.equal(await processTask(db, cfg, single.ids[0], "classify"), "completed");
    const retry = await db.query("SELECT scrape_attempts_count,classification_attempts_count FROM url_tasks WHERE id=$1", [single.ids[0]]);
    assert.deepEqual(retry.rows[0], { scrape_attempts_count: 1, classification_attempts_count: 2 });

    process.env.GEMINI_API_KEY = "synthetic-invalid-" + owner;
    const invalid = await ready(1);
    globalThis.fetch = async () => Response.json({}, { status: 403 });
    assert.equal(await processTask(db, cfg, invalid.ids[0], "classify"), "skipped");
    const denied = await db.query("SELECT state,last_error,classification_attempts_count FROM url_tasks WHERE id=$1", [invalid.ids[0]]);
    assert.equal(denied.rows[0].state, "retry_wait");
    assert.equal(denied.rows[0].classification_attempts_count, 1);
    assert.equal(denied.rows[0].last_error, "gemini:PERMISSION_DENIED");
    assert.equal((await jobStatus(db, owner, invalid.job.id)).geminiPause.retryAt, null);

    process.env.GEMINI_API_KEY = "synthetic-cancellation-" + owner;
    const cancelled = await ready(1);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    globalThis.fetch = async (_url, init) => {
      entered.resolve();
      await release.promise;
      return reply(init);
    };
    const inFlight = processTask(db, cfg, cancelled.ids[0], "classify");
    try {
      await Promise.race([entered.promise, inFlight.then(() => assert.fail("provider call was expected"))]);
      assert.equal(await cancelJob(db, owner, cancelled.job.id), true);
    } finally {
      release.resolve();
    }
    assert.equal(await inFlight, "skipped");
    assert.equal((await resultPage(db, owner, cancelled.job.id))?.totalCount, 0);

    const redelivered = await ready(1);
    const stale = await claimTask(db, redelivered.ids[0], "classify", cfg);
    assert.ok(stale?.scraped);
    await db.query("UPDATE url_tasks SET lease_until=now()-interval '1 second' WHERE id=$1", [stale.id]);
    await recoverExpired(db, cfg);
    globalThis.fetch = async (_url, init) => reply(init);
    assert.equal(await processTask(db, cfg, stale.id, "classify"), "completed");
    const staleRow = await classifyWebsite(stale.scraped, { provider: "heuristic" });
    assert.equal(await finishClassification(db, stale, staleRow), false);
    assert.equal((await resultPage(db, owner, redelivered.job.id))?.totalCount, 1);
    assert.deepEqual((await db.query("SELECT count(*) AS count FROM ai_request_reservations WHERE provider='gemini'")).rows, before.rows);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await db.query("DELETE FROM jobs WHERE owner_id=$1", [owner]);
    await db.query("DELETE FROM prospect_users WHERE id=$1", [owner]);
    await db.end();
  }
});
test("accounts, backend sessions, rate limits and owner-scoped jobs", { skip: !testUrl }, async () => {
  const dbName = testUrl ? new URL(testUrl).pathname.slice(1).toLowerCase() : "";
  if (!dbName.includes("test")) throw new Error("TEST_DATABASE_URL must name a disposable test database");
  process.env.DATABASE_URL = testUrl;
  process.env.BACKEND_API_SECRET = "test-secret-with-at-least-thirty-two-characters";
  process.env.REGISTRATION_SECRET = "test-registration-secret-with-thirty-two-characters";
  const db = new Pool({ connectionString: testUrl });
  const name = `prospect-${crypto.randomUUID()}`;
  const otherName = `prospect-${crypto.randomUUID()}`;
  let firstId = "", secondId = "", jobId = "";
  try {
    await migrate(db);
    const wrongNonce = await issueRegistrationChallenge();
    assert.equal(await consumeRegistrationProof(wrongNonce, "0".repeat(64)), false);
    const nonce = await issueRegistrationChallenge();
    const proof = createHmac("sha256", process.env.REGISTRATION_SECRET).update(nonce).digest("hex");
    assert.equal(await consumeRegistrationProof(nonce, proof), true);
    assert.equal(await consumeRegistrationProof(nonce, proof), false);
    const first = await registerAccount(name, "a-long-test-password-123!");
    const second = await registerAccount(otherName, "a-long-test-password-456!");
    assert.ok(first && second);
    firstId = first.id; secondId = second.id;
    assert.equal((await verifyAccount(name, "a-long-test-password-123!"))?.id, firstId);
    assert.equal(await verifyAccount(name, "wrong-password"), null);
    const token = await createAccountSession(firstId);
    const request = new NextRequest("http://localhost/api/account/session", { headers: { cookie: `${ACCOUNT_COOKIE}=${token}` } });
    assert.equal((await accountFromRequest(request))?.id, firstId);
    const importRequest = () => new NextRequest("http://localhost/api/account/import", { method: "POST",
      headers: { cookie: `${ACCOUNT_COOKIE}=${token}`, origin: "http://localhost", host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ legacyJobId: "old-browser-job", name: "Old batch", depth: 1, provider: "heuristic", rows: [
        { website: "https://historic-expo.test", companyOrEventName: "Historic Expo", score: 84, status: "done" },
      ] }),
    });
    const imported = await importHistory(importRequest());
    assert.equal(imported.status, 200);
    const importedAgain = await importHistory(importRequest());
    assert.equal(importedAgain.status, 200);
    const importedJobId = (await imported.json()).jobId as string;
    assert.equal((await resultPage(db, firstId, importedJobId, undefined, 10))?.totalCount, 1);
    assert.equal(await resultPage(db, secondId, importedJobId, undefined, 10), null);
    await deleteAccountSession(request);
    assert.equal(await accountFromRequest(request), null);
    const uniqueIp = crypto.randomUUID();
    for (let i = 0; i < 5; i++) assert.equal(await reserveAuthAttempt("register", uniqueIp), true);
    assert.equal(await reserveAuthAttempt("register", uniqueIp), false);
    const job = await createJob(db, config(), firstId, { name: "isolation", urls: ["https://example.test"], depth: 1, provider: "heuristic" });
    jobId = job.id;
    assert.equal((await jobStatus(db, firstId, jobId)).id, jobId);
    assert.equal(await jobStatus(db, secondId, jobId), null);
  } finally {
    if (firstId) await db.query("DELETE FROM jobs WHERE owner_id=$1", [firstId]);
    if (firstId || secondId) await db.query("DELETE FROM prospect_users WHERE id=ANY($1::text[])", [[firstId, secondId].filter(Boolean)]);
    await db.end();
  }
});

test("PostgreSQL durable task lifecycle, duplicate delivery and cancellation", { skip: !testUrl }, async () => {
  const dbName = testUrl ? new URL(testUrl).pathname.slice(1).toLowerCase() : "";
  if (!dbName.includes("test")) throw new Error("TEST_DATABASE_URL must name a disposable test database");
  process.env.DATABASE_URL = testUrl;
  process.env.BACKEND_API_SECRET = "test-secret-with-at-least-thirty-two-characters";
  const cfg = { ...config(), maxRetries: 1, domainPaceMs: 0 };
  const db = new Pool({ connectionString: testUrl, max: 5 });
  const owner = crypto.randomUUID();
  const jobs: string[] = [];
  try {
    await migrate(db);
    await db.query("INSERT INTO prospect_users(id,username,username_normalized,password_hash) VALUES($1,$2,$3,$4)", [owner, `integration-${owner}`, `integration-${owner}`, "test-only"]);
    const created = await createJob(db, cfg, owner, {
      name: "integration", urls: ["https://example-expo.test", "https://example-expo.test/", "https://example-software.test"],
      sources: [
        { row: 2, original: "sales@example-expo.test", url: "https://example-expo.test" },
        { row: 3, original: "info@example-expo.test", url: "https://example-expo.test/" },
      ],
      depth: 1, provider: "heuristic",
    });
    jobs.push(created.id);
    assert.equal(created.totalUrls, 2);
    assert.equal(created.duplicatesRemoved, 1);
    const tasks = await db.query<{ id: string; normalized_url: string }>("SELECT id,normalized_url FROM url_tasks WHERE job_id=$1 ORDER BY normalized_url", [created.id]);
    const firstId = tasks.rows[0].id;
    const claims = await Promise.all([claimTask(db, firstId, "scrape", cfg), claimTask(db, firstId, "scrape", cfg)]);
    assert.equal(claims.filter(Boolean).length, 1);
    const first = claims.find(Boolean)!;
    const scrape = parseScrapeFromHtml(first.normalized_url, first.normalized_url, 200,
      "<html><head><title>Example Expo</title></head><body><h1>Example Expo</h1><p>Book a stand at the B2B trade show.</p><footer>Organized by Example Trade Fairs Ltd. info@examplefairs.com</footer></body></html>");
    assert.equal(await finishScrape(db, first, scrape), true);
    assert.equal(await claimTask(db, firstId, "scrape", cfg), null);
    const classify = await claimTask(db, firstId, "classify", cfg);
    assert.ok(classify);
    const row = await classifyWebsite(scrape, { provider: "heuristic" });
    assert.equal(await finishClassification(db, classify, row), true);
    assert.equal(await finishClassification(db, classify, row), false);
    const second = await claimTask(db, tasks.rows[1].id, "scrape", cfg);
    assert.ok(second);
    await failTask(db, cfg, second, "scrape", "Synthetic failure");
    const status = await jobStatus(db, owner, created.id);
    assert.equal(status.status, "completed");
    assert.equal(status.failedCount, 1);
    assert.equal(status.screeningMetrics.fresh, 1);
    assert.equal(status.hasSourceRows, true);
    const server = startHttp(db, { ...cfg, port: 0 });
    if (!server.listening) await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const request = (id: string) => fetch("http://127.0.0.1:" + address.port + "/jobs/" + created.id + "/export.csv",
        { headers: { "x-owner-id": id, "x-internal-api-secret": cfg.apiSecret } });
      assert.equal((await request(crypto.randomUUID())).status, 404);
      const response = await request(owner);
      assert.equal(response.status, 200);
      const csv = await response.text();
      assert.match(csv, /Source row,Original email,Original website,Screened URL/);
      assert.match(csv, /2,sales@example-expo\.test,,https:\/\/example-expo\.test/);
      assert.match(csv, /3,info@example-expo\.test,,https:\/\/example-expo\.test/);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    const page = await resultPage(db, owner, created.id, undefined, 10);
    assert.equal(page?.results.length, 2);
    assert.equal(page?.totalCount, 2);
    const filtered = await resultPage(db, owner, created.id, undefined, 10, { search: "example-expo" });
    assert.equal(filtered?.totalCount, 1);
    assert.equal(filtered?.results.length, 1);
    const cachedJob = await createJob(db, cfg, owner, { name: "reuse", urls: [first.normalized_url], depth: 1, provider: "heuristic" });
    jobs.push(cachedJob.id);
    assert.equal((await jobStatus(db, owner, cachedJob.id)).status, "running");
    assert.equal((await resultPage(db, owner, cachedJob.id, undefined, 10))?.totalCount, 0);
    assert.equal((await db.query("SELECT 1 FROM task_outbox o JOIN url_tasks t ON t.id=o.task_id WHERE t.job_id=$1", [cachedJob.id])).rowCount, 1);
    assert.equal(await retryFailed(db, owner, created.id), 1);
    const retried = await claimTask(db, tasks.rows[1].id, "scrape", cfg);
    assert.ok(retried);
    assert.equal(retried.scrape_attempts_count, 2);
    const other = await createJob(db, cfg, owner, { name: "cancel", urls: ["https://cancel-example.test"], depth: 1, provider: "heuristic" });
    jobs.push(other.id);
    const otherTask = await db.query<{ id: string }>("SELECT id FROM url_tasks WHERE job_id=$1", [other.id]);
    const inFlight = await claimTask(db, otherTask.rows[0].id, "scrape", cfg);
    assert.ok(inFlight);
    assert.equal(await cancelJob(db, owner, other.id), true);
    assert.equal(await finishScrape(db, inFlight, scrape), false);
    assert.equal((await jobStatus(db, owner, other.id)).status, "cancelled");
    const bulkJob = await createJob(db, cfg, owner, { name: "bulk", urls: ["https://bulk-one.test", "https://bulk-two.test"], depth: 1, provider: "heuristic" });
    jobs.push(bulkJob.id);
    const bulkIds = await db.query<{ id: string }>("SELECT id FROM url_tasks WHERE job_id=$1 ORDER BY id", [bulkJob.id]);
    const bulkEntries = [];
    for (const item of bulkIds.rows) {
      const scrapedTask = await claimTask(db, item.id, "scrape", cfg);
      assert.ok(scrapedTask);
      assert.equal(await finishScrape(db, scrapedTask, scrape), true);
      const classificationTask = await claimTask(db, item.id, "classify", cfg);
      assert.ok(classificationTask);
      bulkEntries.push({ task: classificationTask, row: await classifyWebsite(scrape, { provider: "heuristic" }) });
    }
    assert.equal((await finishClassificationBatch(db, bulkEntries)).size, 2);
    assert.equal((await finishClassificationBatch(db, bulkEntries)).size, 0);
    assert.equal((await resultPage(db, owner, bulkJob.id, undefined, 10))?.totalCount, 2);
    const temporary = await db.query<{ count: string }>("SELECT count(*)::text AS count FROM extracted_evidence WHERE job_id=$1", [bulkJob.id]);
    assert.equal(Number(temporary.rows[0].count), 0);
    await db.query(
      `INSERT INTO classification_cache(cache_key,owner_id,normalized_url,content_fingerprint,provider,model,prompt_version,schema_version,row_data,expires_at,task_id)
       VALUES($1,$2,'https://bulk-one.test','test-fingerprint','gemini','test-model','test','test','{}'::jsonb,now()+interval '1 hour',$3)`,
      [`test-cache-${crypto.randomUUID()}`, owner, bulkIds.rows[0].id]
    );
    await db.query("INSERT INTO provider_usage(task_id,provider,model,outcome) VALUES($1,'gemini','test-model','ok')", [bulkIds.rows[0].id]);
    const usageBeforeDelete = await ownerSubmissionUsage(db, owner);
    assert.equal(await deleteResults(db, crypto.randomUUID(), bulkJob.id, [bulkIds.rows[0].id]), 0);
    assert.equal(await deleteResults(db, owner, bulkJob.id, [bulkIds.rows[0].id]), 1);
    assert.equal((await resultPage(db, owner, bulkJob.id, undefined, 10))?.totalCount, 1);
    assert.equal((await db.query("SELECT 1 FROM url_tasks WHERE id=$1", [bulkIds.rows[0].id])).rowCount, 0);
    assert.equal((await db.query("SELECT 1 FROM classification_cache WHERE task_id=$1", [bulkIds.rows[0].id])).rowCount, 0);
    assert.equal((await db.query("SELECT 1 FROM provider_usage WHERE task_id=$1", [bulkIds.rows[0].id])).rowCount, 0);
    assert.equal(await deleteJob(db, crypto.randomUUID(), bulkJob.id), false);
    assert.equal(await deleteJob(db, owner, bulkJob.id), true);
    assert.equal(await resultPage(db, owner, bulkJob.id, undefined, 10), null);
    assert.deepEqual(await ownerSubmissionUsage(db, owner), usageBeforeDelete);
    assert.ok((await deleteAllJobs(db, owner)) >= 1);
    assert.equal((await db.query("SELECT 1 FROM jobs WHERE owner_id=$1", [owner])).rowCount, 0);
    assert.deepEqual(await ownerSubmissionUsage(db, owner), usageBeforeDelete);
  } finally {
    for (const id of jobs) await db.query("DELETE FROM jobs WHERE id=$1", [id]);
    await db.query("DELETE FROM prospect_users WHERE id=$1", [owner]);
    await db.end();
  }
});

test("shared AI budget caps concurrent raw requests across providers and preserves capacity on denial", { skip: !testUrl }, async () => {
  const dbName = testUrl ? new URL(testUrl).pathname.slice(1).toLowerCase() : "";
  if (!dbName.includes("test")) throw new Error("TEST_DATABASE_URL must name a disposable test database");
  process.env.DATABASE_URL = testUrl;
  process.env.BACKEND_API_SECRET = "test-secret-with-at-least-thirty-two-characters";
  const cfg = { ...config(), aiGlobalRpm: 3, providerRpm: 10, providerTpm: 100000 };
  const db = new Pool({ connectionString: testUrl, max: 5 });
  try {
    await migrate(db);
    await db.query("DELETE FROM ai_request_reservations");
    await db.query("DELETE FROM provider_budget_windows WHERE provider IN ('test-groq','test-gemini')");
    const results = await Promise.allSettled(Array.from({ length: 7 }, (_, index) =>
      reserveAiRequest(db, cfg, index % 2 ? "test-gemini" : "test-groq", "A short test prompt")));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 3);
    assert.equal(results.filter((result) => result.status === "rejected" && result.reason instanceof ProviderBudgetError).length, 4);
    const count = await db.query<{ count: string }>("SELECT count(*)::text AS count FROM ai_request_reservations");
    assert.equal(Number(count.rows[0].count), 3);
  } finally {
    await db.query("DELETE FROM ai_request_reservations");
    await db.query("DELETE FROM provider_budget_windows WHERE provider IN ('test-groq','test-gemini')");
    await db.end();
  }
});

test("fresh Gemini jobs evaluate every usable company and aggregate the full job beyond one page", { skip: !testUrl }, async () => {
  const address = new URL(testUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(address.hostname) && address.pathname.includes("test"));
  const originalFetch = globalThis.fetch;
  const previous = { ...process.env };
  const owner = crypto.randomUUID();
  process.env.DATABASE_URL = testUrl;
  process.env.BACKEND_API_SECRET = "fixture-secret".repeat(4);
  process.env.GEMINI_API_KEY = "fresh-coverage-" + owner;
  process.env.GEMINI_MODEL = "synthetic-coverage";
  const cfg = { ...config(), aiBatchSize: 5, aiBatchWindowMs: 0, domainPaceMs: 0 };
  const db = new Pool({ connectionString: testUrl, max: 5 });
  try {
    await migrate(db);
    await db.query("INSERT INTO prospect_users(id,username,username_normalized,password_hash) VALUES($1,$2,$2,'test')", [owner, "fixture-" + owner]);
    const urls = Array.from({ length: 105 }, (_, index) => "https://company-" + index + "-" + owner + ".test");
    const blocked = "https://denied-" + owner + ".test";
    const shell = "https://shell-" + owner + ".test";
    const job = await createJob(db, cfg, owner, { name: "fresh full job coverage", urls: [...urls, blocked, shell, urls[0]], provider: "gemini", depth: 1 });
    const tasks = (await db.query<{ id: string; normalized_url: string }>(
      "SELECT id,normalized_url FROM url_tasks WHERE job_id=$1 ORDER BY id", [job.id])).rows;
    assert.equal(tasks.length, 107);
    const providerInputs = new Set<string>();
    const scores = new Map<string, number>();
    let calls = 0;
    globalThis.fetch = async (url, init) => {
      assert.match(String(url), /^https:\/\/generativelanguage\.googleapis\.com\//);
      calls++;
      const input = decodeGeminiInputs(init);
      assert.ok(input.length <= 5);
      return mockGeminiResponse(input.map((item) => {
        assert.ok(!providerInputs.has(item.companyId), "new request for an already accepted record");
        providerInputs.add(item.companyId);
        const negative = new URL(item.originalUrl).hostname.startsWith("company-1-");
        const score = negative ? 15 : new URL(item.originalUrl).hostname.startsWith("company-2-") ? 84 : 90;
        scores.set(item.companyId, score);
        return mockAssessment(item, { decision: negative ? "NOT_ORGANISER" : "CONFIRMED_ORGANISER", score });
      }));
    };
    for (const task of tasks) {
      await processTask(db, cfg, task.id, "scrape", async (url) => {
        const path = new URL(url).hostname;
        if (path.startsWith("denied-")) return parseScrapeFromHtml(url, url, 403, "<title>Access denied</title>");
        if (path.startsWith("shell-")) return parseScrapeFromHtml(url, url, 200, "<title>Shell</title><p>Enable JavaScript to run this app.</p>");
        const text = path.startsWith("company-1-") ? "We build stands and rent furniture for other companies." : "We run our own annual manufacturing conference.";
        return parseScrapeFromHtml(url, url, 200, "<title>Sample Company</title><p>" + text + "</p>");
      });
    }
    for (const task of tasks) await processTask(db, cfg, task.id, "classify");
    assert.equal(providerInputs.size, 105);
    assert.equal(calls, 21, "105 company IDs were carried by 21 batched requests");
    const status = await jobStatus(db, owner, job.id);
    assert.deepEqual(status.classificationSummary, {
      scoreBands: [104, 0, 0, 0, 1], gemini: 105, confirmed: 104, review: 0, negative: 1, insufficient: 1,
      blocked: 1, unavailable: 0, technical: 0,
    });
    const page = (await resultPage(db, owner, job.id))!;
    assert.equal(page.totalCount, 107);
    assert.equal(page.results.length, 100);
    assert.ok(page.nextCursor);
    const low = (await resultPage(db, owner, job.id, undefined, 100, { tier: "not_organiser" }))!;
    assert.equal(low.totalCount, 1);
    assert.equal(low.results[0].score, 15);
    const noContact = (await resultPage(db, owner, job.id, undefined, 100, { freshness: "unknown", contact: "missing", tier: "organizers" }))!;
    assert.equal(noContact.totalCount, 104);
    const resultRows = (await db.query<{ task_id: string; score: number }>("SELECT task_id,score FROM company_results WHERE job_id=$1", [job.id])).rows;
    for (const result of resultRows) {
      if (scores.has(result.task_id)) assert.equal(result.score, scores.get(result.task_id));
    }
    await processTask(db, cfg, tasks[0].id, "classify");
    assert.equal(calls, 21);

    const second = await createJob(db, cfg, owner, { name: "fresh repeat", urls: [urls[0]], provider: "gemini", depth: 1 });
    const retryTask = (await db.query<{ id: string }>("SELECT id FROM url_tasks WHERE job_id=$1", [second.id])).rows[0];
    await processTask(db, cfg, retryTask.id, "scrape", async (url) => parseScrapeFromHtml(url, url, 200,
      "<title>Sample Company</title><p>We run our own annual manufacturing conference.</p>"));
    await processTask(db, cfg, retryTask.id, "classify");
    assert.equal(calls, 22);
    assert.equal((await jobStatus(db, owner, second.id)).screeningMetrics.cached, 0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of ["DATABASE_URL", "BACKEND_API_SECRET", "GEMINI_API_KEY", "GEMINI_MODEL"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await db.query("DELETE FROM jobs WHERE owner_id=$1", [owner]);
    await db.query("DELETE FROM prospect_users WHERE id=$1", [owner]);
    await db.end();
  }
});
