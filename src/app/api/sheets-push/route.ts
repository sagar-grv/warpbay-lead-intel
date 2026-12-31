import { NextRequest, NextResponse } from "next/server";
import { privateRouteGuard } from "@/lib/private-route";
import { z } from "zod";
import { sortRowsByScore } from "@/lib/export";
import { checkSlidingWindowRateLimit, getClientIp, isValidOrigin } from "@/lib/security";
import type { AnalyzedRow } from "@/lib/types";
import { isSafeWebhookUrl } from "@/lib/url-safety";

export const runtime = "nodejs";

const PushSchema = z.object({
  webhookUrl: z.string().url(),
  webhookSecret: z.string().max(200).optional(),
  sheetName: z.string().max(80).optional().default("Warpbay Ranked"),
  rows: z.array(z.any()).min(1).max(5000),
});

const MAX_WEBHOOK_REDIRECTS = 3;

async function postToAppsScript(
  initialUrl: string,
  payload: Record<string, unknown>
): Promise<Response> {
  let currentUrl = initialUrl;
  let method: "POST" | "GET" = "POST";

  for (let hop = 0; hop <= MAX_WEBHOOK_REDIRECTS; hop++) {
    if (!isSafeWebhookUrl(currentUrl)) {
      throw new Error("Blocked non-Apps-Script redirect host.");
    }

    const res = await fetch(currentUrl, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
      headers: method === "POST" ? { "Content-Type": "application/json" } : undefined,
      body: method === "POST" ? JSON.stringify(payload) : undefined,
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) return res;
      if (hop === MAX_WEBHOOK_REDIRECTS) {
        throw new Error("Too many webhook redirects.");
      }
      const nextUrl = new URL(location, currentUrl).toString();
      if (!isSafeWebhookUrl(nextUrl)) {
        throw new Error("Webhook redirected to disallowed host.");
      }
      // Google Apps Script /exec responds with 302 -> script.googleusercontent.com (GET for JSON output)
      if (res.status === 301 || res.status === 302 || res.status === 303) {
        method = "GET";
      }
      currentUrl = nextUrl;
      continue;
    }

    return res;
  }

  throw new Error("Too many webhook redirects.");
}

export async function POST(req: NextRequest) {
  try {
    const denied = await privateRouteGuard(req);
    if (denied) return denied;
    if (!isValidOrigin(req)) {
      return NextResponse.json({ ok: false, error: "Forbidden origin" }, { status: 403 });
    }

    const rl = checkSlidingWindowRateLimit("sheets-push", getClientIp(req), 10, 60_000);
    if (!rl.ok) {
      return NextResponse.json(
        { ok: false, error: "Rate limit exceeded. Please wait before pushing again." },
        { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
      );
    }

    const body = await req.json();
    const parsed = PushSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { ok: false, error: "Invalid webhook URL or empty rows" },
        { status: 400 }
      );
    }

    const { webhookUrl, webhookSecret, sheetName, rows } = parsed.data;
    if (!isSafeWebhookUrl(webhookUrl)) {
      return NextResponse.json(
        { ok: false, error: "Webhook URL must be an HTTPS Google Apps Script URL (script.google.com)." },
        { status: 400 }
      );
    }

    const secret = req.headers.get("x-warpbay-secret")?.trim() || webhookSecret?.trim() || "";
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

    const res = await postToAppsScript(webhookUrl, {
      sheetName,
      values,
      ...(secret ? { secret } : {}),
    });

    if (!res.ok) {
      const t = await res.text().catch(() => "");
      return NextResponse.json(
        { ok: false, error: `Google Sheets webhook HTTP ${res.status}: ${t.slice(0, 140)}` },
        { status: 400 }
      );
    }

    const respJson = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (respJson && respJson.ok === false) {
      return NextResponse.json(
        { ok: false, error: respJson.error || "Webhook rejected request." },
        { status: 401 }
      );
    }

    return NextResponse.json({ ok: true, count: sorted.length });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
