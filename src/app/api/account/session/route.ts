import { NextRequest, NextResponse } from "next/server";
import { accountFromRequest, accountsRequired } from "@/lib/account";

export const runtime = "nodejs";
export async function GET(req: NextRequest) {
  const headers = { "Cache-Control": "no-store" };
  if (!accountsRequired()) return NextResponse.json({ required: false, user: null }, { headers });
  if (!process.env.DATABASE_URL?.trim()) return NextResponse.json({ required: true, user: null, setupError: true }, { status: 503, headers });
  try { return NextResponse.json({ required: true, user: await accountFromRequest(req) }, { headers }); }
  catch { return NextResponse.json({ required: true, user: null, setupError: true }, { status: 503, headers }); }
}
