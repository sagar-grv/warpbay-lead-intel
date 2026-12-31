import { Pool, type PoolClient } from "pg";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppConfig } from "./config";
import { observeDuration } from "./performance";

let pool: Pool | undefined;
export function database(cfg: AppConfig): Pool {
  if (!pool) {
    pool = new Pool({
      ...(cfg.databaseUrl ? { connectionString: cfg.databaseUrl } : {
        host: cfg.dbHost, port: cfg.dbPort, database: cfg.dbName, user: cfg.dbUser, password: cfg.dbPassword,
      }),
      max: cfg.dbPoolMax, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000,
    });
    pool.on("error", (error) => console.error(JSON.stringify({ event: "db_idle_error", error: error.message })));
  }
  return pool;
}

export async function transaction<T>(db: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const waitingStarted = Date.now();
  const client = await db.connect();
  observeDuration("dbConnectionWaitMs", Date.now() - waitingStarted);
  const transactionStarted = Date.now();
  try {
    await client.query("BEGIN");
    const value = await fn(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    observeDuration("dbTransactionMs", Date.now() - transactionStarted);
    client.release();
  }
}


const migrationFiles = async () => {
  const folder = join(process.cwd(), "db", "migrations");
  const files = (await readdir(folder)).filter((file) => /^\d+_[\w-]+\.sql$/.test(file)).sort();
  return Promise.all(files.map(async (name) => {
    const sql = await readFile(join(folder, name), "utf8");
    return { name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  }));
};

export async function migrationStatus(db: Pool) {
  const files = await migrationFiles();
  const ledger = await db.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS present");
  const history = ledger.rows[0].present
    ? (await db.query<{ name: string; checksum: string }>("SELECT name,checksum FROM schema_migrations")).rows : [];
  const applied = new Map(history.map((row) => [row.name, row.checksum]));
  const expected = new Map(files.map((file) => [file.name, file.checksum]));
  return {
    pending: files.filter((file) => !applied.has(file.name)).map((file) => file.name),
    drift: history.filter((row) => expected.get(row.name) !== row.checksum).map((row) => row.name),
    applied: history.length,
  };
}

const requiredTables = [
  "jobs", "url_tasks", "company_results", "gemini_provider_state", "task_outbox", "domain_limits",
  "extracted_evidence", "scrape_attempts", "classification_attempts", "provider_usage", "provider_budget_windows",
  "provider_cooldowns", "ai_request_reservations", "classification_cache", "export_partitions", "prospect_users",
  "prospect_sessions", "auth_rate_windows", "registration_challenges", "owner_submission_usage",
];

export async function assertScreeningSchema(db: Pool): Promise<void> {
  const status = await migrationStatus(db);
  if (status.drift.length) throw new Error("Database migration checksum or history drift. Restore the original migrations before starting.");
  if (status.pending.length) throw new Error("Database setup required. Run npm run db:setup.");
  const missing = await db.query("SELECT name FROM unnest($1::text[]) name WHERE to_regclass(name) IS NULL", [requiredTables]);
  if (missing.rowCount) throw new Error("Database schema drift. A required table is missing despite applied migrations.");
  try {
    await db.query("SELECT j.has_source_rows,j.gemini_scope,t.source_rows,t.scraped,t.lease_token,r.screening_origin,r.screened_at,g.scope FROM jobs j CROSS JOIN url_tasks t CROSS JOIN company_results r CROSS JOIN gemini_provider_state g LIMIT 0");
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code !== "42703" && code !== "42P01") throw error;
    throw new Error("Database schema drift. Required columns are missing despite applied migrations.", { cause: error });
  }
}

export async function migrate(db: Pool): Promise<number> {
  const files = await migrationFiles();
  let applied = 0;
  await transaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(72849231)");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    const history = await client.query<{ name: string; checksum: string }>("SELECT name,checksum FROM schema_migrations");
    const expected = new Map(files.map((file) => [file.name, file.checksum]));
    for (const row of history.rows) {
      if (expected.get(row.name) !== row.checksum) throw new Error("Database migration checksum or history drift. Restore the original migrations before setup.");
    }
    const existing = new Set(history.rows.map((row) => row.name));
    for (const file of files) {
      if (existing.has(file.name)) continue;
      await client.query(file.sql);
      await client.query("INSERT INTO schema_migrations(name,checksum) VALUES ($1,$2)", [file.name, file.checksum]);
      applied++;
    }
  });
  return applied;
}
