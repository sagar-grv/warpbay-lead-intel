import pLimit from "p-limit";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { classifyWebsite } from "@/lib/classifier";
import { scrapeWebsite } from "@/lib/scraper";
import { LLMConfig } from "@/lib/types";
import { normalizeUrl } from "@/lib/url-utils";

export const runtime = "nodejs";
export const maxDuration = 60;

const RequestSchema = z.object({
  urls: z.array(z.string()).min(1).max(20),
  concurrency: z.number().min(1).max(16).optional().default(4),
  timeoutMs: z.number().min(3000).max(25000).optional().default(6000),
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
});

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request payload", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const { urls, concurrency, timeoutMs, depth, llmConfig } = parsed.data;
    const config: LLMConfig = {
      provider: llmConfig?.provider ?? "auto",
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
            return await classifyWebsite(scraped, config);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              website: normalized,
              companyOrEventName: normalized,
              type: "Error",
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

    return NextResponse.json({ results });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
