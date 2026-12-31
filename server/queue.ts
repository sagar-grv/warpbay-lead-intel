import { createHash, randomUUID } from "node:crypto";
import { CloudTasksClient } from "@google-cloud/tasks";
import type { Pool } from "pg";
import type { AppConfig } from "./config";
import { transaction } from "./db";
import { reconcileCompletedJobs, recoverExpired, type WorkKind } from "./store";
import { processTask } from "./worker";
import { BoundedRunner } from "./bounded-runner";

export interface DispatchItem { id: string; task_id: string; kind: WorkKind; delivery_key: string }
export interface QueueAdapter { send(item: DispatchItem): Promise<void> }

let preferClassificationForSingleSlot = true;

export async function claimOutbox(db: Pool, limit: number, capacity?: { scrape: number; classify: number }): Promise<DispatchItem[]> {
  return transaction(db, async (client) => {
    const claimKind = async (kind: WorkKind, count: number): Promise<DispatchItem[]> => {
      if (count <= 0) return [];
      const res = await client.query<DispatchItem>(
        `SELECT o.id,o.task_id,o.kind,o.delivery_key FROM task_outbox o
       JOIN url_tasks t ON t.id=o.task_id JOIN jobs j ON j.id=t.job_id
       WHERE o.kind=$1 AND o.state IN ('pending','dispatching') AND o.next_attempt_at<=now()
         AND (o.claim_until IS NULL OR o.claim_until<now())
         AND NOT EXISTS (SELECT 1 FROM gemini_provider_state g WHERE g.scope=j.gemini_scope
           AND (g.retry_at IS NULL OR g.retry_at>now() OR g.probe_until>now())
           AND (($1='classify' AND t.scraped IS NOT NULL
              AND (t.scraped->>'geminiRequired'='true' OR t.last_error LIKE 'gemini:%')) OR ($1='scrape' AND EXISTS (
             SELECT 1 FROM url_tasks p WHERE p.job_id=j.id AND p.scraped IS NOT NULL AND (p.scraped->>'geminiRequired'='true' OR p.last_error LIKE 'gemini:%')
             AND p.state IN ('classification_pending','queued','retry_wait') LIMIT 1 OFFSET 499))))
         AND j.status='running' AND t.state NOT IN ('completed','failed_terminal','cancelled')
       ORDER BY o.next_attempt_at,o.id LIMIT $2 FOR UPDATE OF o SKIP LOCKED`, [kind, count]
      );
      return res.rows;
    };
    // Reserve some capacity for classification so a large scrape upload cannot keep progress at 0%.
    const classificationSlots = capacity ? Math.min(capacity.classify, limit) : limit === 1
      ? (preferClassificationForSingleSlot ? 1 : 0)
      : Math.max(1, Math.floor(limit / 3));
    if (!capacity && limit === 1) preferClassificationForSingleSlot = !preferClassificationForSingleSlot;
    const classifications = await claimKind("classify", classificationSlots);
    const scrapes = await claimKind("scrape", capacity ? Math.min(capacity.scrape, limit - classifications.length) : limit - classifications.length);
    const rows = [...classifications, ...scrapes];
    if (rows.length) await client.query(
      "UPDATE task_outbox SET state='dispatching',claim_until=now()+interval '2 minutes',attempts=attempts+1 WHERE id = ANY($1::uuid[])",
      [rows.map((row) => row.id)]
    );
    return rows;
  });
}

export async function markDispatched(db: Pool, item: DispatchItem) {
  await transaction(db, async (client) => {
    await client.query("UPDATE task_outbox SET state='dispatched',claim_until=NULL,dispatched_at=now(),last_error=NULL WHERE id=$1", [item.id]);
    await client.query("UPDATE url_tasks SET state='queued',updated_at=now() WHERE id=$1 AND state IN ('pending','retry_wait') AND $2='scrape'", [item.task_id, item.kind]);
    await client.query("UPDATE url_tasks SET state='queued',updated_at=now() WHERE id=$1 AND state IN ('classification_pending','scraped','retry_wait') AND $2='classify'", [item.task_id, item.kind]);
  });
}

async function markLocalCompleted(db: Pool, item: DispatchItem) {
  // The local worker already committed the task state. Marking it queued here
  // cannot help and would add two unnecessary UPDATE round trips per task.
  await db.query("UPDATE task_outbox SET state='dispatched',claim_until=NULL,dispatched_at=now(),last_error=NULL WHERE id=$1", [item.id]);
}

