import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { accountCookieOptions, accountsRequired, ACCOUNT_COOKIE, consumeRegistrationProof, createAccountSession, registerAccount, reserveAuthAttempt } from "@/lib/account";
import { getClientIp, isValidOrigin } from "@/lib/security";

export const runtime = "nodejs";
const Input = z.object({
  username: z.string().trim().min(3).max(254).regex(/^(?:[a-zA-Z0-9][a-zA-Z0-9._-]{2,39}|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})$/),
  password: z.string().min(12).max(256),
  nonce: z.string().length(43),
  proof: z.string().length(64),
});

export async function POST(req: NextRequest) {
  if (!isValidOrigin(req)) return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
  if (!accountsRequired() || !process.env.DATABASE_URL?.trim()) return NextResponse.json({ error: "Account database is not configured" }, { status: 503 });
  try {
    if (!(await reserveAuthAttempt("register", getClientIp(req)))) {
      return NextResponse.json({ error: "Too many registration attempts. Try again later." }, { status: 429 });
    }
    const raw = await req.text();
    if (raw.length > 4096) return NextResponse.json({ error: "Request too large" }, { status: 413 });
    const parsed = Input.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      const invalid = (field: string) => parsed.error.issues.some((issue) => issue.path[0] === field);
      const message = invalid("username") ? "Enter a valid User ID or email address."
        : invalid("password") ? "Password must be between 12 and 256 characters."
          : "Registration request is invalid. Reload the page and try again.";
      return NextResponse.json({ error: message }, { status: 400 });
    }
    if (!(await consumeRegistrationProof(parsed.data.nonce, parsed.data.proof))) {
      return NextResponse.json({ error: "Invalid registration key" }, { status: 403 });
    }
    const user = await registerAccount(parsed.data.username, parsed.data.password);
    if (!user) return NextResponse.json({ error: "This User ID or email already has an account. Sign in instead." }, { status: 409 });
    const token = await createAccountSession(user.id);
    const res = NextResponse.json({ user });
    res.cookies.set(ACCOUNT_COOKIE, token, accountCookieOptions());
    return res;
  } catch (error) {
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    console.error(JSON.stringify({ event: "account_register_error", kind: error instanceof Error ? error.name : "unknown" }));
    return NextResponse.json({ error: "Registration is temporarily unavailable" }, { status: 503 });
  }
}
