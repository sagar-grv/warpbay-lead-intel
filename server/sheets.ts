import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { AnalyzedRow } from "../src/lib/types";
import { isSafeWebhookUrl } from "../src/lib/url-safety";
import { jobStatus } from "./store";

export const SHEETS_PARTITION_SIZE = 500;

function valuesFor(row: AnalyzedRow, rank: number): Array<string | number> {
  return [
    rank, row.website, row.companyOrEventName, row.type, row.eventType, row.score,
    row.organizerName, (row.emails || []).join(", "), (row.phones || []).filter((p) => !p.startsWith("-")).join(", "),
    row.address || "", row.city || "", row.state || "", row.country || "", row.leadStatus || "", row.notes || "",
  ];
}

async function postToAppsScript(url: string, payload: unknown) {
  let target = url;
  let method: "POST" | "GET" = "POST";
  for (let hop = 0; hop <= 3; hop++) {
    if (!isSafeWebhookUrl(target)) throw new Error("Disallowed Sheets webhook host");
    const res = await fetch(target, {
      method, redirect: "manual", signal: AbortSignal.timeout(15000),
      headers: method === "POST" ? { "Content-Type": "application/json" } : undefined,
      body: method === "POST" ? JSON.stringify(payload) : undefined,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location || hop === 3) throw new Error("Sheets webhook redirect failed");
      target = new URL(location, target).toString();
      if (res.status === 301 || res.status === 302 || res.status === 303) method = "GET";
      continue;
    }
    if (!res.ok) throw new Error(`Sheets webhook HTTP ${res.status}`);
    const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
    if (!data || data.ok !== true) throw new Error(data?.error || "Sheets webhook rejected partition");
    return;
  }
}

export async function pushSheetPartition(db: Pool, owner: string, jobId: string, input: { webhookUrl: string; secret?: string; partition: number }) {
  if (!isSafeWebhookUrl(input.webhookUrl)) throw new Error("Webhook must be an HTTPS Google Apps Script URL");
  if (!Number.isInteger(input.partition) || input.partition < 0) throw new Error("Invalid partition");
  const job = await jobStatus(db, owner, jobId);
  if (!job) return null;
  const sheetName = `${String(job.name).slice(0, 49)} ${jobId.slice(0, 8)}`;
  const destinationHash = createHash("sha256").update(input.webhookUrl + "\n" + sheetName).digest("hex");
  const offset = input.partition * SHEETS_PARTITION_SIZE;
  const existing = await db.query("SELECT row_count FROM export_partitions WHERE job_id=$1 AND destination_hash=$2 AND partition_no=$3", [jobId, destinationHash, input.partition]);
  if (existing.rows[0]) return { ok: true, skipped: true, count: existing.rows[0].row_count, sheetName, nextPartition: existing.rows[0].row_count === SHEETS_PARTITION_SIZE ? input.partition + 1 : null };
  const rows = await db.query<{ row_data: AnalyzedRow }>(
    "SELECT row_data FROM company_results WHERE job_id=$1 AND hidden=false ORDER BY score DESC,company_name ASC,task_id ASC LIMIT $2 OFFSET $3",
    [jobId, SHEETS_PARTITION_SIZE, offset]
  );
  if (!rows.rows.length) return { ok: true, skipped: true, count: 0, sheetName, nextPartition: null };
  const values = [
    ["Rank", "Website", "Company/Event Name", "Type", "Event Type", "Score", "Organizer Name", "Emails", "Phones", "Address", "City", "State", "Country", "Lead Status", "Notes"],
    ...rows.rows.map((r, i) => valuesFor(r.row_data, offset + i + 1)),
  ];
  await postToAppsScript(input.webhookUrl, {
    sheetName, jobId, partitionIndex: input.partition, partitionSize: SHEETS_PARTITION_SIZE,
    values, ...(input.secret ? { secret: input.secret } : {}),
  });
  await db.query("INSERT INTO export_partitions(job_id,destination_hash,partition_no,row_count) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [jobId, destinationHash, input.partition, rows.rowCount || 0]);
  return { ok: true, count: rows.rowCount || 0, sheetName, nextPartition: rows.rowCount === SHEETS_PARTITION_SIZE ? input.partition + 1 : null };
}