export async function markDispatchFailed(db: Pool, item: DispatchItem, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  await db.query(
    `UPDATE task_outbox SET state='pending',claim_until=NULL,last_error=$2,next_attempt_at=now()+interval '30 seconds'
     WHERE id=$1`, [item.id, message.slice(0, 500)]
  );
}

export class CloudTaskQueue implements QueueAdapter {
  private client: CloudTasksClient;
  private cfg: AppConfig;
  private projectId: string;
  constructor(cfg: AppConfig) {
    this.cfg = cfg;
    const encoded = process.env.GOOGLE_TASK_BASE64?.trim();
    if (encoded) {
      const credentials = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
      if (!credentials.project_id || !credentials.client_email || !credentials.private_key) throw new Error("GOOGLE_TASK_BASE64 is not a service-account credential");
      this.projectId = credentials.project_id;
      if (process.env.GCP_PROJECT_ID && process.env.GCP_PROJECT_ID !== this.projectId) throw new Error("GCP_PROJECT_ID does not match service-account project");
      this.client = new CloudTasksClient({ projectId: this.projectId, credentials });
    } else {
      this.projectId = process.env.GCP_PROJECT_ID!;
      this.client = new CloudTasksClient();
    }
  }

  async close() { await this.client.close(); }

  private taskName(item: Pick<DispatchItem, "kind" | "delivery_key">) {
    const queue = item.kind === "scrape" ? process.env.GCP_TASKS_SCRAPE_QUEUE || "warpbay-prospect-scrape" : process.env.GCP_TASKS_CLASSIFICATION_QUEUE || "warpbay-prospect-classify";
    const parent = this.client.queuePath(this.projectId, process.env.GCP_REGION || "asia-south1", queue);
    return { parent, name: `${parent}/tasks/${createHash("sha256").update(item.delivery_key).digest("hex")}` };
  }

  async exists(item: Pick<DispatchItem, "kind" | "delivery_key">) {
    try {
      await this.client.getTask({ name: this.taskName(item).name });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code === 5) return false;
      throw error;
    }
  }

  async send(item: DispatchItem) {
    const baseUrl = item.kind === "scrape" ? process.env.GCP_SCRAPE_WORKER_URL! : process.env.GCP_CLASSIFICATION_WORKER_URL!;
    const audience = item.kind === "scrape"
      ? process.env.GCP_SCRAPE_OIDC_AUDIENCE || process.env.GCP_TASKS_OIDC_AUDIENCE!
      : process.env.GCP_CLASSIFICATION_OIDC_AUDIENCE || process.env.GCP_TASKS_OIDC_AUDIENCE!;
    const { parent, name } = this.taskName(item);
    try {
      await this.client.createTask({
        parent,
        task: {
          name,
          httpRequest: {
            httpMethod: "POST",
            url: `${baseUrl.replace(/\/$/, "")}/internal/${item.kind}`,
            headers: { "Content-Type": "application/json" },
            body: Buffer.from(JSON.stringify({ taskId: item.task_id })),
            oidcToken: { serviceAccountEmail: process.env.GCP_TASKS_SERVICE_ACCOUNT_EMAIL || process.env.GCP_TASK_SERVICE_ACCOUNT!, audience },
          },
          dispatchDeadline: { seconds: this.cfg.leaseSeconds - 10 },
        },
      });
    } catch (error) {
      // A prior successful enqueue can be replayed when the outbox commit fails.
      if ((error as { code?: number }).code !== 6) throw error;
    }
  }
}

async function recoverOrphanedQueued(db: Pool, queue: CloudTaskQueue) {
  const candidates = await db.query<{ id: string; kind: WorkKind; delivery_key: string }>(
    `SELECT t.id, o.kind, o.delivery_key FROM url_tasks t
     JOIN LATERAL (SELECT kind,delivery_key FROM task_outbox WHERE task_id=t.id AND state='dispatched'
       ORDER BY dispatched_at DESC LIMIT 1) o ON true
     JOIN jobs j ON j.id=t.job_id
     WHERE t.state='queued' AND t.updated_at<now()-interval '1 hour' AND j.status='running'
     ORDER BY t.updated_at LIMIT 20`
  );
  for (const item of candidates.rows) {
    if (await queue.exists(item)) continue;
    await transaction(db, async (client) => {
      const changed = await client.query(
        "UPDATE url_tasks SET state=CASE WHEN scraped IS NULL THEN 'pending' ELSE 'classification_pending' END,updated_at=now() WHERE id=$1 AND state='queued' RETURNING id",
        [item.id]
      );
      if (changed.rowCount) await client.query(
        "INSERT INTO task_outbox(task_id,kind,delivery_key) VALUES($1,$2,$3)", [item.id, item.kind, `${item.kind}:${item.id}:redeliver:${randomUUID()}`]
      );
    });
  }
}

