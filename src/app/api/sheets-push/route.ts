import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sortRowsByScore } from "@/lib/export";
import type { AnalyzedRow } from "@/lib/types";
import { isSafeWebhookUrl } from "@/lib/url-safety";

export const runtime = "nodejs";

const PushSchema = z.object({
  webhookUrl: z.string().url(),
  sheetName: z.string().optional().default("Warpbay Ranked"),
  rows: z.array(z.any()).min(1).max(5000),
});

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = PushSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { ok: false, error: "Invalid webhook URL or empty rows" },
        { status: 400 }
      );
    }

    const { webhookUrl, sheetName, rows } = parsed.data;
    if (!isSafeWebhookUrl(webhookUrl)) {
      return NextResponse.json(
        { ok: false, error: "Webhook URL must be an HTTPS Google Apps Script URL (script.google.com)." },
        { status: 400 }
      );
    }
    const sorted = sortRowsByScore(rows as AnalyzedRow[]);

    const values = [
      [
        "Rank",
        "Website",
        "Company/Event Name",
        "Type",
        "Event Type",
        "Score",
        "Organizer Name",
        "Emails",
        "Phones",
        "Address",
        "City",
        "State",
        "Country",
        "Lead Status",
        "Notes",
      ],
      ...sorted.map((r, idx) => [
        idx + 1,
        r.website,
        r.companyOrEventName,
        r.type,
        r.eventType,
        r.score,
        r.organizerName,
        (r.emails || []).join(", "),
        (r.phones || []).filter((p) => !p.startsWith("-")).join(", "),
        r.address || "",
        r.city || "",
        r.state || "",
        r.country || "",
        r.leadStatus || "",
        r.notes || "",
      ]),
    ];

    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sheetName, values }),
      redirect: "follow",
    });

    if (!res.ok) {
      const t = await res.text().catch(() => "");
      return NextResponse.json(
        { ok: false, error: `Google Sheets webhook HTTP ${res.status}: ${t.slice(0, 140)}` },
        { status: 400 }
      );
    }

    return NextResponse.json({ ok: true, count: sorted.length });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
