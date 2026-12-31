import { GeminiRequestError } from "./gemini-errors";

export const DEFAULT_GEMINI_MODEL = "gemini-flash-lite-latest";

export function geminiRpm(raw = process.env.GEMINI_RPM): number {
  const value = raw === undefined ? 15 : /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("GEMINI_RPM must be a positive integer");
  return value;
}

export class GeminiPacer {
  private nextAt = -Infinity;
  private tail = Promise.resolve();
  private inFlight = 0;

  private readonly clock: () => number;

  constructor(clock = () => performance.now()) { this.clock = clock; }

  async send<T>(rpm: number, concurrency: number, prepare: (() => Promise<void>) | undefined, send: () => Promise<T>): Promise<T> {
    const admission = this.tail.then(async () => {
      const wait = Math.ceil(this.nextAt - this.clock());
      if (wait > 0 || this.inFlight >= concurrency) {
        throw new GeminiRequestError(0, Math.max(wait, 100), "local request capacity", false, "LOCAL_RATE_LIMIT");
      }
      await prepare?.();
      this.inFlight++;
      const response = (async () => send())();
      this.nextAt = this.clock() + Math.ceil(60_000 / rpm);
      return { response: response.finally(() => { this.inFlight--; }) };
    });
    this.tail = admission.then(() => undefined, () => undefined);
    const { response } = await admission;
    return response;
  }
}

const pacer = new GeminiPacer();

export interface GeminiPayload {
  contents: Array<{ parts: Array<{ text: string }> }>;
  generationConfig: {
    temperature?: number;
    responseMimeType?: string;
    maxOutputTokens: number;
    thinkingConfig?: { thinkingBudget: number };
  };
}

export type GeminiTransport = (apiKey: string, model: string, payload: GeminiPayload, timeoutMs: number,
  prepare?: () => Promise<void>) => Promise<Response>;

export const sendGemini: GeminiTransport = (apiKey, model, payload, timeoutMs, prepare) => {
  if (!apiKey.trim()) throw new GeminiRequestError(0, 0, "Gemini credential missing", false, "INVALID_CREDENTIAL");
  const value = Number(process.env.GEMINI_REQUEST_CONCURRENCY || 5);
  const concurrency = Number.isInteger(value) && value >= 1 && value <= 20 ? value : 5;
  return pacer.send(geminiRpm(), concurrency, prepare, async () => {
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(payload),
      });
      const body = response.body ? await response.arrayBuffer() : null;
      return new Response(body, { status: response.status, headers: response.headers });
    } catch (error) {
      throw new GeminiRequestError(0, 0, "Gemini transport failed", true,
        error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK_ERROR");
    }
  });
};
