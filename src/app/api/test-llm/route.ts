import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { redactSecrets } from "@/lib/logger";
import { checkSlidingWindowRateLimit, getClientIp, isValidOrigin } from "@/lib/security";

export const runtime = "nodejs";

const TestSchema = z.object({
  provider: z.enum(["gemini", "groq", "nvidia", "openrouter"]),
  apiKey: z.string().min(5),
  model: z.string().optional(),
});

export async function POST(req: NextRequest) {
  try {
    if (!isValidOrigin(req)) {
      return NextResponse.json({ ok: false, error: "Forbidden origin" }, { status: 403 });
    }
    const rl = checkSlidingWindowRateLimit("test-llm", getClientIp(req), 5, 60_000);
    if (!rl.ok) {
      return NextResponse.json(
        { ok: false, error: "Too many key tests. Please wait a minute." },
        { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
      );
    }

    const body = await req.json();
    const parsed = TestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: "Invalid provider or API key" }, { status: 400 });
    }

    const { provider, apiKey, model } = parsed.data;

    if (provider === "gemini") {
      const m = model?.trim() || "gemini-flash-lite-latest";
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`,
        {
          method: "POST",
          signal: AbortSignal.timeout(12000),
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey.trim(),
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: 'Respond with JSON: {"ok": true}' }] }],
            generationConfig: { responseMimeType: "application/json", maxOutputTokens: 30 },
          }),
        }
      );
      if (!res.ok) {
        const t = await res.text().catch(() => "");
        return NextResponse.json(
          { ok: false, error: `Gemini HTTP ${res.status}: ${redactSecrets(t).slice(0, 140)}` },
          { status: 400 }
        );
      }
      return NextResponse.json({ ok: true, provider: "gemini", model: m });
    }

    const endpoint =
      provider === "groq"
        ? "https://api.groq.com/openai/v1/chat/completions"
        : provider === "nvidia"
        ? "https://integrate.api.nvidia.com/v1/chat/completions"
        : "https://openrouter.ai/api/v1/chat/completions";
    const m =
      model?.trim() ||
      (provider === "groq"
        ? "openai/gpt-oss-20b"
        : provider === "nvidia"
        ? "meta/llama-3.1-8b-instruct"
        : "meta-llama/llama-3.3-70b-instruct:free");

    const res = await fetch(endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(12000),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey.trim()}`,
      },
      body: JSON.stringify({
        model: m,
        max_tokens: 20,
        messages: [{ role: "user", content: 'Reply with {"ok":true}' }],
      }),
    });

    if (!res.ok) {
      const t = await res.text().catch(() => "");
      return NextResponse.json(
        { ok: false, error: `${provider} HTTP ${res.status}: ${redactSecrets(t).slice(0, 140)}` },
        { status: 400 }
      );
    }

    return NextResponse.json({ ok: true, provider, model: m });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
