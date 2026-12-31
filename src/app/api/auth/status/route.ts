import { NextRequest, NextResponse } from "next/server";
import { canUseServerLlmKeys, isAuthConfigured, isReviewerUnlocked } from "@/lib/security";
import { privateRouteGuard } from "@/lib/private-route";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const denied = await privateRouteGuard(req);
  if (denied) return denied;
  return NextResponse.json({
    ok: true,
    authRequired: isAuthConfigured(),
    authConfigured: isAuthConfigured(),
    reviewerUnlocked: isReviewerUnlocked(req),
    serverKeysAvailable: canUseServerLlmKeys(req),
  });
}
