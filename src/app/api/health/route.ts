import { NextRequest, NextResponse } from "next/server";
import {
  canUseServerLlmKeys,
  DAILY_QUOTA_LIMIT,
  isAuthConfigured,
  isReviewerUnlocked,
  MONTHLY_QUOTA_LIMIT,
} from "@/lib/security";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const serverKeysAllowed = canUseServerLlmKeys(req);
  return NextResponse.json({
    ok: true,
    authRequired: isAuthConfigured() || process.env.NODE_ENV === "production",
    authConfigured: isAuthConfigured(),
    reviewerUnlocked: isReviewerUnlocked(req),
    quotaLimits: { daily: DAILY_QUOTA_LIMIT, monthly: MONTHLY_QUOTA_LIMIT },
    envKeys: {
      groq: serverKeysAllowed && Boolean(process.env.GROQ_API_KEY?.trim()),
      gemini: serverKeysAllowed && Boolean(process.env.GEMINI_API_KEY?.trim()),
      nvidia: serverKeysAllowed && Boolean(process.env.NVIDIA_API_KEY?.trim()),
      openrouter: serverKeysAllowed && Boolean(process.env.OPENROUTER_API_KEY?.trim()),
    },
    defaultProvider: process.env.DEFAULT_LLM_PROVIDER || "auto",
  });
}
