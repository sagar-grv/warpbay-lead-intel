/**
 * Structured JSON logger with automatic redaction of API keys, tokens, and secrets.
 */

const SECRET_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{10,}/g,
  /gsk_[0-9A-Za-z_-]{10,}/g,
  /nvapi-[0-9A-Za-z_-]{10,}/g,
  /sk-or-[0-9A-Za-z_-]{10,}/g,
  /Bearer\s+[0-9A-Za-z._-]+/gi,
  /([?&]key=)[^&\s"']+/gi,
];

const SENSITIVE_FIELD_RE = /(api[-_]?key|secret|passcode|token|authorization|cookie)/i;

export function redactSecrets(input: string): string {
  let out = input;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, group1) => (group1 ? `${group1}[REDACTED]` : "[REDACTED]"));
  }
  return out;
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 3) return "[truncated]";
  if (typeof value === "string") return redactSecrets(value).slice(0, 400);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 10).map((v) => sanitizeValue(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_FIELD_RE.test(k) ? "[REDACTED]" : sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function logEvent(
  level: "info" | "warn" | "error",
  event: string,
  meta: Record<string, unknown> = {}
): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...(sanitizeValue(meta) as Record<string, unknown>),
  });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
