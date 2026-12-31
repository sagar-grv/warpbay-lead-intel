import { NextRequest, NextResponse } from "next/server";
import { accountFromRequest, accountsRequired } from "./account";

export async function privateRouteGuard(req: NextRequest): Promise<NextResponse | null> {
  if (!accountsRequired()) return null;
  if (!process.env.DATABASE_URL?.trim()) {
    return NextResponse.json({ error: "Account database is not configured" }, { status: 503 });
  }
  try {
    if (await accountFromRequest(req)) return null;
    return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  } catch {
    return NextResponse.json({ error: "Account service unavailable" }, { status: 503 });
  }
}
