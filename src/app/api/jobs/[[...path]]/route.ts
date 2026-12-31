import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { accountFromRequest, accountsRequired } from "@/lib/account";
import {
  buildCookieOptions, checkSlidingWindowRateLimit, getClientIp, isAuthConfigured,
  isReviewerUnlocked, isValidOrigin, signToken, verifyToken,
} from "@/lib/security";

export const runtime = "nodejs";
export const maxDuration = 300;
const OWNER_COOKIE = "wb_job_owner";

async function proxy(req: NextRequest, path: string[] = []) {
  const method = req.method;
  if (method !== "GET" && !isValidOrigin(req)) return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
  let account: { id: string; username: string } | null = null;
  if (accountsRequired()) {
    if (!process.env.DATABASE_URL?.trim()) return NextResponse.json({ error: "Account database is not configured" }, { status: 503 });
    try { account = await accountFromRequest(req); }
    catch { return NextResponse.json({ error: "Account service unavailable" }, { status: 503 }); }
    if (!account) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  }
  if (isAuthConfigured() && !isReviewerUnlocked(req)) return NextResponse.json({ error: "Reviewer unlock required" }, { status: 401 });
  if (method === "POST" && path.length === 0) {
    const limit = checkSlidingWindowRateLimit("create-job", getClientIp(req), 10, 60_000);
    if (!limit.ok) return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }
  const base = process.env.API_BASE_URL?.trim();
  const secret = process.env.BACKEND_API_SECRET?.trim();
  if (!base || !secret || secret.length < 32) return NextResponse.json({ error: "Job backend is not configured" }, { status: 503 });
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(`/jobs${path.length ? `/${path.map(encodeURIComponent).join("/")}` : ""}${req.nextUrl.search}`, base);
    if (upstreamUrl.protocol !== "https:" && !(process.env.NODE_ENV !== "production" && upstreamUrl.hostname === "localhost")) throw new Error("Unsafe API base URL");
  } catch { return NextResponse.json({ error: "Invalid API_BASE_URL" }, { status: 503 }); }
  const raw = req.cookies.get(OWNER_COOKIE)?.value;
  const parsed = verifyToken<{ owner?: string; exp?: number }>(raw);
  const existing = parsed?.owner && /^[0-9a-f-]{36}$/i.test(parsed.owner) && typeof parsed.exp === "number" && parsed.exp > Date.now() ? parsed.owner : null;
  const owner = account?.id || existing || randomUUID();
  const cookie = account || existing ? null : signToken({ owner, exp: Date.now() + 365 * 24 * 60 * 60 * 1000 });
  if (!account && !existing && !cookie) return NextResponse.json({ error: "WARPBAY_SESSION_SECRET is required for durable jobs" }, { status: 503 });
  const headers = new Headers({ "X-Internal-Api-Secret": secret, "X-Owner-Id": owner, "X-Request-Id": randomUUID() });
  if (method !== "GET") headers.set("Content-Type", "application/json");
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method,
      headers,
      body: method === "GET" ? undefined : await req.text(),
      cache: "no-store",
    });
  } catch {
    return NextResponse.json({ error: "Job backend unavailable" }, { status: 502 });
  }
  const responseHeaders = new Headers({ "Cache-Control": "no-store" });
  for (const name of ["content-type", "content-disposition", "x-request-id"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  const response = new NextResponse(upstream.body, { status: upstream.status, headers: responseHeaders });
  if (cookie) response.cookies.set(OWNER_COOKIE, cookie, buildCookieOptions(365 * 24 * 60 * 60));
  return response;
}

export async function GET(req: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxy(req, (await context.params).path);
}
export async function POST(req: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxy(req, (await context.params).path);
}
export async function PATCH(req: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxy(req, (await context.params).path);
}
export async function DELETE(req: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxy(req, (await context.params).path);
}
