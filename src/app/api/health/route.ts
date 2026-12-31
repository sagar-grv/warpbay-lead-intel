import { geminiBackendRequest } from "@/lib/gemini-relay";
import { NextRequest, NextResponse } from "next/server";
import { privateRouteGuard } from "@/lib/private-route";
import {
  canUseServerLlmKeys,
  isAuthConfigured,
  isReviewerUnlocked,
} from "@/lib/security";
import { accountsRequired } from "@/lib/account";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const denied = await privateRouteGuard(req);
  if (denied) return denied;
  const serverKeysAllowed = canUseServerLlmKeys(req);
  const gemini = serverKeysAllowed ? await geminiBackendRequest("/internal/gemini/status")
    .then((response) => response.ok ? response.json() : null).catch(() => null) : null;
  return NextResponse.json({
    ok: true,
    authRequired: isAuthConfigured(),
    authConfigured: isAuthConfigured(),
    reviewerUnlocked: isReviewerUnlocked(req),
    envKeys: {
      groq: serverKeysAllowed && Boolean(process.env.GROQ_API_KEY?.trim()),
      gemini: Boolean(gemini?.credentialPresent),
      nvidia: serverKeysAllowed && Boolean(process.env.NVIDIA_API_KEY?.trim()),
      openrouter: serverKeysAllowed && Boolean(process.env.OPENROUTER_API_KEY?.trim()),
    },
    defaultProvider: process.env.DEFAULT_LLM_PROVIDER || "auto",
    durableJobsConfigured: Boolean(process.env.API_BASE_URL?.trim() && process.env.BACKEND_API_SECRET?.trim() && (accountsRequired() || process.env.WARPBAY_SESSION_SECRET?.trim())),
  });
}