let lastOrphanSweep = 0;
let lastMaintenance = 0;
let lastLeaseSweep = 0;
let lastBacklogCheck = 0;
let scrapeDispatchFraction = 1;

async function pruneOperationalRecords(db: Pool) {
  await db.query("DELETE FROM ai_request_reservations WHERE id IN (SELECT id FROM ai_request_reservations WHERE provider<>'gemini' AND requested_at<now()-interval '2 minutes' ORDER BY requested_at LIMIT 30000)");
  await db.query("DELETE FROM prospect_sessions WHERE token_hash IN (SELECT token_hash FROM prospect_sessions WHERE expires_at<now() LIMIT 1000)");
  await db.query("DELETE FROM registration_challenges WHERE nonce_hash IN (SELECT nonce_hash FROM registration_challenges WHERE expires_at<now() LIMIT 1000)");
  await db.query("DELETE FROM auth_rate_windows WHERE ctid IN (SELECT ctid FROM auth_rate_windows WHERE window_start<now()-interval '2 days' LIMIT 1000)");
  await db.query("DELETE FROM classification_cache WHERE cache_key IN (SELECT cache_key FROM classification_cache WHERE expires_at<now() LIMIT 1000)");
  await db.query("DELETE FROM provider_budget_windows WHERE ctid IN (SELECT ctid FROM provider_budget_windows WHERE provider<>'gemini' AND window_start<now()-interval '2 days' LIMIT 1000)");
  await db.query("DELETE FROM provider_cooldowns WHERE provider IN (SELECT provider FROM provider_cooldowns WHERE provider<>'gemini' AND cooldown_until<now()-interval '1 day' LIMIT 1000)");
  await db.query("DELETE FROM provider_usage WHERE id IN (SELECT id FROM provider_usage WHERE created_at<now()-interval '30 days' LIMIT 1000)");
  await db.query("DELETE FROM scrape_attempts WHERE id IN (SELECT id FROM scrape_attempts WHERE started_at<now()-interval '30 days' LIMIT 1000)");
  await db.query("DELETE FROM classification_attempts WHERE id IN (SELECT id FROM classification_attempts WHERE started_at<now()-interval '30 days' LIMIT 1000)");
  await db.query(
    `DELETE FROM task_outbox WHERE id IN (
       SELECT o.id FROM task_outbox o JOIN url_tasks t ON t.id=o.task_id
       WHERE o.state='dispatched' AND o.dispatched_at<now()-interval '30 days'
         AND t.state IN ('completed','failed_terminal','cancelled') LIMIT 1000)`
  );
  await db.query("DELETE FROM extracted_evidence WHERE task_id IN (SELECT e.task_id FROM extracted_evidence e JOIN url_tasks t ON t.id=e.task_id WHERE t.state IN ('failed_terminal','cancelled') AND coalesce(t.last_error,'') !~* '^(gemini:|Gemini (HTTP|batch HTTP|batch: Gemini|request interrupted))' AND e.extracted_at<now()-interval '30 days' LIMIT 1000)");
  await db.query("UPDATE url_tasks SET scraped=NULL WHERE id IN (SELECT id FROM url_tasks WHERE state IN ('failed_terminal','cancelled') AND coalesce(last_error,'') !~* '^(gemini:|Gemini (HTTP|batch HTTP|batch: Gemini|request interrupted))' AND scraped IS NOT NULL AND updated_at<now()-interval '30 days' LIMIT 1000)");
}

