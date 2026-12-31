import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { accountCookieOptions, ACCOUNT_COOKIE, createAccountSession, reserveAuthAttempt, verifyAccount } from "@/lib/account";
import { getClientIp, isValidOrigin } from "@/lib/security";

export const runtime = "nodejs";
const Input = z.object({ username: z.string().min(1).max(254), password: z.string().min(1).max(256) });

export async function POST(req: NextRequest) {
  if (!isValidOrigin(req)) return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
  if (!process.env.DATABASE_URL?.trim()) return NextResponse.json({ error: "Account database is not configured" }, { status: 503 });
  try {
    const raw = await req.text();
    if (raw.length > 2048) return NextResponse.json({ error: "Request too large" }, { status: 413 });
    const parsed = Input.safeParse(JSON.parse(raw));
    if (!parsed.success) return NextResponse.json({ error: "Invalid user ID or password" }, { status: 400 });
    if (!(await reserveAuthAttempt("login", getClientIp(req), parsed.data.username))) {
      return NextResponse.json({ error: "Too many login attempts. Try again later." }, { status: 429 });
    }
    const user = await verifyAccount(parsed.data.username, parsed.data.password);
    if (!user) return NextResponse.json({ error: "Invalid user ID or password" }, { status: 401 });
    const token = await createAccountSession(user.id);
    const res = NextResponse.json({ user });
    res.cookies.set(ACCOUNT_COOKIE, token, accountCookieOptions());
    return res;
  } catch (error) {
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    console.error(JSON.stringify({ event: "account_login_error", kind: error instanceof Error ? error.name : "unknown" }));
    return NextResponse.json({ error: "Login is temporarily unavailable" }, { status: 503 });
  }
}
