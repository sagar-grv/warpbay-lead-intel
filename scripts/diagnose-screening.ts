import { createConnection } from "node:net";
import { readFileSync } from "node:fs";
import { parseArgs, parseEnv } from "node:util";
import { config } from "../server/config";
import { assertScreeningSchema, database, migrationStatus } from "../server/db";
import { geminiConfig } from "../server/gemini-pause";
import { previewClassificationRecovery, recoverClassifications } from "../server/classification-recovery";
import { geminiBackendRequest } from "../src/lib/gemini-relay";
import { geminiRpm } from "../src/lib/gemini-gateway";

const mode = process.argv[2];
const { values } = parseArgs({ args: process.argv.slice(3), options: {
  "job-id": { type: "string" }, "owner-id": { type: "string" }, "dry-run": { type: "boolean" },
  apply: { type: "boolean" }, limit: { type: "string" }, "allow-older": { type: "boolean" },
  probe: { type: "boolean" }, live: { type: "boolean" }, check: { type: "boolean" },
}});
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function readEnv(path: string) {
  try { return parseEnv(readFileSync(path, "utf8")); }
  catch { return {}; }
}
function safeModel(value: string) {
  return /^[a-zA-Z0-9._/-]{1,120}$/.test(value) ? value : "unrecognized model format";
}

