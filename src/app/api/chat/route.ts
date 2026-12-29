import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AnalyzedRow } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 30;

const ChatSchema = z.object({
  question: z.string().min(2).max(500),
  rows: z.array(z.any()).max(500),
  llmConfig: z
    .object({
      geminiApiKey: z.string().optional(),
      groqApiKey: z.string().optional(),
    })
    .optional(),
});

function compactRow(r: AnalyzedRow, idx: number): string {
  return `${idx + 1}. ${r.companyOrEventName} | ${r.website} | ${r.type} | ${r.eventType || "-"} | score=${r.score} | org=${r.organizerName || "-"} | emails=${(r.emails || []).slice(0, 2).join(",") || "none"} | phones=${(r.phones || []).slice(0, 1).join(",") || "none"} | loc=${[r.city, r.state, r.country].filter(Boolean).join(", ") || "-"} | mismatch=${r.emailDomainMismatch ? "YES" : "NO"} | status=${r.leadStatus || "-"} | note=${(r.notes || "").slice(0, 80)}`;
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = ChatSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid chat request" }, { status: 400 });
    }

    const { question, rows, llmConfig } = parsed.data;
    const typedRows = (rows as AnalyzedRow[]).slice(0, 220);

    if (typedRows.length === 0) {
      return NextResponse.json({
        answer: "No analyzed sites in the active batch yet. Run a batch first, then ask me anything about your results!",
        providerUsed: "local",
      });
    }

    const context = typedRows.map(compactRow).join("\n");
    const prompt = `You are Warpbay's B2B Event Organizer Data Analyst.
Answer the user's question concisely and accurately using ONLY the analyzed batch dataset below.
Format lists cleanly with bullet points, include Website + Score + Emails/Location when relevant, and NEVER invent companies or contacts not in the data.

Dataset (${typedRows.length} rows):
${context}

User Question: ${question}`;

    const geminiKey =
      llmConfig?.geminiApiKey?.trim() || process.env.GEMINI_API_KEY?.trim() || "";
    const groqKey =
      llmConfig?.groqApiKey?.trim() || process.env.GROQ_API_KEY?.trim() || "";

    if (geminiKey) {
      for (const model of ["gemini-flash-lite-latest", "gemini-3.1-flash-lite"]) {
        try {
          const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`,
            {
              method: "POST",
              signal: AbortSignal.timeout(15000),
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: {
                  temperature: 0.2,
                  maxOutputTokens: 2048,
                  thinkingConfig: { thinkingBudget: 0 },
                },
              }),
            }
          );
          if (res.ok) {
            const data = await res.json();
            const parts = data?.candidates?.[0]?.content?.parts || [];
            const answer = parts
              .map((p: { text?: string }) => p.text || "")
              .join("")
              .trim();
            if (answer && answer.length > 25) {
              return NextResponse.json({ answer, providerUsed: `gemini (${model})` });
            }
          }
        } catch {
          // try next model/provider
        }
      }
    }

    if (groqKey) {
      for (const model of ["openai/gpt-oss-20b", "openai/gpt-oss-120b"]) {
        try {
          const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${groqKey}`,
            },
            body: JSON.stringify({
              model,
              temperature: 0.2,
              max_tokens: 900,
              messages: [
                { role: "system", content: "Answer strictly from the provided dataset. Be concise." },
                { role: "user", content: prompt },
              ],
            }),
          });
          if (res.ok) {
            const data = await res.json();
            const answer = data?.choices?.[0]?.message?.content?.trim();
            if (answer) {
              return NextResponse.json({ answer, providerUsed: `groq (${model})` });
            }
          }
        } catch {
          // fall through
        }
      }
    }

    // Simple zero-cost keyword fallback
    const qTerms = question
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 2 && !/^(the|and|for|with|all|show|list|give|find|from)$/.test(w));
    const matches = typedRows.filter((r) => {
      const hay = `${r.companyOrEventName} ${r.type} ${r.eventType} ${r.organizerName} ${r.city} ${r.country} ${r.notes} ${r.emailDomainMismatch ? "mismatch differs" : ""}`.toLowerCase();
      return qTerms.some((t) => hay.includes(t));
    });
    const list = (matches.length > 0 ? matches : typedRows.slice(0, 8)).slice(0, 10);
    return NextResponse.json({
      answer: `Found ${matches.length} matching rows (local keyword search — add Gemini/Groq key for AI answers):\n\n${list
        .map((r) => `• ${r.companyOrEventName} (${r.score}) — ${r.website}${r.emails[0] ? ` · ${r.emails[0]}` : ""}`)
        .join("\n")}`,
      providerUsed: "local-search",
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
