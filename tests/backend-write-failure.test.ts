import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { finishScrape, type TaskRecord } from "../server/store";
import { parseScrapeFromHtml } from "@/lib/scraper";

test("scrape checkpoint write failure rolls back instead of reporting completion", async () => {
  const statements: string[] = [];
  let released = false;
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql.startsWith("INSERT INTO extracted_evidence")) throw new Error("database write failed");
      return { rowCount: 1, rows: [{ id: "task-id" }] };
    },
    release: () => { released = true; },
  };
  const db = { connect: async () => client } as unknown as Pool;
  const task = { id: "task-id", job_id: "job-id", lease_token: "lease-id",
    scrape_attempts_count: 1, classification_attempts_count: 0 } as TaskRecord;
  const scrape = parseScrapeFromHtml("https://example.test", "https://example.test", 200,
    "<html><title>Example</title><body>Example company</body></html>");
  await assert.rejects(finishScrape(db, task, scrape), /database write failed/);
  assert.equal(statements[0], "BEGIN");
  assert.equal(statements.at(-1), "ROLLBACK");
  assert.equal(statements.some((sql) => sql.includes("INSERT INTO task_outbox")), false);
  assert.equal(released, true);
});