async function run() {
  if (!["gemini", "environment", "job", "recover", "doctor"].includes(mode)) throw new Error("Unknown command");
  const local = { ...readEnv(".env.local"), ...readEnv(".env.development.local") };
  if (mode === "doctor") return doctor(local);
  if (mode === "gemini" && !values["job-id"] && !values.live) {
    const target = geminiConfig("gemini", null);
    return { source: target?.source ?? "backend", credentialPresent: Boolean(target),
      frontendOverridePresent: Boolean(local.GEMINI_API_KEY?.trim()),
      frontendMatchesBackend: local.GEMINI_API_KEY?.trim() ? local.GEMINI_API_KEY.trim() === target?.key : null,
      requestedModel: safeModel(target?.model ?? process.env.GEMINI_MODEL?.trim() ?? "gemini-flash-lite-latest"), rpm: geminiRpm(), scope: "process-local" };
  }
  if (mode === "gemini" && values.live && !values["job-id"]) return connection();
  if (mode === "environment" && !values.check) {
    const target = geminiConfig("gemini", null);
    const backend = local.API_BASE_URL || process.env.API_BASE_URL;
    return { runtime: process.env.K_SERVICE ? "cloud-run" : "local", revision: process.env.K_REVISION || null,
      delivery: process.env.QUEUE_MODE || "local", frontendBackendConfigured: Boolean(backend),
      backendReachable: null, databaseConnected: null,
      frontendDatabaseMatchesBackend: local.DATABASE_URL ? local.DATABASE_URL === process.env.DATABASE_URL : null,
      model: target ? safeModel(target.model) : null, credentialPresent: Boolean(target) };
  }
  if (mode === "recover" && (Boolean(values.apply) === Boolean(values["dry-run"]))) throw new Error("Choose exactly one of --dry-run or --apply");
  if (mode === "recover" && values.apply && !uuid.test(values["owner-id"] || "")) throw new Error("--apply requires --owner-id");
  if (mode !== "environment" && !uuid.test(values["job-id"] || "")) throw new Error("--job-id must be a UUID");
  const cfg = config();
  const db = database(cfg);
  const client = await db.connect();
  let released = false;
  try {
    await client.query("BEGIN READ ONLY");
    if (mode === "environment") {
      const { rows: [schema] } = await client.query("SELECT to_regclass('jobs') IS NOT NULL AS jobs, to_regclass('gemini_provider_state') IS NOT NULL AS provider_pause");
      const backend = local.API_BASE_URL || process.env.API_BASE_URL;
      let health: { ok: boolean; delivery: string | null; revision: string | null } | null = null;
      if (backend) {
        try {
          const url = new URL("/healthz", backend);
          if (url.protocol !== "https:" && url.hostname !== "localhost") throw new Error("Unsafe backend URL");
          const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
          const payload = await response.json();
          health = { ok: response.ok && payload.ok === true,
            delivery: ["cloud_tasks", "local_worker"].includes(payload.delivery) ? payload.delivery : null,
            revision: /^[a-zA-Z0-9-]{1,100}$/.test(payload.revision || "") ? payload.revision : null };
        } catch { health = { ok: false, delivery: null, revision: null }; }
      }
      return { runtime: process.env.K_SERVICE ? "cloud-run" : "local", databaseConnected: true, schema, delivery: cfg.queueMode, backend: health,
        frontendDatabaseMatchesBackend: local.DATABASE_URL ? local.DATABASE_URL === process.env.DATABASE_URL : null,
        requestedModel: safeModel(process.env.GEMINI_MODEL?.trim() || "gemini-flash-lite-latest") };
    }
    const { rows: [job] } = await client.query(
      "SELECT owner_id,provider,to_jsonb(j)->>'llm_config_encrypted' AS llm_config_encrypted FROM jobs j WHERE id=$1 AND to_jsonb(j)->>'archived_at' IS NULL AND ($2::text IS NULL OR owner_id=$2)",
      [values["job-id"], values["owner-id"] ?? null]);
    if (!job) throw new Error("Job not found in the configured database for the selected owner");
    if (mode === "gemini") {
      if (values.live) {
        await client.query("ROLLBACK");
        client.release();
        released = true;
        return connection(values["job-id"], job.owner_id);
      }
      const target = geminiConfig(job.provider, job.llm_config_encrypted);
      const { rows: [usage] } = await client.query(
        `SELECT max(u.created_at) FILTER (WHERE u.outcome='ok') AS last_success
         FROM provider_usage u JOIN url_tasks t ON t.id=u.task_id WHERE t.job_id=$1 AND u.provider='gemini'`, [values["job-id"]]);
      return { credentialPresent: Boolean(target), source: target?.source, jobOverrideSnapshotPresent: Boolean(job.llm_config_encrypted),
        requestedModel: target && safeModel(target.model), rpm: cfg.geminiRpm, scope: "process-local", lastSuccessfulGeminiRequest: usage.last_success,
        providerStatus: target ? (await client.query("SELECT category,retry_at,probe_until FROM gemini_provider_state WHERE scope=$1", [target.scope])).rows[0] ?? null : null };
    }
    // Preview and apply routines acquire their own connection after this
    // read-only transaction has released its slot, including on pool size 1.
    await client.query("ROLLBACK");
    client.release();
    released = true;
    const owner = job.owner_id;
    const id = values["job-id"]!;
    if (mode === "recover" && values.apply) return await recoverClassifications(db, owner, id,
      { limit: Number(values.limit ?? "20"), allowOlder: values["allow-older"], probe: values.probe });
    const counts = await previewClassificationRecovery(db, owner, id);
    if (!counts) throw new Error("Job no longer available");
    const eligible = counts.freshEvidence + (values["allow-older"] ? counts.olderEvidence : 0);
    const configuredLimit = Number(values.limit ?? eligible);
    if (!Number.isInteger(configuredLimit) || configuredLimit < 0) throw new Error("Invalid recovery limit");
    const selected = Math.min(eligible, configuredLimit, mode === "recover" ? 1000 : eligible);
    return { ...counts, eligible, selected, estimatedGeminiCalls: { minimumIfBatched: Math.ceil(selected / cfg.aiBatchSize), individual: selected } };
  } finally {
    if (!released) {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
    await db.end();
  }
}

async function doctor(local: Record<string, string | undefined>) {
  const version = Number(process.versions.node.split(".")[0]);
  const cfg = config({ requireApiSecret: false });
  const db = database(cfg);
  const probe = async (url: URL) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: "manual" });
      return { status: response.status, body: url.pathname === "/" ? null : await response.json().catch(() => null) };
    } catch { return { status: 0, body: null }; }
  };
  const frontendPort = Number(process.env.FRONTEND_PORT || 3000);
  const tcpOccupied = (port: number) => new Promise<boolean>((resolve) => {
    const connection = createConnection({ host: "localhost", port });
    const complete = (occupied: boolean) => { connection.destroy(); resolve(occupied); };
    connection.once("connect", () => complete(true));
    connection.once("error", () => complete(false));
    connection.setTimeout(750, () => complete(false));
  });
  const base = process.env.API_BASE_URL || local.API_BASE_URL || `http://localhost:${cfg.port}`;
  let backendUrl: URL;
  try {
    backendUrl = new URL(base);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(backendUrl.hostname) && backendUrl.protocol !== "https:") throw new Error();
  } catch { throw new Error("Invalid backend address"); }
  const [health, ready, front, diagnostics, frontendOccupied, backendOccupied] = await Promise.all([
    probe(new URL("/healthz", backendUrl)), probe(new URL("/readyz", backendUrl)),
    probe(new URL(`http://localhost:${frontendPort}/api/account/session`)),
    geminiBackendRequest("/internal/gemini/status").then((response) => response.ok ? response.json() : null).catch(() => null),
    tcpOccupied(frontendPort), tcpOccupied(cfg.port),
  ]);
  let databaseStatus = "Unavailable";
  let schema = "Unavailable";
  let migrations: Awaited<ReturnType<typeof migrationStatus>> | null = null;
  try {
    await db.query("SELECT 1");
    databaseStatus = "Connected";
    migrations = await migrationStatus(db);
    await assertScreeningSchema(db);
    schema = "Ready";
  } catch (error) {
    if (databaseStatus === "Connected") schema = error instanceof Error && error.message.startsWith("Database setup")
      ? "Setup required. Run npm run db:setup." : "Schema or migration drift detected";
  } finally { await db.end(); }
  const target = geminiConfig("gemini", null);
  const recognized = health.body?.service === "warpbay-prospect" || ["local_worker", "cloud_tasks"].includes(health.body?.delivery);
  return {
    node: { version: process.versions.node, status: version >= 24 ? "Compatible" : "Node 24 or later required" },
    frontend: { status: front.body?.required === true ? "WarpBay frontend already running"
      : front.status || frontendOccupied ? "Port occupied by an unrecognized service" : "Port available", http: front.status || null },
    backend: { status: recognized ? "WarpBay already running" : health.status || backendOccupied ? "Port occupied by an unrecognized service" : "Service unavailable",
      health: health.status || null, readiness: ready.status || null, compatible: health.body?.service === "warpbay-prospect" },
    database: databaseStatus, schema, migrations, worker: cfg.queueMode,
    configuration: { registrationSecretPresent: Boolean(local.REGISTRATION_SECRET || process.env.REGISTRATION_SECRET),
      databasePresent: Boolean(cfg.databaseUrl || cfg.dbHost), backendSecretPresent: Boolean(cfg.apiSecret),
      frontendBackendPortMatches: backendUrl.protocol === "https:" || Number(backendUrl.port || 80) === cfg.port,
      frontendDatabaseMatches: !local.DATABASE_URL || local.DATABASE_URL === cfg.databaseUrl,
      frontendGeminiOverrideIgnored: Boolean(local.GEMINI_API_KEY) },
    gemini: diagnostics || { credentialPresent: Boolean(target), source: target?.source || "backend", model: safeModel(target?.model || "gemini-flash-lite-latest"),
      rpm: cfg.geminiRpm, scope: "process-local", pause: null, status: "Running gateway diagnostics unavailable" },
    liveGeminiVerified: false,
  };
}