export class LocalQueue implements QueueAdapter {
  private runner: BoundedRunner;
  private db: Pool;
  private cfg: AppConfig;
  private scrapeTarget: number;
  private runTask: typeof processTask;
  private lastAdjust = 0;
  private pressureSamples = 0;
  constructor(db: Pool, cfg: AppConfig, runTask = processTask) {
    this.db = db;
    this.runTask = runTask;
    this.cfg = cfg;
    this.scrapeTarget = cfg.scrapeConcurrency;
    this.runner = new BoundedRunner(cfg.scrapeConcurrency, cfg.aiConcurrency);
  }
  available() {
    if (Date.now() - this.lastAdjust >= 5000) {
      this.lastAdjust = Date.now();
      this.pressureSamples = this.db.waitingCount >= 2 ? Math.min(2, this.pressureSamples + 1) : Math.max(-2, this.pressureSamples - 1);
      if (this.pressureSamples >= 2) {
        this.scrapeTarget = Math.max(Math.min(3, this.cfg.scrapeConcurrency), this.scrapeTarget - 1);
        this.pressureSamples = 0;
      } else if (this.pressureSamples <= -2) {
        this.scrapeTarget = Math.min(this.cfg.scrapeConcurrency, this.scrapeTarget + 1);
        this.pressureSamples = 0;
      }
      this.runner.setLimit("scrape", this.scrapeTarget);
    }
    return this.runner.available();
  }
  active() { return this.runner.counts(); }
  stop() { this.runner.stop(); }
  drain(timeoutMs: number) { return this.runner.drain(timeoutMs); }
  schedule(item: DispatchItem): boolean {
    return this.runner.start(item.kind, async () => {
      try {
        await this.runTask(this.db, this.cfg, item.task_id, item.kind);
        await markLocalCompleted(this.db, item);
      } catch (error) {
        console.error(JSON.stringify({ event: "local_dispatch_failed", taskId: item.task_id, kind: item.kind,
          error: error instanceof Error ? error.message : String(error) }));
        await markDispatchFailed(this.db, item, error);
      }
    }, (error) => console.error(JSON.stringify({ event: "local_dispatch_unhandled", taskId: item.task_id,
      error: error instanceof Error ? error.message : String(error) })));
  }
  async send(item: DispatchItem) {
    if (!this.schedule(item)) throw new Error("Local worker has no available slot");
  }
}

export function classificationBacklogFraction(count: number, high: number): number {
  if (high <= 0 || count <= high / 2) return 1;
  return Math.max(0, 2 * (1 - count / high));
}

export async function dispatchOnce(db: Pool, cfg: AppConfig, queue: QueueAdapter): Promise<number> {
  if (Date.now() - lastLeaseSweep >= 30_000) {
    lastLeaseSweep = Date.now();
    if (!(await recoverExpired(db, cfg))) await reconcileCompletedJobs(db);
  }
  if (Date.now() - lastMaintenance > 5 * 60_000) {
    lastMaintenance = Date.now();
    try { await pruneOperationalRecords(db); }
    catch (error) { console.error(JSON.stringify({ event: "operational_cleanup_failed", kind: error instanceof Error ? error.name : "UnknownError" })); }
  }
  if (queue instanceof CloudTaskQueue && Date.now() - lastOrphanSweep > 5 * 60_000) {
    lastOrphanSweep = Date.now();
    try { await recoverOrphanedQueued(db, queue); }
    catch (error) { console.error(JSON.stringify({ event: "orphan_sweep_failed", error: error instanceof Error ? error.message : String(error) })); }
  }
  if (cfg.classificationBacklogHigh > 0 && Date.now() - lastBacklogCheck >= 5000) {
    lastBacklogCheck = Date.now();
    const backlog = await db.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM (SELECT 1 FROM url_tasks t JOIN jobs j ON j.id=t.job_id WHERE j.status='running' AND t.scraped IS NOT NULL AND t.state IN ('classification_pending','queued','retry_wait') AND NOT EXISTS (SELECT 1 FROM gemini_provider_state g WHERE g.scope=j.gemini_scope AND (g.retry_at IS NULL OR g.retry_at>now() OR g.probe_until>now())) LIMIT $1) ready",
      [cfg.classificationBacklogHigh]);
    const count = backlog.rows[0].count;
    scrapeDispatchFraction = classificationBacklogFraction(count, cfg.classificationBacklogHigh);
  }
  if (queue instanceof LocalQueue) {
    const capacity = queue.available();
    capacity.scrape = Math.min(capacity.scrape, Math.floor(cfg.dispatchBatch * scrapeDispatchFraction));
    const items = capacity.scrape + capacity.classify
      ? await claimOutbox(db, Math.min(cfg.dispatchBatch, capacity.scrape + capacity.classify), capacity)
      : [];
    for (const item of items) {
      if (!queue.schedule(item)) await markDispatchFailed(db, item, new Error("Local worker capacity changed"));
    }
    return items.length;
  }
  const items = await claimOutbox(db, cfg.dispatchBatch, scrapeDispatchFraction < 1 ? { scrape: Math.floor(cfg.dispatchBatch * scrapeDispatchFraction), classify: cfg.dispatchBatch } : undefined);
  await Promise.all(items.map(async (item) => {
    try {
      await queue.send(item);
      await markDispatched(db, item);
    } catch (error) {
      console.error(JSON.stringify({ event: "dispatch_failed", taskId: item.task_id, kind: item.kind, error: error instanceof Error ? error.message : String(error) }));
      await markDispatchFailed(db, item, error);
    }
  }));
  return items.length;
}
