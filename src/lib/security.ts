import crypto from "node:crypto";
import type { NextRequest } from "next/server";

export const REVIEWER_COOKIE_NAME = "wb_reviewer";
export const QUOTA_COOKIE_NAME = "wb_quota";
export const DAILY_QUOTA_LIMIT = 2000;
export const MONTHLY_QUOTA_LIMIT = 20000;

const EPHEMERAL_DEV_SECRET = crypto.randomBytes(32).toString("hex");

function getSigningSecret(): string | null {
  const configured = process.env.WARPBAY_SESSION_SECRET?.trim();
  if (configured && configured.length >= 16) return configured;

  const passcode = process.env.WARPBAY_REVIEWER_PASSCODE?.trim();
  if (passcode) {
    return crypto.createHash("sha256").update(`warpbay-session:${passcode}`).digest("hex");
  }

  if (process.env.NODE_ENV !== "production") {
    return EPHEMERAL_DEV_SECRET;
  }
  return null;
}

function hmacSign(payloadB64: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
}

function safeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export function signToken(payload: Record<string, unknown>, secret?: string | null): string | null {
  const s = secret ?? getSigningSecret();
  if (!s) return null;
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = hmacSign(encoded, s);
  return `${encoded}.${sig}`;
}

export function verifyToken<T extends Record<string, unknown>>(
  token: string | undefined,
  secret?: string | null
): T | null {
  if (!token) return null;
  const s = secret ?? getSigningSecret();
  if (!s) return null;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || dotIdx === token.length - 1) return null;
  const encoded = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (sig.includes(".")) return null;
  const expected = hmacSign(encoded, s);
  if (!safeEqualString(sig, expected)) return null;
  try {
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

export function isAuthConfigured(): boolean {
  return Boolean(process.env.WARPBAY_REVIEWER_PASSCODE?.trim());
}

export function verifyReviewerPasscode(input: string): boolean {
  const expected = process.env.WARPBAY_REVIEWER_PASSCODE?.trim();
  if (!expected || !input) return false;
  return safeEqualString(input.trim(), expected);
}

export function createReviewerSessionToken(ttlMs = 7 * 24 * 60 * 60 * 1000): string | null {
  return signToken({ role: "reviewer", exp: Date.now() + ttlMs });
}

export function isReviewerTokenValid(token: string | undefined): boolean {
  const payload = verifyToken<{ role?: string; exp?: number }>(token);
  if (!payload || payload.role !== "reviewer") return false;
  if (typeof payload.exp !== "number" || payload.exp < Date.now()) return false;
  return true;
}

export function isReviewerUnlocked(req: NextRequest): boolean {
  const token = req.cookies.get(REVIEWER_COOKIE_NAME)?.value;
  return isReviewerTokenValid(token);
}

/**
 * Determines whether server-side LLM env keys may be used for this request.
 * In production, server keys are NEVER exposed unless a valid HMAC-signed
 * reviewer session cookie is present. Locally in dev (when no passcode is set),
 * keys remain usable for development testing.
 */
export function canUseServerLlmKeys(req: NextRequest): boolean {
  if (isReviewerUnlocked(req)) return true;
  if (process.env.NODE_ENV !== "production" && !isAuthConfigured()) return true;
  return false;
}

export function hasByokApiKey(cfg?: {
  geminiApiKey?: string;
  groqApiKey?: string;
  nvidiaApiKey?: string;
  openrouterApiKey?: string;
}): boolean {
  if (!cfg) return false;
  return Boolean(
    cfg.geminiApiKey?.trim() ||
      cfg.groqApiKey?.trim() ||
      cfg.nvidiaApiKey?.trim() ||
      cfg.openrouterApiKey?.trim()
  );
}

export function buildCookieOptions(maxAgeSec: number) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: maxAgeSec,
  };
}

/**
 * Validates Origin/Referer against the request host when present (CSRF protection).
 * Requests without Origin/Referer (e.g. direct server/CLI checks) are allowed through
 * and protected separately by passcode, quota, and rate limits.
 */