async function connection(jobId?: string, ownerId?: string) {
  const response = await geminiBackendRequest("/internal/gemini", {
    jobId, timeoutMs: 10000,
    payload: { contents: [{ parts: [{ text: "Reply OK." }] }], generationConfig: { maxOutputTokens: 16 } },
  }, ownerId);
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    process.exitCode = 1;
    return { connected: false, status: response.status, category: failure?.category || "GATEWAY_UNAVAILABLE",
      retryAfterMs: failure?.retryAfterMs || 0 };
  }
  const model = response.headers.get("x-warpbay-gemini-model");
  return { connected: true, source: jobId ? "job configuration" : "backend", model: model ? safeModel(model) : null };
}

try {
  console.log(JSON.stringify(await run(), null, 2));
} catch (error) {
  const message = error instanceof Error && /^(?:--|Choose |Job |Cancelled |Recovery limit |Invalid recovery limit|Unknown command|Gemini credential missing|Invalid backend address|Missing required environment variable|Set DATABASE_URL|GEMINI_RPM must)/.test(error.message)
    ? error.message : "Diagnostic failed. Check database schema/connectivity and backend configuration.";
  const code = (error as { code?: string } | null)?.code;
  console.error(message + (code && /^[0-9A-Z]{5}$/.test(code) ? " SQLSTATE " + code : ""));
  process.exitCode = 1;
}
