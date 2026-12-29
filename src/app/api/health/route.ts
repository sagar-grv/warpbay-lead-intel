import { NextResponse } from "next/server";

export const runtime = "nodejs";

export async function GET() {
  return NextResponse.json({
    ok: true,
    envKeys: {
      groq: Boolean(process.env.GROQ_API_KEY?.trim()),
      gemini: Boolean(process.env.GEMINI_API_KEY?.trim()),
      nvidia: Boolean(process.env.NVIDIA_API_KEY?.trim()),
      openrouter: Boolean(process.env.OPENROUTER_API_KEY?.trim()),
    },
    defaultProvider: process.env.DEFAULT_LLM_PROVIDER || "auto",
  });
}
