import { NextRequest, NextResponse } from "next/server";
import { buildCookieOptions, isValidOrigin, REVIEWER_COOKIE_NAME } from "@/lib/security";
import { privateRouteGuard } from "@/lib/private-route";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const denied = await privateRouteGuard(req);
  if (denied) return denied;
  if (!isValidOrigin(req)) {
    return NextResponse.json({ ok: false, error: "Forbidden origin" }, { status: 403 });
  }
  const res = NextResponse.json({ ok: true, reviewerUnlocked: false });
  res.cookies.set(REVIEWER_COOKIE_NAME, "", buildCookieOptions(0));
  return res;
}
