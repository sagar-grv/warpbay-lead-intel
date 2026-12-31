import { FREE_EMAIL_DOMAINS } from "./keywords";

/**
 * Normalizes raw user input URLs and removes duplicates cleanly.
 */
export function normalizeUrl(raw: string): string | null {
  let cleaned = raw.trim();
  if (!cleaned) return null;

  // Strip surrounding quotes or trailing commas/semicolons
  cleaned = cleaned.replace(/^["'\s,;]+|["'\s,;]+$/g, "");
  if (!cleaned) return null;

  // Ignore comments or obvious CSV headers
  const lower = cleaned.toLowerCase();
  if (lower === "website" || lower === "url" || lower === "domain" || lower === "link") {
    return null;
  }

  // Add https:// if protocol missing
  if (!/^https?:\/\//i.test(cleaned)) {
    // Must contain a dot and no spaces
    if (!cleaned.includes(".") || /\s/.test(cleaned)) return null;
    cleaned = `https://${cleaned}`;
  }

  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname || !parsed.hostname.includes(".")) return null;
    parsed.hash = "";
    // Normalize trailing slash on bare root paths
    if (parsed.pathname === "/") {
      return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${parsed.search}`;
    }
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

/**
 * Extracts canonical root/registrable domain for comparing website vs footer email domains.
 * Example: www.ciitradefairs.in -> ciitradefairs.in, mail.eigroup.co.in -> eigroup.co.in
 */
export function getRootDomain(hostnameOrUrl: string): string {
  let host = hostnameOrUrl.trim().toLowerCase();
  try {
    if (host.includes("://")) {
      host = new URL(host).hostname.toLowerCase();
    } else if (host.includes("@")) {
      host = host.split("@").pop() ?? host;
    }
  } catch {
    // keep raw
  }

  host = host.replace(/^www\./, "").replace(/\.+$/, "");
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return host;

  // Handle common second-level TLDs
  const sldSet = new Set(["co", "com", "org", "net", "gov", "nic", "ac", "edu"]);
  const secondLast = parts[parts.length - 2];
  if (sldSet.has(secondLast) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "igshid",
  "ref",
  "ref_src",
  "mc_cid",
  "mc_eid",
]);

export function getDeduplicationKey(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const path = parsed.pathname.replace(/\/+$/, "");
    const keptParams: string[] = [];
    parsed.searchParams.forEach((value, key) => {
      const k = key.toLowerCase();
      if (k.startsWith("utm_") || TRACKING_PARAMS.has(k)) return;
      keptParams.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    });
    keptParams.sort();
    return keptParams.length > 0 ? `${host}${path}?${keptParams.join("&")}` : `${host}${path}`;
  } catch {
    return url.toLowerCase();
  }
}

/**
 * Parses pasted text or CSV content into deduplicated normalized URLs.
 */
export interface ScreeningSource { row: number; original: string; url: string }

export function parseAndDedupeUrls(input: string): {
  urls: string[];
  duplicatesRemoved: number;
  invalidCount: number;
  unsupportedEmailCount: number;
  sources: Array<{ row: number; original: string; url: string }>;
} {
  const rows = readDelimitedRows(input.replace(/^\uFEFF/, ""));
  const header = (rows[0] || []).map((field) => field.trim().toLowerCase().replace(/[ _-]+/g, ""));
  const urlFields = header.flatMap((field, i) =>
    /^(website|websiteurl|url|domain|companydomain|companywebsite|link)$/.test(field) ? [i] : []);
  const emailFields = header.flatMap((field, i) =>
    /^(email|emailaddress|workemail|businessemail)$/.test(field) ? [i] : []);
  const hasHeader = urlFields.length + emailFields.length > 0;

  const seen = new Set<string>();
  const urls: string[] = [];
  const sources: Array<{ row: number; original: string; url: string }> = [];
  let duplicatesRemoved = 0;
  let invalidCount = 0;
  let unsupportedEmailCount = 0;
  rows.forEach((fields, index) => {
    if (hasHeader && index === 0) return;
    const explicit = urlFields.map((i) => fields[i]?.trim()).filter(Boolean);
    const emails = emailFields.map((i) => fields[i]?.trim()).filter(Boolean);
    const tokens = hasHeader ? (explicit.length ? explicit : emails) : fields.map((f) => f.trim()).filter(Boolean);
    for (const token of tokens) {
      const email = token.match(/^[^\s/@]+@([^\s/@]+)$/);
      if (email && FREE_EMAIL_DOMAINS.has(email[1].toLowerCase().replace(/\.$/, ""))) {
        unsupportedEmailCount++;
        continue;
      }
      const normalized = normalizeUrl(email ? email[1] : token);
      if (!normalized) {
        invalidCount++;
        continue;
      }
      const key = getDeduplicationKey(normalized);
      sources.push({ row: index + 1, original: token, url: normalized });
      if (explicit.length === 1) {
        for (const original of emails) sources.push({ row: index + 1, original, url: normalized });
      }
      if (seen.has(key)) {
        duplicatesRemoved++;
        continue;
      }
      seen.add(key);
      urls.push(normalized);
    }
  });

  return { urls, duplicatesRemoved, invalidCount, unsupportedEmailCount, sources };
}

function readDelimitedRows(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (char === '"' && quoted && input[i + 1] === '"') {
      field += '"';
      i++;
    } else if (char === '"' && (quoted || !field.trim())) {
      quoted = !quoted;
    } else if (!quoted && /[,;\t\r\n]/.test(char)) {
      row.push(field);
      field = "";
      if (char === "\r" || char === "\n") {
        rows.push(row);
        row = [];
        if (char === "\r" && input[i + 1] === "\n") i++;
      }
    } else {
      field += char;
    }
  }
  row.push(field);
  rows.push(row);
  return rows;
}

export function safeHostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return url;
  }
}
