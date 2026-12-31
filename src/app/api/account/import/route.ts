import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { accountDatabase, accountFromRequest } from "@/lib/account";
import { isValidOrigin } from "@/lib/security";
import { normalizeUrl, getDeduplicationKey } from "@/lib/url-utils";

export const runtime = "nodejs";
const Input = z.object({
  legacyJobId: z.string().min(1).max(120),
  name: z.string().max(120),
  depth: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  provider: z.enum(["auto", "gemini", "groq", "nvidia", "openrouter", "heuristic"]),
  createdAt: z.string().datetime().optional(),
  rows: z.array(z.object({
    website: z.string().max(2048), companyOrEventName: z.string().max(500), score: z.number().int().min(0).max(100),
    status: z.enum(["pending", "processing", "done", "blocked", "dead", "error"]),
  }).passthrough()).max(100),
});

export async function POST(req: NextRequest) {
  if (!isValidOrigin(req)) return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
  let account;
  try { account = await accountFromRequest(req); }
  catch { return NextResponse.json({ error: "Account service unavailable" }, { status: 503 }); }
  if (!account) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  try {
    const raw = await req.text();
    if (raw.length > 2_000_000) return NextResponse.json({ error: "Import chunk is too large" }, { status: 413 });
    const parsed = Input.safeParse(JSON.parse(raw));
    if (!parsed.success) return NextResponse.json({ error: "Invalid import data" }, { status: 400 });
    const input = parsed.data;
    const unique = new Map<string, { url: string; row: Record<string, unknown> }>();
    for (const row of input.rows) {
      const url = normalizeUrl(row.website);
      if (!url) continue;
      const address = new URL(url);
      if (address.username || address.password || address.port) continue;
      unique.set(getDeduplicationKey(url), { url, row });
    }
    const db = accountDatabase();
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const createdAt = input.createdAt && new Date(input.createdAt) <= new Date() ? input.createdAt : new Date().toISOString();
      const job = await client.query<{ id: string }>(
        `INSERT INTO jobs(owner_id,legacy_id,name,depth,provider,status,total_urls,created_at)
         VALUES($1,$2,$3,$4,$5,'completed',0,$6)
         ON CONFLICT(owner_id,legacy_id) WHERE legacy_id IS NOT NULL DO UPDATE SET updated_at=jobs.updated_at
         RETURNING id`,
        [account.id, input.legacyJobId, input.name.trim() || "Imported screening job", input.depth, input.provider, createdAt]
      );
      const jobId = job.rows[0].id;
      const entries = [...unique.entries()].map(([dedupeKey, { url }]) => ({ input_url: url, normalized_url: url, dedupe_key: dedupeKey, domain: new URL(url).hostname }));
      if (entries.length) {
        await client.query(
          `INSERT INTO url_tasks(job_id,input_url,normalized_url,dedupe_key,domain,state)
           SELECT $1,d.input_url,d.normalized_url,d.dedupe_key,d.domain,'completed'
           FROM jsonb_to_recordset($2::jsonb) AS d(input_url text,normalized_url text,dedupe_key text,domain text)
           ON CONFLICT(job_id,dedupe_key) DO NOTHING`, [jobId, JSON.stringify(entries)]
        );
        const ids = await client.query<{ id: string; dedupe_key: string }>(
          "SELECT id,dedupe_key FROM url_tasks WHERE job_id=$1 AND dedupe_key=ANY($2::text[])",
          [jobId, entries.map((entry) => entry.dedupe_key)]
        );
        const taskIds = new Map(ids.rows.map((item) => [item.dedupe_key, item.id]));
        const results = [...unique.entries()].flatMap(([key, { row }]) => {
          const taskId = taskIds.get(key);
          return taskId ? [{ task_id: taskId, job_id: jobId, row_data: { ...row, id: taskId }, score: row.score, company_name: row.companyOrEventName, status: row.status }] : [];
        });
        await client.query(
          `INSERT INTO company_results(task_id,job_id,row_data,score,company_name,status)
           SELECT d.task_id,d.job_id,d.row_data,d.score,d.company_name,d.status
           FROM jsonb_to_recordset($1::jsonb) AS d(task_id uuid,job_id uuid,row_data jsonb,score integer,company_name text,status text)
           ON CONFLICT(task_id) DO NOTHING`, [JSON.stringify(results)]
        );
      }
      await client.query("UPDATE jobs SET total_urls=(SELECT count(*) FROM url_tasks WHERE job_id=$1),updated_at=now() WHERE id=$1", [jobId]);
      await client.query("COMMIT");
      return NextResponse.json({ jobId, accepted: unique.size, skipped: input.rows.length - unique.size });
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  } catch (error) {
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    console.error(JSON.stringify({ event: "history_import_error", error: error instanceof Error ? error.name : "UnknownError" }));
    return NextResponse.json({ error: "History import failed" }, { status: 503 });
  }
}
