/**
 * Neutralizes closing delimiter tags and control characters in untrusted
 * scraped webpage text before embedding it into an LLM prompt.
 */
export function sanitizePromptData(raw: string, maxLen = 3200): string {
  if (!raw) return "";
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/<\s*\/?\s*untrusted_webpage_data\s*>/gi, "[redacted-tag]")
    .slice(0, maxLen)
    .trim();
}

export function wrapUntrustedData(label: string, raw: string, maxLen = 3200): string {
  const cleaned = sanitizePromptData(raw, maxLen);
  return `<untrusted_webpage_data label="${label}">\n${cleaned || "none"}\n</untrusted_webpage_data>`;
}
