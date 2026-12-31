import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { privateRouteGuard } from "@/lib/private-route";
import {
  buildCookieOptions,
  checkSlidingWindowRateLimit,
  createReviewerSessionToken,
  getClientIp,
  isAuthConfigured,
  isValidOrigin,
  REVIEWER_COOKIE_NAME,
  verifyReviewerPasscode,
} from "@/lib/security";

export const runtime = "nodejs";

const UnlockSchema = z.object({
  passcode: z.string().min(1).max(200),
});

export async function POST(req: NextRequest) {
  const denied = await privateRouteGuard(req);
  if (denied) return denied;
  if (!isValidOrigin(req)) {
    return NextResponse.json({ ok: false, error: "Forbidden origin" }, { status: 403 });
  }

  const rl = checkSlidingWindowRateLimit("auth-unlock", getClientIp(req), 5, 60_000);
  if (!rl.ok) {
    return NextResponse.json(
      { ok: false, error: "Too many passcode attempts. Please wait a minute." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
    );
  }

  if (!isAuthConfigured()) {
    return NextResponse.json(
      { ok: false, error: "Reviewer passcode is not configured on this server." },
      { status: 400 }
    );
  }

  try {
    const body = await req.json();
    const parsed = UnlockSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: "Passcode is required." }, { status: 400 });
    }

    if (!verifyReviewerPasscode(parsed.data.passcode)) {
      return NextResponse.json({ ok: false, error: "Invalid reviewer passcode." }, { status: 401 });
    }

    const token = createReviewerSessionToken();
    if (!token) {
      return NextResponse.json({ ok: false, error: "Session signing unavailable." }, { status: 500 });
    }

    const res = NextResponse.json({ ok: true, reviewerUnlocked: true });
    res.cookies.set(REVIEWER_COOKIE_NAME, token, buildCookieOptions(7 * 24 * 60 * 60));
    return res;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request payload." }, { status: 400 });
  }
}
