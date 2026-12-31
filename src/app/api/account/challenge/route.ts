import { NextRequest, NextResponse } from "next/server";
import { issueRegistrationChallenge, reserveAuthAttempt } from "@/lib/account";
import { getClientIp, isValidOrigin } from "@/lib/security";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  if (!isValidOrigin(req)) return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
  if (!process.env.DATABASE_URL?.trim()) return NextResponse.json({ error: "Account database is not configured" }, { status: 503 });
  if ((process.env.REGISTRATION_SECRET?.trim().length || 0) < 32) return NextResponse.json({ error: "Registration is not configured" }, { status: 503 });
  try {
    if (!(await reserveAuthAttempt("challenge", getClientIp(req)))) return NextResponse.json({ error: "Too many attempts. Try again later." }, { status: 429 });
    return NextResponse.json({ nonce: await issueRegistrationChallenge() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "unknown";
    console.error(JSON.stringify({ event: "registration_challenge_error", code }));
    return NextResponse.json({ error: code === "42P01"
      ? "Database setup is incomplete. Ask an administrator to initialize the database."
      : "Registration is temporarily unavailable" }, { status: 503 });
  }
}
