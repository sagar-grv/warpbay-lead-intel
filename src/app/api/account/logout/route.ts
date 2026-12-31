import { NextRequest, NextResponse } from "next/server";
import { ACCOUNT_COOKIE, deleteAccountSession } from "@/lib/account";
import { isValidOrigin } from "@/lib/security";

export const runtime = "nodejs";
export async function POST(req: NextRequest) {
  if (!isValidOrigin(req)) return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
  try { await deleteAccountSession(req); }
  catch { return NextResponse.json({ error: "Logout is temporarily unavailable" }, { status: 503 }); }
  const res = NextResponse.json({ ok: true });
  res.cookies.delete(ACCOUNT_COOKIE);
  return res;
}
