import pLimit from "p-limit";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { classifyWebsite } from "@/lib/classifier";
import { scrapeWebsite } from "@/lib/scraper";
import {
  buildCookieOptions,
  canUseServerLlmKeys,
  checkSlidingWindowRateLimit,
  evaluateSignedQuota,
  getClientIp,
  hasByokApiKey,
  isValidOrigin,
  QUOTA_COOKIE_NAME,
} from "@/lib/security";
import type { LLMConfig } from "@/lib/types";
import { normalizeUrl } from "@/lib/url-utils";

export const runtime = "nodejs";
export const maxDuration = 60;

const RequestSchema = z
  .object({
    urls: z.array(z.string()).min(1).max(8),
    concurrency: z.number().min(1).max(6).optional().default(4),
    timeoutMs: z.number().min(3000).max(8000).optional().default(6000),
    depth: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().default(2),
    llmConfig: z
      .object({
        provider: z.enum(["auto", "gemini", "groq", "nvidia", "openrouter", "heuristic"]).default("auto"),
        geminiApiKey: z.string().optional(),
        groqApiKey: z.string().optional(),
        nvidiaApiKey: z.string().optional(),
        openrouterApiKey: z.string().optional(),
        geminiModel: z.string().optional(),
        groqModel: z.string().optional(),
        nvidiaModel: z.string().optional(),
        openrouterModel: z.string().optional(),
      })
      .optional(),
  })
  .refine((d) => d.depth !== 3 || d.urls.length <= 3, {
    message: "Level 3 ('Linked sites') allows at most 3 URLs per request to prevent serverless timeouts.",
    path: ["urls"],
  });

export async function POST(req: NextRequest) {
  try {
    if (!isValidOrigin(req)) {
      return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
    }

    const rl = checkSlidingWindowRateLimit("analyze-batch", getClientIp(req), 20, 60_000);
    if (!rl.ok) {
      return NextResponse.json(
        { error: "Rate limit exceeded. Please wait before sending more batches." },
        { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
      );
    }

    const body = await req.json();
    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request payload", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const { urls, concurrency, timeoutMs, depth, llmConfig } = parsed.data;
    const allowServerKeys = canUseServerLlmKeys(req);
    const usingByok = hasByokApiKey(llmConfig);

    // Enforce signed daily/monthly quota cookie unless caller supplies their own API key
    const quota = !usingByok
      ? evaluateSignedQuota(req.cookies.get(QUOTA_COOKIE_NAME)?.value, urls.length)
      : null;
    if (quota && quota.tampered) {
      return NextResponse.json({ error: "Invalid quota cookie." }, { status: 403 });
    }
    if (quota && !quota.ok) {
      return NextResponse.json(
        { error: quota.retryReason || "Quota exceeded." },
        { status: 429 }
      );
    }

    const config: LLMConfig = {
      provider:
        !allowServerKeys && !usingByok ? "heuristic" : llmConfig?.provider ?? "auto",
      geminiApiKey: llmConfig?.geminiApiKey,
      groqApiKey: llmConfig?.groqApiKey,
      nvidiaApiKey: llmConfig?.nvidiaApiKey,
      openrouterApiKey: llmConfig?.openrouterApiKey,
      geminiModel: llmConfig?.geminiModel,
      groqModel: llmConfig?.groqModel,
      nvidiaModel: llmConfig?.nvidiaModel,
      openrouterModel: llmConfig?.openrouterModel,
    };

    const limit = pLimit(concurrency);

    const results = await Promise.all(
      urls.map((rawUrl) =>
        limit(async () => {
          const normalized = normalizeUrl(rawUrl) || rawUrl;
          try {
            const scraped = await scrapeWebsite(normalized, timeoutMs, depth);
            return await classifyWebsite(scraped, config, { allowServerKeys });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              website: normalized,
              companyOrEventName: normalized,
              type: "Not checked",
              eventType: "",
              score: 0,
              organizerName: "",
              emails: [],
              phones: [],
              address: "",
              city: "",
              state: "",
              country: "",
              notes: `Processing error: ${msg.slice(0, 120)}`,
              status: "error" as const,
              siteState: "dead" as const,
              httpStatus: null,
              emailDomainMismatch: false,
              mismatchedEmailDomains: [],
              positiveSignals: [],
              negativeSignals: [],
              pagesCrawled: [],
              providerUsed: "heuristic",
              processedAt: new Date().toISOString(),
              error: msg,
            };
          }
        })
      )
    );

    const res = NextResponse.json({
      results,
      serverKeysActive: allowServerKeys,
      quota: quota ? { dailyUsed: quota.dailyUsed, monthlyUsed: quota.monthlyUsed } : undefined,
    });
    if (quota?.nextToken) {
      res.cookies.set(QUOTA_COOKIE_NAME, quota.nextToken, buildCookieOptions(35 * 24 * 60 * 60));
    }
    return res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