export function isValidOrigin(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  const host = (req.headers.get("x-forwarded-host") || req.headers.get("host") || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

export function getClientIp(req: NextRequest): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.headers.get("x-real-ip")?.trim() || "local";
}

// In-memory sliding-window per-IP burst rate limiter
const rateBuckets = new Map<string, number[]>();
const MAX_TRACKED_KEYS = 2000;

export function clearRateLimits(): void {
  rateBuckets.clear();
}

export function checkSlidingWindowRateLimit(
  bucket: string,
  clientKey: string,
  maxRequests: number,
  windowMs: number,
  now = Date.now()
): { ok: boolean; remaining: number; retryAfterSec: number } {
  const key = `${bucket}:${clientKey}`;
  const cutoff = now - windowMs;
  const existing = (rateBuckets.get(key) || []).filter((ts) => ts > cutoff);

  if (existing.length >= maxRequests) {
    const oldest = existing[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    rateBuckets.set(key, existing);
    return { ok: false, remaining: 0, retryAfterSec };
  }

  existing.push(now);
  rateBuckets.set(key, existing);

  // Bounded memory cleanup
  if (rateBuckets.size > MAX_TRACKED_KEYS) {
    for (const [k, vals] of rateBuckets.entries()) {
      const fresh = vals.filter((ts) => ts > cutoff);
      if (fresh.length === 0) rateBuckets.delete(k);
      else rateBuckets.set(k, fresh);
    }
  }

  return { ok: true, remaining: Math.max(0, maxRequests - existing.length), retryAfterSec: 0 };
}

export interface QuotaState {
  d: string;
  dc: number;
  m: string;
  mc: number;
}

export function evaluateSignedQuota(
  rawToken: string | undefined,
  amount: number,
  options: {
    now?: Date;
    dailyLimit?: number;
    monthlyLimit?: number;
    secret?: string | null;
  } = {}
): {
  ok: boolean;
  tampered: boolean;
  nextToken: string | null;
  dailyUsed: number;
  monthlyUsed: number;
  retryReason?: string;
} {
  const now = options.now ?? new Date();
  const dailyLimit = options.dailyLimit ?? DAILY_QUOTA_LIMIT;
  const monthlyLimit = options.monthlyLimit ?? MONTHLY_QUOTA_LIMIT;
  const today = now.toISOString().slice(0, 10);
  const month = now.toISOString().slice(0, 7);

  let state: QuotaState = { d: today, dc: 0, m: month, mc: 0 };

  if (rawToken) {
    const parsed = verifyToken<QuotaState>(rawToken, options.secret);
    if (!parsed) {
      return {
        ok: false,
        tampered: true,
        nextToken: null,
        dailyUsed: dailyLimit,
        monthlyUsed: monthlyLimit,
        retryReason: "Invalid quota token",
      };
    }
    state = {
      d: parsed.d === today ? today : today,
      dc: parsed.d === today && typeof parsed.dc === "number" ? Math.max(0, parsed.dc) : 0,
      m: parsed.m === month ? month : month,
      mc: parsed.m === month && typeof parsed.mc === "number" ? Math.max(0, parsed.mc) : 0,
    };
  }

  const safeAmount = Math.max(0, Math.floor(amount));
  if (state.dc + safeAmount > dailyLimit) {
    return {
      ok: false,
      tampered: false,
      nextToken: signToken({ ...state }, options.secret),
      dailyUsed: state.dc,
      monthlyUsed: state.mc,
      retryReason: `Daily free quota (${dailyLimit}) reached. Resets at 00:00 UTC.`,
    };
  }
  if (state.mc + safeAmount > monthlyLimit) {
    return {
      ok: false,
      tampered: false,
      nextToken: signToken({ ...state }, options.secret),
      dailyUsed: state.dc,
      monthlyUsed: state.mc,
      retryReason: `Monthly free quota (${monthlyLimit}) reached.`,
    };
  }

  const nextState: QuotaState = {
    d: today,
    dc: state.dc + safeAmount,
    m: month,
    mc: state.mc + safeAmount,
  };

  return {
    ok: true,
    tampered: false,
    nextToken: signToken({ ...nextState }, options.secret),
    dailyUsed: nextState.dc,
    monthlyUsed: nextState.mc,
  };
}
