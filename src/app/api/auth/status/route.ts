import { NextRequest, NextResponse } from "next/server";
import { canUseServerLlmKeys, isAuthConfigured, isReviewerUnlocked } from "@/lib/security";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  return NextResponse.json({
    ok: true,
    authRequired: isAuthConfigured() || process.env.NODE_ENV === "production",
    authConfigured: isAuthConfigured(),
    reviewerUnlocked: isReviewerUnlocked(req),
    serverKeysAvailable: canUseServerLlmKeys(req),
  });
}
