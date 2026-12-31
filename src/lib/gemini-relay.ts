import { GeminiRequestError, type GeminiErrorCategory } from "./gemini-errors";
import { type GeminiTransport } from "./gemini-gateway";

const BACKEND_CREDENTIAL = "warpbay:configured-backend";

export function geminiRelayEnvironment() {
  return { ...process.env, GEMINI_API_KEY: process.env.BACKEND_API_SECRET && (process.env.API_BASE_URL?.trim() || process.env.NODE_ENV !== "production") ? BACKEND_CREDENTIAL : undefined, GEMINI_MODEL: undefined };
}

export async function geminiBackendRequest(path: "/internal/gemini" | "/internal/gemini/status", payload?: unknown, ownerId?: string) {
  const base = process.env.API_BASE_URL?.trim() || `http://localhost:${process.env.PORT || 8080}`;
  const url = new URL(path, base);
  if (url.protocol !== "https:" && !(process.env.NODE_ENV !== "production" && url.hostname === "localhost")) {
    throw new Error("Invalid backend address for Gemini");
  }
  const secret = process.env.BACKEND_API_SECRET?.trim();
  if (!secret || secret.length < 32) throw new Error("Gemini backend authentication is not configured");
  return fetch(url, {
    method: payload === undefined ? "GET" : "POST", redirect: "error", cache: "no-store",
    signal: AbortSignal.timeout(payload === undefined ? 2500 : 35_000),
    headers: { "Content-Type": "application/json", "x-internal-api-secret": secret, ...(ownerId ? { "x-owner-id": ownerId } : {}) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

export const relayGemini: GeminiTransport = async (apiKey, model, payload, timeoutMs) => {
  const override = apiKey !== BACKEND_CREDENTIAL;
  let response: Response;
  try {
    response = await geminiBackendRequest("/internal/gemini", {
      apiKey: override ? apiKey : undefined, model: override ? model : undefined, payload, timeoutMs,
    });
  } catch {
    throw new GeminiRequestError(0, 0, "Gemini backend unavailable", false, "PROVIDER_UNAVAILABLE");
  }
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    const category: GeminiErrorCategory = error?.category || "PROVIDER_UNAVAILABLE";
    throw new GeminiRequestError(error?.providerStatus || 0, error?.retryAfterMs || 0,
      category, Boolean(error?.attempted), category);
  }
  return response;
};
