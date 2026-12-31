import { collectEvidencePage, eventEvidenceCue } from "./classification-evidence";
import { execFile } from "node:child_process";
import { promises as dns } from "node:dns";
import path from "node:path";
import { promisify } from "node:util";
import pLimit from "p-limit";
import * as cheerio from "cheerio";
import { Agent, fetch as undiciFetch } from "undici";
import {
  FOR_SALE_PATTERNS,
  FREE_EMAIL_DOMAINS,
  PARKED_PATTERNS,
  PLACEHOLDER_PATTERNS,
  VENUE_NAME_PATTERNS,
} from "./keywords";
import type {
  AddressCandidate,
  ContactSource,
  CrawlDepth,
  ScrapeResult,
  UpcomingEventInfo,
} from "./types";
import { resolveSafePublicUrl, isBlockedHostname, isPrivateOrReservedIp } from "./url-safety";
import { getRootDomain, safeHostname } from "./url-utils";
import { addScrapeMeasurement, recordPythonFallback, recordScrapeHttp, recordScrapeRequest } from "./scrape-telemetry";

const execFileAsync = promisify(execFile);
const configuredPythonConcurrency = Number(process.env.PYTHON_FALLBACK_CONCURRENCY || 2);
const pythonGate = pLimit(Number.isInteger(configuredPythonConcurrency) && configuredPythonConcurrency >= 1 && configuredPythonConcurrency <= 10
  ? configuredPythonConcurrency : 2);

async function fetchWithCurlCffi(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number; finalUrl: string; html: string } | null> {
  try {
    const scriptPath = path.join(process.cwd(), "scripts", "fetch_one.py");
    const timeoutSec = Math.max(5, Math.ceil(timeoutMs / 1000)).toString();
    const { stdout } = await pythonGate(() => {
      signal?.throwIfAborted();
      return execFileAsync("python", [scriptPath, url, timeoutSec], {
      timeout: timeoutMs + 5000,
      maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        signal,
      });
    });
    const parsed = JSON.parse(stdout || "{}") as {
      ok?: boolean;
      status?: number;
      finalUrl?: string;
      html?: string;
    };
    if (parsed.ok && typeof parsed.status === "number") {
      recordPythonFallback(Buffer.byteLength(parsed.html || "", "utf8"));
      return {
        status: parsed.status,
        finalUrl: parsed.finalUrl || url,
        html: parsed.html || "",
      };
    }
    return null;
  } catch {
    // Gracefully skip on environments without Python / curl_cffi (e.g. Vercel serverless)
    return null;
  }
}

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ALT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

const NOISE_EMAIL_SUBSTRINGS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".webp",
  "sentry",
  "wixpress",
  "example.com",
  "example.org",
  "domain.com",
  "yourdomain",
  "email.com",
  "address.com",
  "yourcompany.com",
  "company.com",
  "noreply",
  "no-reply",
  "wordpress",
  "cloudflare",
  "schema.org",
  "w3.org",
  "bootstrap",
  "jquery",
  "2x.",
  "3x.",
];

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,14}/g;
const PHONE_REGEX =
  /(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{3,5}(?:[\s.-]?\d{2,4})?/g;

const COUNTRY_HINTS = [
  "India",
  "USA",
  "United States",
  "UAE",
  "United Arab Emirates",
  "Saudi Arabia",
  "UK",
  "United Kingdom",
  "Singapore",
  "Malaysia",
  "Thailand",
  "Germany",
  "Indonesia",
  "Hong Kong",
  "Ghana",
  "Australia",
  "Canada",
  "France",
  "Italy",
  "Spain",
  "Japan",
  "China",
  "Qatar",
  "Bahrain",
  "Oman",
  "Kuwait",
  "Netherlands",
];

const LOCATION_HINTS: Array<{ pattern: RegExp; city?: string; state?: string; country: string }> = [
  { pattern: /\b(dwarka|okhla|kalkaji|east\s+of\s+kailash|chanakyapuri|jor\s+bagh|new\s+delhi|delhi)\b/i, city: "New Delhi", state: "Delhi", country: "India" },
  { pattern: /\b(navi\s+mumbai|vashi|cbd\s+belapur)\b/i, city: "Navi Mumbai", state: "Maharashtra", country: "India" },
  { pattern: /\b(santacruz|andheri|bkc|prabhadevi|nariman\s+point|chembur|malad|bandra|lower\s+parel|mumbai)\b/i, city: "Mumbai", state: "Maharashtra", country: "India" },
  { pattern: /\b(bengaluru|bangalore|koramangala|indiranagar|tumkur\s+road)\b/i, city: "Bengaluru", state: "Karnataka", country: "India" },
  { pattern: /\b(hyderabad|izzat\s+nagar|madhapur|banjara\s+hills|abids)\b/i, city: "Hyderabad", state: "Telangana", country: "India" },
  { pattern: /\b(chennai|madras)\b/i, city: "Chennai", state: "Tamil Nadu", country: "India" },
  { pattern: /\b(coimbatore)\b/i, city: "Coimbatore", state: "Tamil Nadu", country: "India" },
  { pattern: /\b(kolkata|calcutta)\b/i, city: "Kolkata", state: "West Bengal", country: "India" },
  { pattern: /\b(ahmedabad|isanpur|sg\s+highway|iskcon\s+cross)\b/i, city: "Ahmedabad", state: "Gujarat", country: "India" },
  { pattern: /\b(gandhinagar)\b/i, city: "Gandhinagar", state: "Gujarat", country: "India" },
  { pattern: /\b(pune|kasarwadi|hinjewadi)\b/i, city: "Pune", state: "Maharashtra", country: "India" },
  { pattern: /\b(greater\s+noida|knowledge\s+park|gautam\s+buddha\s+nagar)\b/i, city: "Greater Noida", state: "Uttar Pradesh", country: "India" },
  { pattern: /\b(noida)\b/i, city: "Noida", state: "Uttar Pradesh", country: "India" },
  { pattern: /\b(gurugram|gurgaon|udyog\s+vihar|sohna\s+rd|cyber\s+city|dlf\s+cyber)\b/i, city: "Gurugram", state: "Haryana", country: "India" },
  { pattern: /\b(faridabad)\b/i, city: "Faridabad", state: "Haryana", country: "India" },
  { pattern: /\b(jaipur)\b/i, city: "Jaipur", state: "Rajasthan", country: "India" },
  { pattern: /\b(thane|mira\s+road)\b/i, city: "Thane", state: "Maharashtra", country: "India" },
  { pattern: /\b(bhopal)\b/i, city: "Bhopal", state: "Madhya Pradesh", country: "India" },
  { pattern: /\b(dubai|business\s+bay|deira)\b/i, city: "Dubai", state: "Dubai", country: "UAE" },
  { pattern: /\b(abu\s+dhabi)\b/i, city: "Abu Dhabi", state: "Abu Dhabi", country: "UAE" },
  { pattern: /\b(sharjah)\b/i, city: "Sharjah", state: "Sharjah", country: "UAE" },
  { pattern: /\b(riyadh)\b/i, city: "Riyadh", state: "Riyadh", country: "Saudi Arabia" },
  { pattern: /\b(jeddah)\b/i, city: "Jeddah", state: "Makkah", country: "Saudi Arabia" },
  { pattern: /\b(london)\b/i, city: "London", state: "England", country: "UK" },
  { pattern: /\b(new\s+york|garden\s+city)\b/i, city: "New York", state: "New York", country: "USA" },
  { pattern: /\b(singapore)\b/i, city: "Singapore", state: "", country: "Singapore" },
  { pattern: /\b(bangkok)\b/i, city: "Bangkok", state: "", country: "Thailand" },
  { pattern: /\b(kuala\s+lumpur)\b/i, city: "Kuala Lumpur", state: "Kuala Lumpur", country: "Malaysia" },
  { pattern: /\b(selangor|malaysia)\b/i, city: "", state: "", country: "Malaysia" },
  { pattern: /\b(jakarta)\b/i, city: "Jakarta", state: "Jakarta", country: "Indonesia" },
  { pattern: /\b(accra)\b/i, city: "Accra", state: "", country: "Ghana" },
  { pattern: /\b(hong\s+kong)\b/i, city: "Hong Kong", state: "", country: "Hong Kong" },
  { pattern: /\b(chandigarh)\b/i, city: "Chandigarh", state: "Chandigarh", country: "India" },
  { pattern: /\b(wellington|auckland|new\s+zealand)\b/i, city: "Wellington", state: "", country: "New Zealand" },
  { pattern: /\b(amsterdam|netherlands)\b/i, city: "Amsterdam", state: "", country: "Netherlands" },
];

const PHONE_COUNTRY_CODES: Array<[RegExp, string]> = [
  [/^\+971/, "UAE"],
  [/^\+966/, "Saudi Arabia"],
  [/^\+974/, "Qatar"],
  [/^\+973/, "Bahrain"],
  [/^\+968/, "Oman"],
  [/^\+965/, "Kuwait"],
  [/^\+91/, "India"],
  [/^\+60/, "Malaysia"],
  [/^\+65/, "Singapore"],
  [/^\+62/, "Indonesia"],
  [/^\+66/, "Thailand"],
  [/^\+44/, "UK"],
  [/^\+49/, "Germany"],
  [/^\+31/, "Netherlands"],
  [/^\+33/, "France"],
  [/^\+39/, "Italy"],
  [/^\+34/, "Spain"],
  [/^\+852/, "Hong Kong"],
  [/^\+233/, "Ghana"],
  [/^\+61/, "Australia"],
  [/^\+1[\s.-]?\d{3}/, "USA"],
];

const KNOWN_TLDS = [
  "co.in",
  "co.uk",
  "com.au",
  "com.my",
  "com.sg",
  "org.in",
  "net.in",
  "ac.in",
  "gov.in",
  "com",
  "org",
  "net",
  "in",
  "io",
  "ai",
  "co",
  "de",
  "fr",
  "uk",
  "us",
  "ae",
  "sa",
  "id",
  "sg",
  "my",
  "nl",
  "group",
  "events",
  "agency",
  "media",
  "online",
  "global",
  "info",
  "biz",
  "me",
  "tv",
  "cc",
];

const GLUED_EMAIL_SUFFIX_RE =
  /^(com|org|net|in|co|io|ai|uk|us|ae|sa|de|fr|sg|my|id|info|biz|me|online|global|events)(for|expo|contact|sales|info|call|tel|email|phone|whatsapp|website|here|today|now|click|register|book|visit|to|or|at|by|us|enquiries|inquiries|mr|ms|dr|mob|fax)$/i;

export function deobfuscateEmails(text: string): string {
  return text
    .replace(/&#64;|&#x40;/gi, "@")
    .replace(/&#46;|&#x2e;/gi, ".")
    .replace(/([a-zA-Z0-9._%+-]+)\s*[\[(]\s*at\s*[\])]\s*([a-zA-Z0-9.-]+)\s*[\[(]\s*dot\s*[\])]\s*([a-zA-Z]{2,14})/gi, "$1@$2.$3")
    .replace(/([a-zA-Z0-9._%+-]+)\s+AT\s+([a-zA-Z0-9.-]+)\s+DOT\s+([a-zA-Z]{2,14})/g, "$1@$2.$3");
}

export function cleanEmail(raw: string): string | null {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // keep raw if malformed percent-encoding
  }
  let email = decoded
    .trim()
    .toLowerCase()
    .replace(/^mailto:/i, "")
    .split("?")[0]
    .replace(/^[\s/\\:,;|]+/, "")
    .replace(/[.,;:]+$/, "");
  if (!email.includes("@") || email.length < 6 || email.length > 80) return null;
  const atParts = email.split("@");
  if (atParts.length !== 2) return null;
  let [local, domain] = atParts;
  if (!local || !domain || !domain.includes(".") || domain.endsWith(".")) return null;

  // Drop duplicated local-part tokens like adminadmin, infoinfo, testtest
  if (/^([a-z0-9]{3,})\1$/i.test(local)) return null;

  const labelPrefixes: Array<[RegExp, string]> = [
    [/^(?:general\s*)?inquiries(hello|info|contact|sales)$/, "$1"],
    [/^information(info|contact|hello)$/, "$1"],
    [/^email(info|hello|contact|success|sales|support)$/, "$1"],
  ];
  for (const [re, rep] of labelPrefixes) {
    if (re.test(local)) {
      local = local.replace(re, rep);
    }
  }

  const lastDot = domain.lastIndexOf(".");
  if (lastDot !== -1) {
    const tld = domain.slice(lastDot + 1);
    const base = domain.slice(0, lastDot);
    if (!KNOWN_TLDS.includes(tld)) {
      const gluedMatch = tld.match(GLUED_EMAIL_SUFFIX_RE);
      if (gluedMatch && gluedMatch[1]) {
        domain = `${base}.${gluedMatch[1].toLowerCase()}`;
      }
    }
  }

  email = `${local}@${domain}`;
  // Require strict RFC-like format, alpha-only TLD (2-24 chars), and reject IP-address literals
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}$/i.test(domain.includes("@") ? "" : email)) {
    return null;
  }
  const hostPart = domain.toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostPart) || /^\d/.test(hostPart.split(".").pop() || "")) {
    return null;
  }
  if (NOISE_EMAIL_SUBSTRINGS.some((s) => email.includes(s))) return null;
  // Unconditionally drop privacy/data-protection/DPO/legal/compliance/grievance/hostmaster/postmaster/abuse emails even if sole email
  if (HARD_DROP_EMAIL_RE.test(email)) return null;
  // Reject malformed double-domain emails (e.g. name@site.com.other.com)
  if (EMBEDDED_DOUBLE_DOMAIN_RE.test(hostPart)) return null;
  // Drop placeholder emails on free-mail or dummy domains
  if (
    PLACEHOLDER_FREE_EMAIL_RE.test(email) &&
    (FREE_EMAIL_DOMAINS.has(getRootDomain(email)) || /^(test|example|domain|email|demo|sample)\./i.test(hostPart))
  ) {
    return null;
  }
  if (/^(test|user|name|yourname|email)@(test|address|domain|email)\./.test(email)) return null;
  return email;
}

export const HARD_DROP_EMAIL_RE =
  /^(?:privacy|privacy[-_.]?policy|dataprotection|data[-_.]?protection|data[-_.]?privacy|dataprivacyofficer|protecciondedatos|dpo|gdpr|legal|compliance|grievance|abuse|postmaster|hostmaster|noreply|no-reply|donotreply|do-not-reply|mailer-daemon)/i;

const EMBEDDED_DOUBLE_DOMAIN_RE =
  /\.(?:com|in|org|net|co|io|ai|de|uk|us|ae|sa)\.[a-z0-9-]+\.(?:com|in|org|net|co|io|ai|de|uk|us|ae|sa)$/i;

export const PLACEHOLDER_FREE_EMAIL_RE =
  /^(abc|abcd|xyz|test|testing|demo|sample|example|yourname|your\.name|name|user|placeholder|dummy|fake|johndoe|john\.doe|janedoe|temp)@/i;

export const LOW_PRIORITY_INBOX_RE =
  /^(privacy|itsupport|it-support|it\.support|webmaster|careers?|hr|jobs?|abuse|postmaster|dpo|legal|compliance|grievance|noreply|no-reply|directory)@/i;

const PREFERRED_ORGANIZER_INBOX_RE =
  /^(info|sales|expo|exhibition|exhibitions|visitor|visitors|delegate|delegates|conference|summit|contact|enquiry|inquiry|marketing|hello|admin|desk|partnerships|support|registration|bookings?)@/i;

const UNRELATED_FREE_EMAIL_DOMAINS = new Set([
  "qq.com",
  "163.com",
  "126.com",
  "sina.com",
  "mail.ru",
  "yandex.ru",
  "yeah.net",
  "foxmail.com",
]);

export function normalizeCountryName(raw: string): string {
  const s = (raw || "").trim();
  if (!s) return "";
  const isoMap: Record<string, string> = {
    in: "India",
    ind: "India",
    india: "India",
    ae: "UAE",
    uae: "UAE",
    "united arab emirates": "UAE",
    gb: "UK",
    uk: "UK",
    "united kingdom": "UK",
    england: "UK",
    us: "USA",
    usa: "USA",
    "united states": "USA",
    "united states of america": "USA",
    my: "Malaysia",
    malaysia: "Malaysia",
    sg: "Singapore",
    singapore: "Singapore",
    de: "Germany",
    germany: "Germany",
    fr: "France",
    france: "France",
    nl: "Netherlands",
    netherlands: "Netherlands",
    au: "Australia",
    australia: "Australia",
    ca: "Canada",
    canada: "Canada",
    sa: "Saudi Arabia",
    "saudi arabia": "Saudi Arabia",
    qa: "Qatar",
    qatar: "Qatar",
    th: "Thailand",
    thailand: "Thailand",
    id: "Indonesia",
    indonesia: "Indonesia",
    hk: "Hong Kong",
    "hong kong": "Hong Kong",
    gh: "Ghana",
    ghana: "Ghana",
    cn: "China",
    china: "China",
    jp: "Japan",
    japan: "Japan",
    it: "Italy",
    italy: "Italy",
    es: "Spain",
    spain: "Spain",
    bh: "Bahrain",
    bahrain: "Bahrain",
    om: "Oman",
    oman: "Oman",
    kw: "Kuwait",
    kuwait: "Kuwait",
  };
  return isoMap[s.toLowerCase()] || s;
}

export function normalizeCityName(raw: string): string {
  const s = (raw || "").trim();
  if (!s) return "";
  const map: Array<[RegExp, string]> = [
    [/^bangalore$/i, "Bengaluru"],
    [/^gurgaon$/i, "Gurugram"],
    [/^bombay$/i, "Mumbai"],
    [/^goregaon$/i, "Mumbai"],
    [/^andheri$/i, "Mumbai"],
    [/^santacruz$/i, "Mumbai"],
    [/^bkc$/i, "Mumbai"],
    [/^madras$/i, "Chennai"],
    [/^calcutta$/i, "Kolkata"],
  ];
  for (const [re, canonical] of map) {
    if (re.test(s)) return canonical;
  }
  return s;
}

const CITY_ADDRESS_NOISE_RE =
  /\b(road|rd\.?|street|st\.?|avenue|ave\.?|lane|marg|nagar|sector|block|phase|plot|floor|tower|plaza|complex|house|building|bldg|centre|center|district|estate|park|enclave|suite|office|level|wing|highway|hwy|circle|chowk|bypass|opposite|near|po\s+box|p\.?o\.?\s+box|pin|zip|mall|campus|parkway|boulevard|blvd)\b/i;

export function sanitizeCityName(raw: string): string {
  const s = (raw || "").replace(/\s+/g, " ").trim();
  if (!s || s.length < 2 || s.length > 36) return "";
  if (/[,;|\/\n\d]/.test(s)) return "";
  if (CITY_ADDRESS_NOISE_RE.test(s)) return "";
  if (s.split(/\s+/).length > 3) return "";
  return normalizeCityName(s);
}

const NON_ORG_EMAIL_SECTION_RE =
  /\b(exhibitor|exhibitors|exhibitor\s+list|speaker|speakers|speaker\s+list|sponsor|sponsors|sponsor\s+list|partner|partners|partner\s+list|media\s+partner|directory|member\s+list|members|msme[\s-]*di|msme|nodal|delegate\s+list|attendee|vendor\s+list|testimonial|client\s+list)\b/i;

function isInsideNonOrgSection($: cheerio.CheerioAPI, el: cheerio.Cheerio<import("domhandler").AnyNode>): boolean {
  let curr = el.parent();
  for (let depth = 0; depth < 3 && curr.length > 0; depth++) {
    const cls = `${curr.attr("class") || ""} ${curr.attr("id") || ""}`;
    if (/\b(footer|contact|contentinfo)\b/i.test(cls)) return false;
    if (NON_ORG_EMAIL_SECTION_RE.test(cls)) return true;
    const heading = curr.children("h1,h2,h3,h4").first().text().trim();
    if (heading && NON_ORG_EMAIL_SECTION_RE.test(heading)) return true;
    curr = curr.parent();
  }
  return false;
}

function extractEmailsFromScope(
  $: cheerio.CheerioAPI,
  scope: cheerio.Cheerio<import("domhandler").AnyNode> | null,
  rawText: string,
  options: { isTrustedBlock?: boolean } = {}
): string[] {
  const found = new Set<string>();
  const mailLinks = scope ? scope.find('a[href^="mailto:"]') : $('a[href^="mailto:"]');
  mailLinks.each((_, el) => {
    const node = $(el);
    if (!options.isTrustedBlock && isInsideNonOrgSection($, node)) return;
    const href = node.attr("href") || "";
    const cleaned = cleanEmail(href);
    if (!cleaned) return;
    if (!options.isTrustedBlock && UNRELATED_FREE_EMAIL_DOMAINS.has(getRootDomain(cleaned))) return;
    found.add(cleaned);
  });

  const deobf = deobfuscateEmails(rawText);
  const matcher = new RegExp(EMAIL_REGEX.source, "g");
  let m: RegExpExecArray | null;
  while ((m = matcher.exec(deobf)) !== null) {
    const cleaned = cleanEmail(m[0]);
    if (!cleaned) continue;
    if (!options.isTrustedBlock) {
      if (UNRELATED_FREE_EMAIL_DOMAINS.has(getRootDomain(cleaned))) continue;
      const ctx = deobf.slice(Math.max(0, m.index - 100), Math.min(deobf.length, m.index + m[0].length + 40));
      if (
        /\b(exhibitor\s+list|speaker\s+list|sponsor\s+list|partner\s+list|member\s+list|msme[\s-]*di|media\s+partner|directory|exhibitor|speaker|sponsor)\b/i.test(ctx) &&
        !/\b(contact\s+us|organi[sz]er\s+contact|for\s+stall|exhibitor\s+enquiry|visitor\s+enquiry)\b/i.test(ctx)
      ) {
        continue;
      }
    }
    found.add(cleaned);
  }

  return Array.from(found).slice(0, 14);
}

/**
 * Normalizes a phone string to digits for deduplication, collapsing Indian trunk
 * zero prefixes like "+91 033 2479 0019" and "+91 33 2479 0019" to the same key.
 */
export function normalizePhoneKey(raw: string): string {
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (/^910[1-9]\d{8,9}$/.test(digits)) {
    digits = `91${digits.slice(3)}`;
  }
  return digits;
}

export function cleanPhone(raw: string): string | null {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // keep raw
  }
  let trimmed = decoded
    .trim()
    .replace(/^tel:/i, "")
    .replace(/(\+\d{1,3})\s+\1\b/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/^[,.\s-]+|[,.\s-]+$/g, "");
  if (!trimmed.includes("(") && trimmed.includes(")")) {
    trimmed = trimmed.replace(/\)/g, "");
  }
  // Normalize 0091 -> +91 and strip trailing slash extension fragments (e.g. "4716 8826/834" or "904 1613 / 18")
  trimmed = trimmed.replace(/^0091[\s.-]*/, "+91 ");
  trimmed = trimmed.replace(/\s*\/\s*\d{2,5}$/, "").trim();
  // Fix bad Indian trunk zero formatting like "+91 033 2479 0019" or "+91 (080) 2676 1598"
  trimmed = trimmed.replace(/^\+91[\s.-]*\(?0([1-9]\d{1,3})\)?[\s.-]*/, "+91 $1 ");
  trimmed = trimmed.replace(/\s+/g, " ").trim();

  if (!trimmed || /^[-–—]/.test(trimmed) || /[a-zA-Z]/.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return null;
  // Reject invalid NANP (+1) numbers that do not have exactly 10 national digits (total 11 digits)
  if (/^\+1(?:[\s().-]|$)/.test(trimmed) && digits.length !== 11) return null;
  // Reject malformed glued country code on 10-digit unspaced Indian/local mobile (e.g. +9422255221)
  if (/^\+[6-9]\d{9}$/.test(trimmed)) return null;
  // Reject repeated single digit or placeholder/sequential patterns (1234, 4000 1234, 12345, 00000, 99999, etc.)
  if (/^(\d)\1{7,}$/.test(digits)) return null;
  if (
    /(?:12345|23456|34567|45678|56789|98765|00000|11111|22222|33333|44444|55555|66666|77777|88888|99999)/.test(
      digits
    ) ||
    /(?:4000[\s-]*1234|\b1234$)/.test(trimmed)
  ) {
    return null;
  }
  if (/123[\s.-]*12345/i.test(trimmed) || /^(?:0123456789|1234567890|0987654321|9876543210)$/.test(digits.slice(-10))) {
    return null;
  }
  // Reject year-prefixed hyphen IDs (e.g. 2024-123456, 2025-001234, CVE-like numeric tail)
  if (/^(?:19|20)\d{2}\s*[-–]\s*\d{4,10}$/.test(trimmed)) return null;
  if (/^(19|20)\d{2}\s+\d{4}\s*[-–]\s*\d{4}$/.test(trimmed)) return null;
  if (/^(19|20)\d{2}(19|20)\d{2}/.test(digits)) return null;
  if (/^\d{4}\s*[-–]\s*\d{4}$/.test(trimmed)) return null;
  if (/^00\d{2}-/.test(trimmed)) return null;
  // Reject 6-digit Indian pincodes / short numbers
  if (digits.length === 6) return null;
  // Reject unformatted bare digit strings >= 12 digits or 10-digit Unix epoch timestamps (16xxxxxxxx-18xxxxxxxx)
  if (!trimmed.startsWith("+") && !/[\s()-]/.test(trimmed) && digits.length >= 12) return null;
  if (!trimmed.startsWith("+") && !/[\s()-]/.test(trimmed) && /^1[678]\d{8}$/.test(digits)) return null;
  if (/^1[678]\d{11}$/.test(digits)) return null;
  return trimmed;
}

const NON_PHONE_ID_BEFORE_RE =
  /\b(?:reg(?:istration)?\.?\s*(?:no|num|number|#)?|company\s*(?:no|reg|registration|id)|co\.?\s*reg|roc|cin|ssm|uen|cr\s*no|vat|gst|tin|pan|trn|license\s*(?:no|#)|sdn\.?\s*bhd\.?|llp\s*no|brn|abn|acn|duns|cve|ticket|order|invoice|ref(?:erence)?|case|claim|tracking|serial|policy|account|isbn|issn|doi|patent|application)\b[^A-Za-z0-9]{0,8}$/i;

const NON_PHONE_ID_AFTER_RE = /^\s*[-/]\s*[A-Z]\b|^\s*\)\s*(?:sdn|bhd|ltd|pte)/i;

const FAX_LABEL_RE = /\b(?:telefax|fax|f\s*[:.]\s*)$/i;
const PHONE_LABEL_RESET_RE = /\b(?:tel|telephone|phone|ph|mob|mobile|call|board|desk|direct|whatsapp|m\s*[:.])\b/i;

export function extractPhonesWithFaxFilter(
  $: cheerio.CheerioAPI,
  scope: cheerio.Cheerio<import("domhandler").AnyNode> | null,
  rawText: string,
  options: { isTrustedBlock?: boolean } = {}
): { phones: string[]; faxExcluded: string[] } {
  const phones: string[] = [];
  const faxExcluded: string[] = [];
  const seenDigits = new Set<string>();
  const faxDigits = new Set<string>();

  // First scan raw text with label awareness so Fax & directory numbers are filtered BEFORE tel:/dedupe
  const matcher = new RegExp(PHONE_REGEX.source, "g");
  let m: RegExpExecArray | null;
  while ((m = matcher.exec(rawText)) !== null) {
    const raw = m[0];
    if (!/[+\s()-]/.test(raw) && raw.replace(/\D/g, "").length < 10) continue;
    if (/\d{1,2}\/\d{1,2}\/\d{2,4}/.test(raw)) continue;
    if (/^\d{4}\s*-\s*\d{4}$/.test(raw.trim())) continue;

    const cleaned = cleanPhone(raw);
    if (!cleaned) continue;
    const beforeId = rawText.slice(Math.max(0, m.index - 45), m.index);
    const afterId = rawText.slice(m.index + raw.length, Math.min(rawText.length, m.index + raw.length + 25));
    // Reject CVE IDs, ticket/order IDs, and company registration numbers (e.g. near Reg No, Co No, brackets, Sdn Bhd)
    if (
      NON_PHONE_ID_BEFORE_RE.test(beforeId) ||
      NON_PHONE_ID_AFTER_RE.test(afterId) ||
      (/\b(?:sdn\.?\s*bhd\.?|company\s+reg|reg\.?\s*no|cin\s*[:#]?|ssm)\b/i.test(`${beforeId} ${afterId}`) &&
        !/\b(?:tel|telephone|phone|ph|mob|mobile|call|whatsapp)\b/i.test(beforeId.slice(-18)))
    ) {
      continue;
    }
    const key = normalizePhoneKey(cleaned);

    const before = rawText.slice(Math.max(0, m.index - 28), m.index);
    const trimmedBefore = before.replace(/[\s:–—-]+$/, "");
    const faxIdx = before.toLowerCase().lastIndexOf("fax");
    const lastReset = Math.max(
      before.toLowerCase().lastIndexOf("tel"),
      before.toLowerCase().lastIndexOf("phone"),
      before.toLowerCase().lastIndexOf("mob"),
      before.toLowerCase().lastIndexOf("call"),
      before.toLowerCase().lastIndexOf("whatsapp")
    );
    const isFax =
      FAX_LABEL_RE.test(`${trimmedBefore}:`) ||
      (faxIdx !== -1 && faxIdx > lastReset && !PHONE_LABEL_RESET_RE.test(before.slice(faxIdx + 3)));

    if (isFax) {
      faxDigits.add(key);
      if (!faxExcluded.includes(cleaned)) faxExcluded.push(cleaned);
      continue;
    }

    if (!options.isTrustedBlock) {
      const ctx = rawText.slice(Math.max(0, m.index - 100), Math.min(rawText.length, m.index + m[0].length + 40));
      if (
        /\b(exhibitor\s+list|speaker\s+list|sponsor\s+list|partner\s+list|member\s+list|msme[\s-]*di|directory)\b/i.test(ctx) &&
        !/\b(contact\s+us|organi[sz]er\s+contact|for\s+stall|exhibitor\s+enquiry|visitor\s+enquiry)\b/i.test(ctx)
      ) {
        continue;
      }
    }

    if (!seenDigits.has(key) && !faxDigits.has(key)) {
      seenDigits.add(key);
      phones.push(cleaned);
    }
  }

  // Also check explicit tel: links (skipping any previously marked fax or non-org directory sections)
  const telLinks = scope ? scope.find('a[href^="tel:"]') : $('a[href^="tel:"]');
  telLinks.each((_, el) => {
    const node = $(el);
    if (!options.isTrustedBlock && isInsideNonOrgSection($, node)) return;
    const href = node.attr("href") || "";
    const cleaned = cleanPhone(href);
    if (!cleaned) return;
    const key = normalizePhoneKey(cleaned);
    if (faxDigits.has(key)) return;
    if (!seenDigits.has(key)) {
      seenDigits.add(key);
      phones.unshift(cleaned);
    }
  });

  // Remove any phone that later turned out to be tagged as fax
  const filteredPhones = phones.filter((p) => !faxDigits.has(normalizePhoneKey(p)));

  return {
    phones: filteredPhones.slice(0, 10),
    faxExcluded: faxExcluded.slice(0, 6),
  };
}

export function inferCountryFromPhone(phones: string[]): string {
  for (const p of phones) {
    const compact = p.replace(/\s+/g, "");
    for (const [re, country] of PHONE_COUNTRY_CODES) {
      if (re.test(compact)) return country;
    }
  }
  return "";
}

export function isVenueOnlyAddress(raw: string): boolean {
  if (!raw) return false;
  const venueHit = VENUE_NAME_PATTERNS.some((re) => re.test(raw));
  if (!venueHit) return false;
  // Treat as HQ only if explicitly prefixed with HQ/Registered/Corporate/Head Office
  if (/\b(registered\s+office|head\s+office|corporate\s+office|headquarters|hq)\b/i.test(raw)) {
    return false;
  }
  return true;
}

export function sanitizeAddress(raw: string): string {
  // Reject person + title/phone lines BEFORE stripping embedded phones
  const prePhoneStrip = raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (
    /(?:^(?:mr\.?|mrs\.?|ms\.?|dr\.?)\s+[A-Z][a-z]+|\b(?:vice\s+president|manager|director|head\s+of|coordinator)\b).*(?:\b(?:mob|mobile|tel|phone|ph)\b\s*[:.]?\s*\+?\d|\+\d[\d\s-]{8,})/i.test(
      prePhoneStrip
    ) ||
    /^[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2},\s*[A-Za-z\s]+?\b(?:mob|mobile|tel|phone)\s*[:.]/i.test(prePhoneStrip)
  ) {
    return "";
  }
  // Strip leading labels (Location, Address, Contact, Head Office), cut at inline phone/email/map markers & second-office blocks
  const cleaned = raw
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^(?:(?:location|address|contact|head\s+office|registered\s+office|corporate\s+office|branch\s+office)\s*[:\-–—]?\s*)+/i, "")
    .split(/\s+(?:(?:t|tel|telephone|phone|ph|mobile|mob|e|e-?mail|call)\b\s*[:\-]|view\s+on\s+map\b|\bcall\s+\+\d|\bemail\s+join\b|\bjoin\s+our\s+commun\w*|\bsubscribe\b|\bnewsletter\b|\bfollow\s+us\b|(?:india|branch|regional|secondary|local|uk|us|usa|singapore|dubai|uae|europe|asia)\s+office\b)/i)[0]
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, " ")
    .replace(/\+?\d[\d\s()-]{8,}\d/g, (match) => {
      // Keep 5-6 digit postal codes; strip embedded phone numbers (>= 9 digits)
      return match.replace(/\D/g, "").length >= 9 ? " " : match;
    })
    .replace(/\s+[A-Z][A-Za-z\s]{1,25}\b(?:India|UK|USA|UAE|Singapore|Dubai)\s+[A-Z]-?\d+.*$/i, "")
    .replace(/\s+/g, " ")
    .replace(/^[,:;\s-]+|[,:;\s-]+$/g, "")
    .trim();
  if (!cleaned || cleaned.length < 10) return "";
  if (/\b(?:e-?mail|mobile|mob)\s*[:\-]/i.test(cleaned)) return "";
  // Reject navigation/skip-link/menu/supporting-association text masquerading as addresses
  if (
    /\b(?:skip\s+to\s+content|toggle\s+navigation|home\s+organi[sz]er|why\s+[A-Z][a-z]+|supporting\s+association|event\s+promot\w*|exhibitors?\s+supporting|focused\s+sector|navigation|dropdown\s+menu)\b/i.test(
      cleaned
    )
  ) {
    return "";
  }
  if (
    /[{}();=<>\[\]↗→•]{1,}|function\s*\(|var\s+\w+\s*=|return\s+(false|true)|emailfld|indexof|document\.|window\.|cookies|captcha|all rights reserved|subscribe|privacy policy|phone number \(optional\)|book a live walkthrough|online registration & abstract|get directions|schedule pick a time|quick links|opening hours|contact person|exhibitor feedback|photo gallery|video gallery|copyright\s*©/i.test(
      cleaned
    )
  ) {
    return "";
  }
  // Reject form text ("Message Submit", "Primary Sector", "Register Now", etc.), Mail to us, event date/venue text & news sentences
  if (
    /\b(message\s+submit|submit\s+message|first\s+name|last\s+name|your\s+message|full\s+name|phone\s+number|email\s+address|privacy\s+consent|subscribe\s+now|read\s+more|published\s+on|posted\s+on|breaking\s+news|press\s+release|according\s+to|reported\s+that|announced\s+today|has\s+announced|have\s+announced|was\s+launched|is\s+pleased\s+to|mail\s+to\s+us|register\s+now|primary\s+sector|select\s+your\s+sector|company\s*\/\s*organization|organization\s+type|job\s+title|work\s+email|\bmobile\b)\b/i.test(
      cleaned
    )
  ) {
    return "";
  }
  // Reject event date + venue lines masquerading as HQ addresses (unless labeled HQ/Registered/Head Office)
  if (
    !/\b(registered\s+office|head\s+office|corporate\s+office|headquarters|\bhq\b)\b/i.test(cleaned) &&
    /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+20\d{2}\b/i.test(cleaned)
  ) {
    return "";
  }
  // Reject ASCII & Unicode breadcrumbs (>, ›, », |) followed by Home/Contact/About/form text
  if (
    /(?:\bhome\b\s*[>›»|\/]|\b[>›»|]\s*(?:contact|home|about)\b|\b(?:fill\s+out\s+the\s+form|send\s+us\s+a\s+message|leave\s+a\s+message|enter\s+your\s+(?:name|email|message)|choose\s+a\s+topic|please\s+fill|submit\s+your\s+query)\b)/i.test(
      cleaned
    )
  ) {
    return "";
  }
  // Reject person + title/phone lines (with or without Mr./Ms./Dr.)
  if (
    /(?:^(?:mr\.?|mrs\.?|ms\.?|dr\.?)\s+[A-Z][a-z]+|\b(?:vice\s+president|manager|director|head\s+of|coordinator)\b).*(?:\b(?:mob|mobile|tel|phone|ph)\b\s*[:.]?\s*\+?\d|\+\d[\d\s-]{8,})/i.test(
      cleaned
    ) ||
    /^[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2},\s*[A-Za-z\s]+?\b(?:mob|mobile|tel|phone)\s*[:.]/i.test(cleaned)
  ) {
    return "";
  }
  if (/^secretariat\s*[:\-]?\s*.{0,16}$/i.test(cleaned)) {
    return "";
  }
  // Reject mixed multi-country or multi-office-city strings lacking an explicit HQ label
  const hasExplicitHq = /\b(registered\s+office|head\s+office|corporate\s+office|headquarters|\bhq\b)\b/i.test(cleaned);
  if (!hasExplicitHq) {
    const matchedCountries = new Set<string>();
    const matchedCities = new Set<string>();
    for (const h of LOCATION_HINTS) {
      if (h.pattern.test(cleaned)) {
        matchedCountries.add(h.country);
        if (h.city) matchedCities.add(h.city);
      }
    }
    if (matchedCountries.size >= 2 || matchedCities.size >= 3) {
      return "";
    }
  }
  const hasAddressSignal =
    /\b(\d{5,6}|floor|road|rd\.?|street|st\.?|marg|sector|plot|tower|plaza|complex|house|building|suite|avenue|ave\.?|nagar|phase|block|bhawan|bldg|lane|highway|hwy|park|estate|layout|enclave)\b/i.test(
      cleaned
    );
  if (!hasAddressSignal) return "";
  return cleaned.slice(0, 160);
}

export function extractLocationHints(text: string): {
  city: string;
  state: string;
  country: string;
  address: string;
} {
  let city = "";
  let state = "";
  let country = "";
  let address = "";

  // Pick the EARLIEST-occurring location hint in text (not first array order!)
  let bestIdx = Number.POSITIVE_INFINITY;
  for (const hint of LOCATION_HINTS) {
    const m = hint.pattern.exec(text);
    if (m && m.index < bestIdx) {
      bestIdx = m.index;
      city = hint.city || "";
      state = hint.state || "";
      country = hint.country;
    }
  }

  if (!country) {
    let bestCIdx = Number.POSITIVE_INFINITY;
    for (const c of COUNTRY_HINTS) {
      const re = new RegExp(`\\b${c.replace(/\s+/g, "\\s+")}\\b`, "i");
      const m = re.exec(text);
      if (m && m.index < bestCIdx) {
        bestCIdx = m.index;
        country = c === "United States" ? "USA" : c === "United Kingdom" ? "UK" : c === "United Arab Emirates" ? "UAE" : c;
      }
    }
  }

  const addressMatch = text.match(
    /(?:registered\s+office|head\s+office|corporate\s+office|office\s+address|address|office|headquarters)[:\s-]*([^\n|]{12,160})/i
  );
  if (addressMatch && addressMatch[1]) {
    address = sanitizeAddress(
      addressMatch[1].split(/\s+(?:branch|regional|secondary|\w+\s+office)\s*[:\-]/i)[0] || addressMatch[1]
    );
  }

  return { city, state, country, address };
}

function extractYearFromText(text: string): number | undefined {
  const matches = text.match(/\b(199\d|20[0-3]\d)\b/g);
  if (!matches || matches.length === 0) return undefined;
  return Math.max(...matches.map(Number));
}

export function extractAddressCandidates(
  text: string,
  source: ContactSource,
  fallbackYear?: number
): AddressCandidate[] {
  const candidates: AddressCandidate[] = [];
  const labelRe =
    /(?:registered\s+office|head\s+office|corporate\s+office|secretariat|office\s+address|address|office|headquarters|venue|location)[:\s-]+([^\n|•]{12,170})/gi;
  let m: RegExpExecArray | null;
  while ((m = labelRe.exec(text)) !== null) {
    const label = m[0].slice(0, m[0].indexOf(m[1]));
    const trimmedVal = m[1].split(/\s+(?:(?:get\s+in\s+touch|tel|phone|mobile|fax|email)\s*[:\-]|(?:[a-z]+\s+)?(?:branch|regional|secondary)\s+office\s*[:\-]|[A-Z][a-z]+\s+Office\s*[:\-])/i)[0] || m[1];
    const rawAddr = sanitizeAddress(trimmedVal);
    if (!rawAddr) continue;
    const loc = extractLocationHints(rawAddr);
    const isVenue = /venue|location/i.test(label) || isVenueOnlyAddress(rawAddr);
    const isBranchLabel = /\b(branch|regional|trade\s+fair\s+department|event\s+secretariat)\b/i.test(label);
    const isHqLabel = !isBranchLabel && /\b(registered\s+office|head\s+office|corporate\s+office|headquarters|\bhq\b)\b/i.test(label);
    const year = extractYearFromText(m[0]) ?? fallbackYear;
    candidates.push({
      address: rawAddr,
      city: loc.city,
      state: loc.state,
      country: loc.country,
      source,
      year,
      isVenue,
      isHqLabel,
      isBranchLabel,
    });
  }
  return candidates;
}

const LEGAL_ENTITY_CLEAN_RE =
  /^[©®™\s]+|^copyright\s*(?:20\d{2}\s*[-–—]?\s*)?|\(c\)\s*|^\d{4}\s*[-–—|•:]?\s*|all rights?\s+reserved.*$|privacy\s+policy.*$|terms\s*(&|and)?\s*conditions.*$|powered by.*$|designed by.*$|developed by.*$|website by.*$/gi;

const NAV_PREFIX_RE =
  /^(?:home|about(?:\s+us)?|contact(?:\s+us)?|menu|login|register|sign\s+in|connect\s+with\s+us|us\s+connect\s+with\s+us|upcoming\s+(?:exhibitions?|events?|shows?)|life\s+at\s+\S+|news|events?|gallery|blog|exhibitor\s+list|visitor\s+registration|quick\s+links|useful\s+links|organized\s+by|organised\s+by|one\s+of\s+the\s+leading\s+exhibition\s+compan(?:y|ies)|leading\s+exhibition\s+compan(?:y|ies))(?:\s+|[-–—:|•]+)\s*/i;

const NAV_FORBIDDEN_RE =
  /\b(?:home|about\s+us|contact\s+us|menu|login|register|exhibitor\s+list|connect\s+with\s+us)\b/i;

const BUILDING_SOCIETY_RE =
  /\b(?:co-?operative\s+housing\s+society|premises\s+(?:co-?op\.?\s*)?society|co-?op\.?\s+society|\bchs\b|building\s+society|apartment\s+owners)\b/i;

export function cleanLegalEntityName(raw: string): string {
  const preTrim = (raw || "").replace(/\s+/g, " ").trim();
  // Reject web-agency footer credit lines ("Design & Developed by ...", "Designed by ...")
  if (/^(?:design(?:ed)?\s*(?:&|and)\s*developed|developed\s*(?:&|and)\s*designed|crafted\s+by|built\s+by|maintained\s+by)\b/i.test(preTrim)) {
    return "";
  }
  if (
    /^(?:(?:all[- ]in[- ]one|best|top|leading|online|virtual|hybrid|cloud|b2b)\s+)*(?:event\s+management\s+software|management\s+software|event\s+software|event\s+platform|registration\s+(?:platform|software|system)|ticketing\s+(?:platform|software|system)|av\s+rental|audio[\s-]+visual\s+rental|exhibition\s+stand\s+builder|stall\s+design(?:\s+company)?|booth\s+fabrication|conference\s+software|virtual\s+events?\s+platform|event\s+tech(?:nology)?(?:\s+platform)?)$/i.test(
      preTrim
    )
  ) {
    return "";
  }
  let cleaned = preTrim
    .replace(LEGAL_ENTITY_CLEAN_RE, "")
    .replace(/^(?:(?:head|registered|corporate|branch)\s+office\s*[:\-–—]?\s*)+/i, "")
    .replace(/^(?:co-?|jointly\s+)?(?:organi[sz]ed|managed|presented|hosted)\s+by\s*[:\-–—]?\s*/i, "")
    .replace(/^team\s+(?=[A-Z][A-Za-z0-9&.'\s-]{2,})/i, "")
    .replace(/\s+(?:since|est\.?|established)\s+\d{4}\b.*$/i, "")
    .replace(/\s*\|\s*.*$/, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s.,|•–—:-]+/g, "")
    .trim();

  // Strip repeated nav prefixes (e.g. "Home About Us Upcoming Exhibitions Life at X News ACME Pvt Ltd")
  for (let i = 0; i < 6; i++) {
    const next = cleaned.replace(NAV_PREFIX_RE, "").trim();
    if (next === cleaned) break;
    cleaned = next;
  }

  // Strip leading lone country/generic word prefix before an entity (e.g. "INDIA Acme Media Concepts Pvt Ltd")
  cleaned = cleaned.replace(/^(?:INDIA|ASIA|GLOBAL|US)\s+(?=[A-Z][a-z])/, "").trim();
  // Strip repeated copyright marker left mid-string (e.g. "Us ... Copyright 2022 - Entity Ltd")
  const afterCopy = cleaned.match(/copyright\s*(?:20\d{2}\s*)?[-–—:]\s*(.+)$/i);
  if (afterCopy && afterCopy[1]) cleaned = afterCopy[1].trim();
  // Strip leading uppercase group prefix duplicated immediately after ("ACME GROUP Acme Trade Fair Ltd")
  const dupGroup = cleaned.match(/^([A-Z][A-Z0-9&]{2,18})\s+(?:GROUP|HOLDINGS?)\s+([A-Z][A-Za-z0-9&.'\s-]{5,})$/);
  if (dupGroup && dupGroup[2].toLowerCase().includes(dupGroup[1].toLowerCase().slice(0, 4))) {
    cleaned = dupGroup[2].trim();
  }
  // If an explicit "Pvt Ltd / Ltd / LLP / Inc / GmbH" appears after noise words like "Company", take the entity phrase
  const afterNoise = cleaned.match(/\b(?:leading|premier|largest|organized|organised|compan(?:y|ies)|agency|organizers?|organisers?)\s+([A-Z][A-Za-z0-9&.'\s-]{2,55}\s+(?:Pvt\.?\s*Ltd\.?|Private\s+Limited|Ltd\.?|Limited|LLP|Inc\.?|GmbH))$/i);
  if (afterNoise && afterNoise[1]) {
    cleaned = afterNoise[1].trim();
  }

  // Trim trailing location prose after legal suffix (e.g. "Beta Expos Pvt. Ltd. in Mumbai" -> "Beta Expos Pvt. Ltd.")
  cleaned = cleaned.replace(
    /(\b(?:Pvt\.?\s*Ltd\.?|Private\s+Limited|Ltd\.?|Limited|LLP|Inc\.?|GmbH|PLC))\s+(?:in|at|from|on|during)\s+[A-Z][A-Za-z\s,&.-]{2,}$/i,
    "$1"
  );

  // Strip leading navigation/imperative/sentence prefixes (Explore, Discover, At, Our Businesses, Our Companies)
  const navImperativeRe = /^(?:(?:explore|discover|our\s+businesses|our\s+companies)\s+)+/i;
  const hadNavImperative = navImperativeRe.test(cleaned);
  cleaned = cleaned
    .replace(navImperativeRe, "")
    .replace(/^(?:at|by|from|for|to|of|with|in|on|via)\s+(?=[A-Z])/i, "")
    .trim();

  // Strip repeated short tagline phrases ending in periods before a legal entity
  // (e.g. "Exhibitions. Connections. Opportunities. Alpha Expos Pvt. Ltd." -> "Alpha Expos Pvt. Ltd.")
  const taglinePrefixMatch = cleaned.match(
    /^(?:[A-Z][A-Za-z0-9&-]{2,20}\.\s+){2,}([A-Z][A-Za-z0-9&.'\s-]{2,55}\s+(?:Pvt\.?\s*Ltd\.?|Private\s+Limited|Ltd\.?|Limited|LLP|Inc\.?|LLC|GmbH|PLC|Corp\.?))$/
  );
  if (taglinePrefixMatch && taglinePrefixMatch[1]) {
    cleaned = taglinePrefixMatch[1].trim();
  }

  // Strip leading generic heading/tagline prefixes before a proper legal entity name
  cleaned = cleaned
    .replace(
      /^(?:focused\s+exhibitions?\s+(?:and|&)\s+trade\s+shows?|exhibitions?\s+(?:and|&)\s+trade\s+shows?|upcoming\s+exhibitions?\s+(?:and|&)\s+events?|leading\s+b2b\s+exhibitions?)\s+(?=[A-Z])/i,
      ""
    )
    .trim();

  // Strip trailing honorifics / title fragments and dangling single-letter initials
  for (let i = 0; i < 2; i++) {
    const next = cleaned
      .replace(/[\s,–—-]+(?:Dr|Mr|Mrs|Ms|Shri|Smt|Hon|Prof)\.?$/i, "")
      .replace(/(?<!\b(?:Block|Phase|Sector|Zone|Division|Unit|Class|Grade|Group|Team|Studio))\s+[A-Z]\.?$/, "")
      .trim();
    if (next === cleaned) break;
    cleaned = next;
  }

  cleaned = cleaned
    .replace(/^[\s.,|•–—:-]+/g, "")
    .replace(/[\s,|•–—:-]+$/g, "")
    .replace(/(?<!\b(?:Pvt|Ltd|Inc|Co|Corp|No))\.+$/i, "")
    .trim();

  // Strip leading country prefix concatenated before a clean entity (e.g. "Germany Alpha Services GmbH" -> "Alpha Services GmbH")
  // Preserve genuine institutional/expo/venue names starting with a country (e.g. "India Exposition Mart Limited").
  const COUNTRY_ENTITY_KEEP_RE =
    /^(?:Germany|Singapore|India|Malaysia|Dubai|UAE|France|Netherlands|Australia|Japan|UK|USA)\s+(?:Exposition|Exhibition|Exhibitions|Trade|International|Tourism|Chamber|Council|Federation|Association|Institute|Foundation|World|Board|Authority|Ministry|Department|Mart|Centre|Center|Fair|Fairs|Expo|Expos|National|Global|Royal|Central|Federal|State)\b/i;
  if (!COUNTRY_ENTITY_KEEP_RE.test(cleaned)) {
    cleaned = cleaned.replace(
      /^(?:Germany|Singapore|India|Malaysia|Dubai|UAE|France|Netherlands|Australia|Japan|UK|USA)\s+(?=[A-Z][A-Za-z0-9&.'-]{2,})/i,
      ""
    ).trim();
  }

  if (!cleaned || cleaned.length < 2 || cleaned.length > 90) return "";
  // Reject registrar entities, tagline fragments, and long client/partner concatenations (>8 words or >80 chars unless legal/assoc/govt entity)
  if (/\b(?:godaddy|sedo|afternic|hugedomains|namecheap|porkbun|dynadot|bodis|dan\.com|domain\s+broker)\b/i.test(cleaned)) {
    return "";
  }
  if (/^(?:trusted|leading|premier|global|india['’]?s\s+leading)\s+(?:name|brand|leader|partner|organizer|organiser|platform)\b/i.test(cleaned)) {
    return "";
  }
  const hasEntitySuffix = /\b(?:pvt\.?\s*ltd\.?|private\s+limited|ltd\.?|limited|llp|inc\.?|llc|gmbh|plc|association|society|federation|chamber|council|ministry|department|foundation|institute)\b/i.test(cleaned);
  // If a nav-imperative prefix (Explore/Discover/Our Businesses/Our Companies) was stripped, reject generic non-entity remainders
  if (
    hadNavImperative &&
    !hasEntitySuffix &&
    /\b(?:division|divisions|business|businesses|companies|group|services|solutions|team|portfolio|overview|products|industries|sectors)$/i.test(cleaned)
  ) {
    return "";
  }
  if ((cleaned.split(/\s+/).length > 8 || cleaned.length > 80) && !hasEntitySuffix) {
    return "";
  }
  // Reject names shorter than 4 chars unless uppercase acronym (2-4 chars handled in finalizer with expansion check)
  if (cleaned.length < 4 && !/^[A-Z]{2,3}$/.test(cleaned)) return "";
  // Reject single lowercase fragment words or clipped lowercase starts
  if (/^[a-z]+$/.test(cleaned) || /^[a-z]{2,}\s+/.test(cleaned)) return "";
  // Reject testimonial / speaker / person-name (incl. Al-Last, McLast, O'Last) + spaced hyphen + unrelated org
  const spacedHyphenParts = cleaned.split(/\s+[-–—]\s+/);
  if (spacedHyphenParts.length === 2) {
    const leftName = spacedHyphenParts[0].trim();
    const rightOrg = spacedHyphenParts[1].trim();
    const looksLikePersonName = /^[A-Z][a-z]+(?:\s+(?:Al-|El-|Mc|Mac|O'|D'|De\s+|Van\s+|Von\s+)?[A-Za-z][A-Za-z'-]+){1,2}$/.test(leftName);
    const rightIsUnrelatedOrg =
      /\b(association|hospital|university|institute|college|school|foundation|society|clinic|heart|medical\s+center|bank)\b/i.test(rightOrg) ||
      !/\b(pvt|ltd|limited|llp|inc|llc|gmbh|plc|events?|exhibitions?|expo|trade\s+fair)\b/i.test(rightOrg);
    if (looksLikePersonName && rightIsUnrelatedOrg) {
      return "";
    }
  }
  if (/\b(?:speaker|testimonial|chief\s+guest)\b/i.test(cleaned)) return "";
  // Reject region/country list + contact / sales office / representative office / distributor
  if (
    /(?:[A-Z][a-z]+\s*[-–—,&]\s*){2,}[A-Z][a-z]+.*\b(?:contact|sales\s+office|representative\s+office|distributor)\b/i.test(
      cleaned
    ) ||
    /\b(?:switzerland|germany|holland|netherlands|france|italy|spain|uk|usa|india|singapore|malaysia|dubai|uae|china|japan)\b.*\b(?:contact|sales\s+office|representative\s+office|distributor)\b/i.test(
      cleaned
    )
  ) {
    return "";
  }
  // Reject repeated partner/role-label sequences (e.g. "Partner Outdoor Partner Media Partner Supporting Association")
  const partnerLabelHits = cleaned.match(/\b(?:partner|supporting\s+association|official\s+partner|media\s+partner|outdoor\s+partner)\b/gi);
  if (partnerLabelHits && partnerLabelHits.length >= 2) return "";
  if (/^(?:media|outdoor|official|knowledge|supporting|associate|strategic|event|travel|hospitality|ticketing|logistics)\s+partner$/i.test(cleaned)) {
    return "";
  }
  // Reject navigation imperatives & biography sentence fragments
  if (/^(?:explore|discover|our\s+businesses|our\s+companies|view(?:\s+all|\s+more)?)\b/i.test(cleaned)) return "";
  if (/^(?:her|his|he|she)\s+/i.test(cleaned)) return "";
  if (/\b(?:tenure\s+as|director\s+at|worked\s+as|previously\s+served\s+as|served\s+as\s+director)\b/i.test(cleaned)) return "";
  // Reject generic service-heading organizer strings
  if (
    /^(?:association|congress|conference|exhibition|event|meeting|travel|hospitality)\s+management(?:\s+(?:society|services|company|agency|group))?$/i.test(
      cleaned
    )
  ) {
    return "";
  }
  // Reject ticketing / registration / booking / travel / hotel / payment partner labels (including glued *Tickets)
  if (
    /\b(?:ticketing\s+partner|registration\s+partner|booking\s+partner|travel\s+partner|hotel\s+partner|payment\s+partner|official\s+tickets?)\b/i.test(
      cleaned
    ) ||
    /(?:^|\b|[a-z])tickets?$/i.test(cleaned)
  ) {
    return "";
  }
  // Reject book/author/recommended/conference-heading concatenations
  if (
    /\b(?:recommended\s+by|book\s+recommended|conference\s*(?:&|and)\s*exposition\s+book|\bauthor\b|\bbook\b)\b/i.test(
      cleaned
    ) ||
    (/\b(?:recommended|past|partnered|advisory|videos|clients|feedback)\b/i.test(cleaned) &&
      /\b(?:by|council|events?|book|conference|exposition|show|expo|summit)\b/i.test(cleaned))
  ) {
    return "";
  }
  if (NAV_FORBIDDEN_RE.test(cleaned)) return "";
  if (BUILDING_SOCIETY_RE.test(cleaned)) return "";
  // Reject sentence/bio fragments containing verbs or committee/chamber bio phrases
  if (
    /\b(spearheaded|headquartered|founded\s+(?:in|by)|led\s+by|member\s+of|committee|chamber\s+bio|established\s+in|known\s+for|dedicated\s+to|committed\s+to|strives\s+to|aims\s+to|we\s+are|our\s+mission|in\s+order\s+to|based\s+in|located\s+in|operating\s+in|serves\s+as|acts\s+as)\b/i.test(
      cleaned
    )
  ) {
    return "";
  }
  // Reject navigation/heading concatenations containing >= 3 nav tokens or repeated Solutions / training-nav phrases
  const navTokenMatches = cleaned.match(
    /\b(overview|our\s+team|our\s+journey|services|videos|our\s+clients|feedback|books|marketing|mailshots|newsletter|sponsorship|articles|social\s+media|alliances|home|about|contact|gallery|careers?|events?|blog|news|press|media|downloads?|resources?|faq|privacy|terms|meetings?|solutions?|advisory\s+council|past\s+partnered|more\s+training)\b/gi
  );
  if (navTokenMatches && new Set(navTokenMatches.map((t) => t.toLowerCase())).size >= 3) {
    return "";
  }
  const solutionHits = cleaned.match(/\bsolutions?\b/gi);
  if (
    (solutionHits && solutionHits.length >= 2) ||
    /\b(virtual\s+meeting\s+solutions|meeting\s+marketing\s+solutions|more\s+training|past\s+partnered\s+events|advisory\s+council|focused\s+exhibitions\s+and\s+trade\s+shows)\b/i.test(
      cleaned
    )
  ) {
    return "";
  }
  // Reject form labels, dropdown text, GF500/MNC/PLC lists, generic product descriptors, dept function suffixes, and truncated generic legal names
  if (
    /\b(company\s+type|select\s+(?:a|an|one|option|country|city|type|category)|choose\s+(?:an?\s+)?option|gf\s*500|\bmnc\b|please\s+select|dropdown|submit\s+form|all\s+categories|sort\s+by|filter\s+by)\b/i.test(
      cleaned
    ) ||
    /(?:^|\s)(?:plc|mnc|llc|sme)\s*[,\/|]\s*(?:plc|mnc|llc|sme)/i.test(cleaned) ||
    /^(?:(?:all[- ]in[- ]one|best|top|leading|online|virtual|hybrid|cloud|b2b)\s+)*(?:event\s+management\s+software|event\s+software|event\s+platform|registration\s+(?:platform|software|system)|ticketing\s+(?:platform|software|system)|av\s+rental|audio[\s-]+visual\s+rental|exhibition\s+stand\s+builder|stall\s+design(?:\s+company)?|booth\s+fabrication|conference\s+software|virtual\s+events?\s+platform|event\s+tech(?:nology)?(?:\s+platform)?)$/i.test(
      cleaned
    ) ||
    /\b(accreditations?|licensing|permits?|helpdesk|customer\s+support|technical\s+support|support\s+team|ticketing\s+support)\s*$/i.test(
      cleaned
    ) ||
    /^(?:pharmaceuticals?|technologies|technology|industries|solutions?|services?|systems?|holdings?|enterprises?|ventures?|concepts?|productions?|communications?|trading|exports?|imports?|logistics|consultants?|consulting|marketing|digital|media|global|international|group|corporation|company)\s+(?:pvt\.?\s*ltd\.?|private\s+limited|ltd\.?|limited|llp|inc\.?|plc|gmbh|corp\.?)$/i.test(
      cleaned
    )
  ) {
    return "";
  }
  if (/^(gmail|yahoo|outlook|hotmail|home|welcome|index|official website|your website)$/i.test(cleaned)) {
    return "";
  }
  if (/[{};=<>]|function\s*\(|indexof|charat|return\s+|trademark|\w+\s*\([^)]*[;'"=]/i.test(cleaned)) return "";
  return cleaned;
}

const ORG_CAPTURE_STOP_PREFIX_RE =
  /^(?:our|the|your|this|that|these|those|all|any|some|each|every|exhibitors?|visitors?|delegates?|sponsors?|partners?|attendees?|buyers?|sellers?|leading|premier|largest|top|best|industry|world|global|national|international|regional|local|new|next|first|upcoming|annual|monthly|biennial|a|an|in|on|at|for|to|of|by|with|from|as)\b/i;

function isValidCapturedOrganizerStart(raw: string): boolean {
  const trimmed = (raw || "").replace(/^[\s:–—-]+/, "").trim();
  if (!trimmed || trimmed.length < 2) return false;
  // Must start with an uppercase ASCII letter or known acronym (never lowercase descriptive phrases!)
  if (!/^[A-Z]/.test(trimmed)) return false;
  if (ORG_CAPTURE_STOP_PREFIX_RE.test(trimmed)) return false;
  return true;
}

export function extractOrganizerBlocks(text: string): {
  explicitOrganizer: string;
  explicitRaw: string;
  coOrganizers: string[];
  legalEntities: string[];
} {
  let explicitOrganizer = "";
  let explicitRaw = "";
  const coOrganizers: string[] = [];
  const legalEntities: string[] = [];

  const orgPatterns = [
    /(?<!\bco-|\bco\s|\bjointly\s+)(?:organi[sz]ed\s+by|managed\s+by|presented\s+by|hosted\s+by|brought\s+to\s+you\s+by|a\s+flagship\s+(?:event|expo|show)\s+of)\s*[:\-–—]?\s*([A-Za-z][A-Za-z0-9&.,'’\s()\/-]{2,140}?)(?=\s*(?:\||•|,\s*(?:supported|powered|all\s+rights|©|address|tel|phone|email|fax|at\s+)|$|\n)|(?<!\b(?:Pvt|Ltd|Inc|Co|Corp|No|St|Dr|Mr|Ms))\.(?=\s|$))/gi,
  ];
  const pushCo = (raw: string) => {
    if (!isValidCapturedOrganizerStart(raw)) return;
    const cleaned = cleanLegalEntityName(raw);
    if (
      cleaned &&
      cleaned.length >= 2 &&
      cleaned.toLowerCase() !== explicitOrganizer.toLowerCase() &&
      !coOrganizers.some((c) => c.toLowerCase() === cleaned.toLowerCase())
    ) {
      coOrganizers.push(cleaned);
    }
  };
  const splitJointEntities = (rawGroup: string, isJointClause = false): string[] => {
    const byAssoc = rawGroup.split(/\s+in\s+association\s+with\s+|,\s*(?=[A-Z])/i);
    const out: string[] = [];
    for (const chunk of byAssoc) {
      const andParts = chunk.split(/\s+and\s+/i);
      if (andParts.length > 1) {
        const leftLooksComplete =
          isJointClause ||
          /\b(?:Pvt\.?|Ltd\.?|Limited|LLP|Inc\.?|GmbH|Council|Association|Federation|Confederation|Chamber|Institute|Forum|Foundation|Society|Trust|Group|Markets|Corp\.?|[A-Z]{2,8})$/.test(
            andParts[0].trim()
          );
        const rightIsSuffixOnly = /^(?:Events?|Trade|Services|Exhibitions?|Conferences?|Media|Communications?|Pvt\.?|Ltd\.?|Limited|LLP|Inc\.?)\b/i.test(
          andParts[1].trim()
        );
        if (leftLooksComplete && !rightIsSuffixOnly) {
          out.push(...andParts.map((s) => s.trim()).filter((s) => s.length >= 2));
          continue;
        }
      }
      if (chunk.trim().length >= 2) out.push(chunk.trim());
    }
    return out;
  };
  for (const re of orgPatterns) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const candidate = match[1];
      if (!candidate || !isValidCapturedOrganizerStart(candidate)) continue;
      const parts = splitJointEntities(candidate, false);
      if (parts.length > 0 && isValidCapturedOrganizerStart(parts[0])) {
        const primary = cleanLegalEntityName(parts[0]);
        if (primary) {
          explicitRaw = match[0].trim().slice(0, 140);
          explicitOrganizer = primary;
          for (const extra of parts.slice(1)) pushCo(extra);
          break;
        }
      }
    }
    if (explicitOrganizer) break;
  }

  const coRe =
    /(?:co-?organi[sz]ed\s+by|jointly\s+organi[sz]ed\s+by|in\s+association\s+with)\s*[:\-–—]?\s*([A-Za-z][A-Za-z0-9&.,'’\s()\/-]{2,140}?)(?=\s*(?:\||•|©|$|\n)|(?<!\b(?:Pvt|Ltd|Inc|Co|Corp|No|St|Dr|Mr|Ms))\.(?=\s|$))/gi;
  let coMatch: RegExpExecArray | null;
  while ((coMatch = coRe.exec(text)) !== null) {
    if (!coMatch[1] || !isValidCapturedOrganizerStart(coMatch[1])) continue;
    const isJoint = /jointly|co-?organi/i.test(coMatch[0]);
    const parts = splitJointEntities(coMatch[1], isJoint);
    if (!explicitOrganizer && parts.length > 1 && isValidCapturedOrganizerStart(parts[0])) {
      const cleanedFirst = cleanLegalEntityName(parts[0]);
      if (cleanedFirst) {
        explicitOrganizer = cleanedFirst;
        explicitRaw = coMatch[0].trim().slice(0, 140);
        for (const extra of parts.slice(1)) pushCo(extra);
        break;
      }
    } else {
      for (const part of parts) pushCo(part);
    }
  }

  const legalRe =
    /\b([A-Z][A-Za-z0-9&.'’\s-]{2,70}\s+(?:Pvt\.?\s*Ltd\.?|Private\s+Limited|Ltd\.?|Limited|LLP|Inc\.?|GmbH|PLC|Association|Council|Federation|Confederation|Foundation|Forum|Society|Chamber))\b/g;
  let lm: RegExpExecArray | null;
  while ((lm = legalRe.exec(text)) !== null) {
    const entity = cleanLegalEntityName(lm[1]);
    if (entity && !legalEntities.some((e) => e.toLowerCase() === entity.toLowerCase())) {
      legalEntities.push(entity);
    }
    if (legalEntities.length >= 6) break;
  }

  return { explicitOrganizer, explicitRaw, coOrganizers, legalEntities };
}

function detectSiteState(
  httpStatus: number | null,
  title: string,
  bodyText: string
): ScrapeResult["siteState"] {
  if (httpStatus === 403 || httpStatus === 401 || httpStatus === 429) {
    return "blocked";
  }
  if (httpStatus && httpStatus >= 500) {
    return "server_error";
  }
  if (httpStatus === 404 || httpStatus === 410) {
    return "dead";
  }

  const sample = `${title}\n${bodyText.slice(0, 2200)}`;
  if (FOR_SALE_PATTERNS.some((re) => re.test(sample))) return "for_sale";
  if (PARKED_PATTERNS.some((re) => re.test(sample))) return "parked";
  if (bodyText.length < 350 && PLACEHOLDER_PATTERNS.some((re) => re.test(sample))) {
    return "placeholder";
  }
  if (
    /just a moment|attention required|cloudflare\s+ray\s+id|sorry,\s+you\s+have\s+been\s+blocked|error\s+(?:520|521|522|523|524|1020)|web\s+server\s+is\s+returning\s+an\s+unknown\s+error|cloudflare|verify you are human|access denied|robot check/i.test(
      `${title} ${bodyText.slice(0, 900)}`
    ) &&
    bodyText.length < 2200
  ) {
    return "blocked";
  }

  return "ok";
}

function cleanText(raw: string): string {
  return raw
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const MAX_HOME_INITIAL_BYTES = 350_000;
const MAX_HTML_BYTES = 1_500_000;
const MAX_SUBPAGE_BYTES = 280_000;

function hasEnoughEarlyHtml(html: string): boolean {
  if (/<\/html>/i.test(html)) return true;
  if (html.length < MAX_HOME_INITIAL_BYTES) return false;
  const hasFooter = /<footer\b|class=["'][^"']*footer/i.test(html);
  const hasBodyText = html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").trim().length > 1200;
  const hasContact = /@|mailto:|organi[sz]ed\s+by|copyright|©/i.test(html);
  return hasFooter && hasBodyText && hasContact;
}

async function readStreamCapped(
  res: Response,
  maxBytes: number,
  adaptive = false
): Promise<{ html: string; bytesRead: number }> {
  if (!res.body) {
    const txt = await res.text();
    const html = txt.length > maxBytes ? txt.slice(0, maxBytes) : txt;
    return { html, bytesRead: Buffer.byteLength(html, "utf8") };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let bytesRead = 0;
  let result = "";
  let nextCheckAt = MAX_HOME_INITIAL_BYTES;
  try {
    while (bytesRead < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - bytesRead;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      bytesRead += chunk.byteLength;
      result += decoder.decode(chunk, { stream: true });
      if (adaptive && bytesRead >= nextCheckAt) {
        if (hasEnoughEarlyHtml(result)) break;
        nextCheckAt += 250_000;
      }
    }
    result += decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
  return { html: result, bytesRead };
}

const MAX_REDIRECT_HOPS = 5;

async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  options: {
    maxBytes?: number;
    adaptive?: boolean;
    allowXml?: boolean;
    signal?: AbortSignal;
    userAgent?: string;
    acceptLanguage?: string;
  } = {}
): Promise<{ status: number; finalUrl: string; html: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  let currentUrl = url;
  const cap = options.maxBytes ?? MAX_SUBPAGE_BYTES;
  const agents: Agent[] = [];

  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      signal.throwIfAborted();
      const dnsStarted = performance.now();
      const pinned = await resolveSafePublicUrl(currentUrl).finally(() => addScrapeMeasurement("dnsMs", performance.now() - dnsStarted));
      signal.throwIfAborted();
      const agent = new Agent({
        connect: {
          lookup(hostname, lookupOptions, callback) {
            if (hostname.toLowerCase().replace(/\.$/, "") !== pinned.url.hostname.toLowerCase().replace(/\.$/, "")) {
              callback(new Error("Unexpected DNS hostname"), "", 4);
              return;
            }
            if (lookupOptions.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
            else callback(null, pinned.address, pinned.family);
          },
        },
      });
      agents.push(agent);

      recordScrapeRequest();
      const headersStarted = performance.now();
      const res = await undiciFetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal,
        dispatcher: agent,
        headers: {
          "User-Agent": options.userAgent || USER_AGENT,
          Accept: options.allowXml
            ? "application/xml,text/xml;q=0.9,*/*;q=0.5"
            : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": options.acceptLanguage || "en-US,en;q=0.9",
          "Cache-Control": "no-cache",
        },
      });

      addScrapeMeasurement("responseHeaderMs", performance.now() - headersStarted);
      if (res.status >= 300 && res.status < 400) {
        recordScrapeHttp(0, true);
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location) {
          return { status: res.status, finalUrl: currentUrl, html: "" };
        }
        if (hop === MAX_REDIRECT_HOPS) {
          throw new Error("Too many redirects");
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      const contentType = res.headers.get("content-type") || "";
      const isOkType = options.allowXml
        ? contentType.includes("xml") || contentType.includes("text/plain")
        : contentType.includes("text/html") || contentType.includes("application/xhtml");
      if (!isOkType) {
        recordScrapeHttp(0);
        await res.body?.cancel().catch(() => {});
        return { status: res.status, finalUrl: currentUrl, html: "" };
      }
      const downloadStarted = performance.now();
      const { html, bytesRead } = await readStreamCapped(res as unknown as Response, cap, Boolean(options.adaptive));
      addScrapeMeasurement("downloadMs", performance.now() - downloadStarted);
      recordScrapeHttp(bytesRead);
      return { status: res.status, finalUrl: currentUrl, html };
    }
    throw new Error("Too many redirects");
  } finally {
    clearTimeout(timer);
    await Promise.all(agents.map((agent) => agent.close().catch(() => {})));
  }
}

function parseJsonLd(
  $: cheerio.CheerioAPI,
  pageUrl: string
): {
  orgName: string;
  address: string;
  city: string;
  state: string;
  country: string;
  eventCity: string;
  eventState: string;
  eventCountry: string;
  venueName: string;
  emails: string[];
  phones: string[];
  upcomingEvents: UpcomingEventInfo[];
} {
  const out = {
    orgName: "",
    address: "",
    city: "",
    state: "",
    country: "",
    eventCity: "",
    eventState: "",
    eventCountry: "",
    venueName: "",
    emails: [] as string[],
    phones: [] as string[],
    upcomingEvents: [] as UpcomingEventInfo[],
  };
  const nowIso = new Date().toISOString().slice(0, 10);

  function visit(node: unknown) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    const obj = node as Record<string, unknown>;
    const rawType = obj["@type"];
    const types = Array.isArray(rawType) ? rawType.map(String) : rawType ? [String(rawType)] : [];

    // Organization / Corporation HQ evidence ONLY (never polluted by Event.location!)
    if (
      types.some((t) =>
        /organization|corporation|localbusiness|eventorganizer|association/i.test(t)
      )
    ) {
      if (!out.orgName && typeof obj.name === "string" && obj.name.trim().length <= 90) {
        out.orgName = obj.name.trim();
      }
      if (typeof obj.email === "string") {
        const em = cleanEmail(obj.email);
        if (em) out.emails.push(em);
      }
      if (typeof obj.telephone === "string") {
        const ph = cleanPhone(obj.telephone);
        if (ph) out.phones.push(ph);
      }
      const addr = obj.address as Record<string, unknown> | undefined;
      if (addr && typeof addr === "object") {
        if (!out.city && typeof addr.addressLocality === "string") out.city = addr.addressLocality.trim();
        if (!out.state && typeof addr.addressRegion === "string") out.state = addr.addressRegion.trim();
        if (!out.country && typeof addr.addressCountry === "string") out.country = addr.addressCountry.trim();
        else if (
          !out.country &&
          addr.addressCountry &&
          typeof (addr.addressCountry as Record<string, unknown>).name === "string"
        ) {
          out.country = String((addr.addressCountry as Record<string, unknown>).name).trim();
        }
        const parts = [
          addr.streetAddress,
          addr.addressLocality,
          addr.addressRegion,
          addr.postalCode,
        ]
          .filter((x) => typeof x === "string" && x.trim())
          .map((x) => String(x).trim());
        if (!out.address && parts.length >= 2) {
          out.address = parts.join(", ").slice(0, 160);
        }
      }
    }

    // Event venue stored SEPARATELY from Organization HQ!
    if (types.some((t) => /event/i.test(t) && !/organizer/i.test(t))) {
      const startDate = typeof obj.startDate === "string" ? obj.startDate.slice(0, 10) : "";
      const endDate = typeof obj.endDate === "string" ? obj.endDate.slice(0, 10) : "";
      const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 90) : "";
      const isFuture = !startDate || startDate >= nowIso;
      let locName = "";
      const loc = obj.location as Record<string, unknown> | undefined;
      if (loc && typeof loc === "object") {
        if (typeof loc.name === "string") locName = loc.name.trim();
        if (!out.venueName && locName) out.venueName = locName;
        const lAddr = loc.address as Record<string, unknown> | undefined;
        if (lAddr && typeof lAddr === "object") {
          if (!out.eventCity && typeof lAddr.addressLocality === "string") {
            out.eventCity = lAddr.addressLocality.trim();
          }
          if (!out.eventState && typeof lAddr.addressRegion === "string") {
            out.eventState = lAddr.addressRegion.trim();
          }
          if (!out.eventCountry && typeof lAddr.addressCountry === "string") {
            out.eventCountry = lAddr.addressCountry.trim();
          }
        }
        if (!out.eventCity && locName) {
          const vLoc = extractLocationHints(locName);
          if (vLoc.city) out.eventCity = vLoc.city;
          if (vLoc.state) out.eventState = vLoc.state;
          if (vLoc.country) out.eventCountry = vLoc.country;
        }
      }
      if (name && isFuture && out.upcomingEvents.length < 5) {
        out.upcomingEvents.push({
          name,
          startDate,
          endDate,
          location: locName || out.eventCity,
          url: typeof obj.url === "string" ? obj.url : pageUrl,
        });
      }
    }

    for (const val of Object.values(obj)) {
      if (val && typeof val === "object") visit(val);
    }
  }

  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).text().trim();
    if (!raw) return;
    try {
      visit(JSON.parse(raw));
    } catch {
      // skip malformed JSON-LD blocks
    }
  });

  return {
    ...out,
    emails: Array.from(new Set(out.emails)),
    phones: Array.from(new Set(out.phones)),
  };
}

export function discoverDepth2Links(
  $: cheerio.CheerioAPI,
  baseUrl: string,
  depth: CrawlDepth = 2
): {
  contact: string[];
  about: string[];
  privacy: string[];
  events: string[];
  portfolio: string[];
  external: string[];
} {
  const buckets = {
    contact: [] as string[],
    about: [] as string[],
    privacy: [] as string[],
    events: [] as string[],
    portfolio: [] as string[],
    external: [] as string[],
  };
  if (depth === 1) return buckets;

  const seen = new Set<string>();
  const seenExtDomains = new Set<string>();
  const baseRoot = getRootDomain(baseUrl);
  const socialSkip = /facebook\.com|instagram\.com|linkedin\.com|twitter\.com|x\.com|youtube\.com|wa\.me|whatsapp\.com|t\.me|google\.com|maps\.app|apple\.com|play\.google|pinterest|vimeo|tiktok/i;

  $("a[href]").each((_, el) => {
    const href = ($(el).attr("href") || "").trim();
    const label = cleanText($(el).text()).toLowerCase();
    if (!href || href.startsWith("#") || href.startsWith("mailto:") || href.startsWith("tel:") || href.startsWith("javascript:")) {
      return;
    }

    try {
      const resolved = new URL(href, baseUrl);
      if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return;
      const targetRoot = getRootDomain(resolved.hostname);
      resolved.hash = "";
      const key = resolved.toString().replace(/\/+$/, "");
      if (seen.has(key) || key === baseUrl.replace(/\/+$/, "")) return;

      if (targetRoot !== baseRoot) {
        if (
          depth === 3 &&
          !socialSkip.test(targetRoot) &&
          !seenExtDomains.has(targetRoot) &&
          (/expo|summit|event|show|fair|conf|exhibit|visit|register/i.test(href) ||
            /expo|summit|event|show|fair|conference|exhibition|edition/i.test(label))
        ) {
          seenExtDomains.add(targetRoot);
          seen.add(key);
          buckets.external.push(resolved.toString());
        }
        return;
      }

      if (/\b(?:careers?|jobs?|vacanc(?:y|ies)|recruitment)\b/i.test(resolved.pathname + " " + label)) return;
      if (/contact(-us)?|reach-us|get-in-touch/i.test(href) || /\bcontact(\s+us)?\b|\breach us\b/.test(label)) {
        seen.add(key);
        buckets.contact.push(resolved.toString());
      } else if (/about(-us)?|who-we-are|organi[sz]er/i.test(href) || /\babout(\s+us)?\b|\borgani[sz]er\b/.test(label)) {
        seen.add(key);
        buckets.about.push(resolved.toString());
      } else if (/privacy(-policy)?/i.test(href) || /\bprivacy(\s+policy)?\b/.test(label)) {
        seen.add(key);
        buckets.privacy.push(resolved.toString());
      } else if (/events?|exhibitors?|upcoming|calendar|shows?|editions?|expo/i.test(href) || eventEvidenceCue.test(label) || /registration|conferenc|summit|trade-fair|book-(?:a-|your-)?(?:stall|space|stand)/i.test(resolved.pathname)) {
        seen.add(key);
        buckets.events.push(resolved.toString());
      } else if (/portfolio|our-work|brands|subsidiar|division/i.test(href) || /\bportfolio\b|\bour shows\b|\bour brands\b|\bour events\b/.test(label)) {
        seen.add(key);
        buckets.portfolio.push(resolved.toString());
      }
    } catch {
      // ignore invalid URLs
    }
  });

  buckets.contact = buckets.contact.slice(0, 2);
  buckets.about = buckets.about.slice(0, 2);
  buckets.privacy = buckets.privacy.slice(0, 1);
  buckets.events = buckets.events.slice(0, 2);
  buckets.portfolio = buckets.portfolio.slice(0, 1);
  buckets.external = depth === 3 ? buckets.external.slice(0, 3) : [];
  return buckets;
}

export interface SubpageFixture {
  url: string;
  source: ContactSource;
  html: string;
}

function classifySubpageSource(url: string): ContactSource {
  if (/contact/i.test(url)) return "contact";
  if (/privacy/i.test(url)) return "privacy";
  if (/about|organi[sz]er/i.test(url)) return "about";
  return "homepage";
}

function rankAndCapEmails(
  emails: string[],
  emailSources: Record<string, ContactSource>,
  siteRoot: string,
  organizerName: string,
  max = 4
): string[] {
  const orgTokens = organizerName
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !/^(pvt|ltd|private|limited|llp|inc|plc|gmbh|group|events|india|global|the|and|gov|nic|com|org|net|edu|mail|email)$/.test(t));
  const unique = Array.from(new Set(emails.map((e) => e.toLowerCase())));
  const classifyDomain = (em: string) => {
    const dom = getRootDomain(em);
    const isFree = FREE_EMAIL_DOMAINS.has(dom) || UNRELATED_FREE_EMAIL_DOMAINS.has(dom);
    const isGovThirdParty = /(?:^|\.)(gov|nic)\.[a-z]{2}$/i.test(dom) && dom !== siteRoot;
    const matchesOrg = !isFree && orgTokens.some((t) => dom.includes(t));
    const matchesSite = !isFree && dom === siteRoot;
    const isLowPriority = LOW_PRIORITY_INBOX_RE.test(em);
    return { dom, isFree, isGovThirdParty, matchesOrg, matchesSite, isLowPriority };
  };

  // Rule 6: Drop utility inboxes (itsupport, privacy, webmaster, careers, hr, legal, dpo) whenever ANY non-utility email exists
  const nonUtilityEmails = unique.filter((em) => !classifyDomain(em).isLowPriority);
  let filtered = nonUtilityEmails.length > 0 ? nonUtilityEmails : unique;

  // Rule 3: If 3+ third-party .gov/.nic emails exist and NONE match site/org domain -> directory dump; drop them even if 1 non-gov email exists
  const anyMatchesSiteOrOrg = filtered.some((em) => {
    const d = classifyDomain(em);
    return !d.isFree && (d.matchesOrg || d.matchesSite);
  });
  const thirdPartyGovCount = filtered.filter((em) => classifyDomain(em).isGovThirdParty).length;
  if (!anyMatchesSiteOrOrg && thirdPartyGovCount >= 3) {
    filtered = filtered.filter((em) => !classifyDomain(em).isGovThirdParty);
    if (filtered.length === 0) return [];
  }

  const primaryAny = filtered.filter((em) => {
    const d = classifyDomain(em);
    return !d.isFree && (d.matchesOrg || d.matchesSite);
  });
  if (primaryAny.length >= 2) {
    filtered = filtered.filter((em) => {
      const d = classifyDomain(em);
      return d.matchesOrg || d.matchesSite;
    });
  } else if (primaryAny.length >= 1) {
    filtered = filtered.filter((em) => !classifyDomain(em).isGovThirdParty);
  }

  const scoreEmail = (em: string): number => {
    const src = emailSources[em] || "homepage";
    const d = classifyDomain(em);
    const isTrustedSrc = src === "contact" || src === "footer" || src === "privacy" || src === "json-ld";

    let rank = 0;
    if (src === "contact") rank += 45;
    else if (isTrustedSrc) rank += 40;
    else if (src === "about") rank += 25;
    if (d.matchesOrg) rank += 25;
    if (d.matchesSite) rank += 22;
    else if (!d.isFree && !d.isGovThirdParty) rank += 5;
    if (d.isGovThirdParty) rank -= 15;
    if (d.isFree) rank -= 30;
    if (d.isLowPriority) rank -= 35;
    if (PREFERRED_ORGANIZER_INBOX_RE.test(em)) rank += 10;
    return rank;
  };
  return filtered.sort((a, b) => scoreEmail(b) - scoreEmail(a)).slice(0, max);
}

export function normalizePhoneDisplay(raw: string, country: string): string {
  let cleaned = cleanPhone(raw) || raw.trim();
  if (!cleaned) return "";
  cleaned = cleaned.replace(/^0091[\s.-]*/, "+91 ").replace(/\s+/g, " ").trim();
  if (country.toLowerCase() === "india" && !cleaned.startsWith("+")) {
    const digits = cleaned.replace(/\D/g, "");
    if (/^0[1-9]\d{9}$/.test(digits)) {
      cleaned = `+91 ${cleaned.replace(/^0/, "")}`;
    } else if (/^[1-9]\d{9}$/.test(digits)) {
      cleaned = `+91 ${cleaned}`;
    } else if (/^91\d{10}$/.test(digits)) {
      cleaned = `+${digits.slice(0, 2)} ${digits.slice(2)}`;
    }
  }
  return cleaned;
}

export function rankAndCapPhones(
  phones: string[],
  phoneSources: Record<string, ContactSource>,
  country: string,
  max = 4
): string[] {
  const normalizedList = phones
    .map((p) => ({
      orig: p,
      display: normalizePhoneDisplay(p, country),
      digits: normalizePhoneKey(p),
      src: phoneSources[p] || "homepage",
    }))
    .filter((item) => item.display && item.digits.length >= 10);

  // Drop locality-only numbers when a full +country version with the same trailing 10 digits exists
  const fullTailSet = new Set(
    normalizedList
      .filter((i) => i.display.startsWith("+") && i.digits.length >= 11)
      .map((i) => i.digits.slice(-10))
  );

  const deduped: typeof normalizedList = [];
  const seenKeys = new Set<string>();
  const srcScore = (s: ContactSource) =>
    s === "footer" || s === "contact" || s === "json-ld" ? 3 : s === "about" || s === "privacy" ? 2 : 1;

  normalizedList.sort((a, b) => {
    const aFull = a.display.startsWith("+") ? 1 : 0;
    const bFull = b.display.startsWith("+") ? 1 : 0;
    return srcScore(b.src) - srcScore(a.src) || bFull - aFull;
  });

  for (const item of normalizedList) {
    const key = item.digits.length >= 10 ? item.digits.slice(-10) : item.digits;
    if (!item.display.startsWith("+") && fullTailSet.has(key)) continue;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push(item);
    if (deduped.length >= max) break;
  }

  return deduped.map((i) => i.display);
}

/**
 * Pure HTML -> ScrapeResult parser shared by live scraping and offline fixture unit tests.
 */
export function parseScrapeFromHtml(
  inputUrl: string,
  finalUrl: string,
  httpStatus: number | null,
  html: string,
  subpages: SubpageFixture[] = []
): ScrapeResult {
  const domain = safeHostname(inputUrl);
  const finalDomain = safeHostname(finalUrl);
  const baseResult: ScrapeResult = {
    inputUrl,
    normalizedUrl: inputUrl,
    finalUrl,
    domain,
    finalDomain,
    httpStatus,
    reachable: httpStatus !== null && httpStatus >= 200 && httpStatus < 400,
    siteState: "dead",
    title: "",
    ogSiteName: "",
    metaDescription: "",
    headingsText: "",
    bodyText: "",
    footerText: "",
    jsonLdOrgName: "",
    jsonLdAddress: "",
    jsonLdCity: "",
    jsonLdState: "",
    jsonLdCountry: "",
    upcomingEvents: [],
    pagesCrawled: [finalUrl],
    emails: [],
    footerEmails: [],
    phones: [],
    footerPhones: [],
    address: "",
    city: "",
    state: "",
    country: "",
    emailDomainMismatch: false,
    mismatchedEmailDomains: [],
    genericEmailsOnly: false,
    copyrightText: "",
    redirected: getRootDomain(finalDomain) !== getRootDomain(domain),
    emailSources: {},
    phoneSources: {},
    explicitOrganizerText: "",
    organizerCandidate: "",
    organizerEvidenceSource: "",
    coOrganizers: [],
    aboutLegalName: "",
    hqCity: "",
    hqState: "",
    hqCountry: "",
    hqAddress: "",
    eventCity: "",
    eventState: "",
    eventCountry: "",
    venueName: "",
    faxNumbersExcluded: [],
    addressCandidates: [],
  };

  if (!html) {
    baseResult.siteState = detectSiteState(httpStatus, "", "");
    return baseResult;
  }

  const $ = cheerio.load(html);
  const jsonLd = parseJsonLd($, finalUrl);
  const homeEvidence = collectEvidencePage(html, finalUrl, "page_01");
  baseResult.evidencePages = [homeEvidence];
  const ogSiteName = cleanText($('meta[property="og:site_name"]').attr("content") || "").slice(0, 90);

  $("script, style, noscript, svg, iframe, template").remove();
  $("br, p, div, li, td, th, h1, h2, h3, h4, span, a").after(" ");

  let title = cleanText($("title").first().text());
  const h1Text = cleanText($("h1").first().text());
  if ((!title || /^(home|welcome|index|untitled|page|main)$/i.test(title.trim())) && h1Text && h1Text.length <= 80) {
    title = h1Text;
  }
  const headingsList: string[] = [];
  $("h1, h2, h3").each((_, el) => {
    const t = cleanText($(el).text());
    if (t && t.length >= 3 && t.length <= 120 && headingsList.length < 18) {
      headingsList.push(t);
    }
  });
  const headingsText = Array.from(new Set(headingsList)).join(" | ").slice(0, 1200);
  const metaDescription = cleanText(
    $('meta[name="description"]').attr("content") ||
      $('meta[property="og:description"]').attr("content") ||
      ""
  );

  // Extract footer elements separately (Priority 1)
  const footerSelector = 'footer, [role="contentinfo"], [class*="footer" i], [id*="footer" i]';
  const footerChunks: string[] = [];
  const footerEmailsList: string[] = [];
  const footerPhonesList: string[] = [];
  const faxExcludedAll = new Set<string>();
  const emailSources: Record<string, ContactSource> = {};
  const phoneSources: Record<string, ContactSource> = {};
  const phoneKeySet = new Set<string>();
  const allPhones: string[] = [];
  const allEmails: string[] = [];

  const addEmail = (email: string, source: ContactSource) => {
    const low = email.toLowerCase();
    if (!emailSources[low]) emailSources[low] = source;
    if (!allEmails.includes(low)) allEmails.push(low);
  };
  const addPhone = (phone: string, source: ContactSource) => {
    const key = normalizePhoneKey(phone);
    if (!key) return;
    if (faxExcludedAll.has(key)) return;
    if (!phoneKeySet.has(key)) {
      phoneKeySet.add(key);
      allPhones.push(phone);
      phoneSources[phone] = source;
    }
  };

  // Record JSON-LD contacts first
  for (const em of jsonLd.emails) addEmail(em, "json-ld");
  for (const ph of jsonLd.phones) addPhone(ph, "json-ld");

  $(footerSelector).each((_, node) => {
    const el = $(node);
    const rawF = el.text();
    const cleanedF = cleanText(rawF);
    if (cleanedF.length > 10) footerChunks.push(cleanedF);
    for (const em of extractEmailsFromScope($, el, rawF, { isTrustedBlock: true })) {
      footerEmailsList.push(em);
      addEmail(em, "footer");
    }
    const { phones, faxExcluded } = extractPhonesWithFaxFilter($, el, rawF);
    for (const f of faxExcluded) faxExcludedAll.add(normalizePhoneKey(f));
    for (const ph of phones) {
      footerPhonesList.push(ph);
      addPhone(ph, "footer");
    }
  });

  const footerText = cleanText(Array.from(new Set(footerChunks)).join(" | ")).slice(0, 2600);
  const copyrightMatch = (footerText || $("body").text()).match(
    /(?:©|copyright|\(c\))\s*(?:20\d{2}\s*[-–]?\s*)?(?:20\d{2}\s*)?([^\n|•]{3,110})/i
  );
  const copyrightText = copyrightMatch ? cleanText(copyrightMatch[1]).slice(0, 110) : "";
  const footerYear = extractYearFromText(footerText || copyrightText);

  const fullBodyRaw = $("body").text();
  const bodyText = cleanText(fullBodyRaw).slice(0, 7500);
  const siteState = detectSiteState(httpStatus, title, bodyText);

  // Never extract emails, phones, organizer, or address from Cloudflare / WAF / 403 / 520 challenge pages!
  const isWafOrChallenge =
    httpStatus === 403 ||
    httpStatus === 401 ||
    httpStatus === 429 ||
    httpStatus === 520 ||
    httpStatus === 521 ||
    httpStatus === 522 ||
    httpStatus === 523 ||
    httpStatus === 524 ||
    /cloudflare|attention required|just a moment|sorry,\s+you\s+have\s+been\s+blocked|error\s+52[0-4]|verify you are human|access denied|robot check/i.test(
      `${title} ${bodyText.slice(0, 900)}`
    );
  if (
    siteState === "blocked" ||
    siteState === "for_sale" ||
    siteState === "parked" ||
    (siteState === "server_error" && isWafOrChallenge)
  ) {
    baseResult.title = title.slice(0, 180);
    baseResult.siteState = siteState;
    baseResult.bodyText = "";
    baseResult.footerText = "";
    baseResult.emails = [];
    baseResult.footerEmails = [];
    baseResult.phones = [];
    baseResult.footerPhones = [];
    baseResult.address = "";
    baseResult.city = "";
    baseResult.state = "";
    baseResult.country = "";
    baseResult.hqAddress = "";
    baseResult.hqCity = "";
    baseResult.hqState = "";
    baseResult.hqCountry = "";
    baseResult.organizerCandidate = "";
    baseResult.organizerEvidenceSource = "";
    return baseResult;
  }

  // Homepage contacts (tagged as homepage only if not already found in footer/json-ld)
  const homeFax = extractPhonesWithFaxFilter($, null, fullBodyRaw);
  for (const f of homeFax.faxExcluded) faxExcludedAll.add(normalizePhoneKey(f));
  for (const em of extractEmailsFromScope($, null, fullBodyRaw)) addEmail(em, "homepage");
  for (const ph of homeFax.phones) addPhone(ph, "homepage");

  // Filter out any phone later flagged as fax anywhere on the page
  const cleanAllPhones = () => {
    for (let i = allPhones.length - 1; i >= 0; i--) {
      if (faxExcludedAll.has(normalizePhoneKey(allPhones[i]))) {
        allPhones.splice(i, 1);
      }
    }
  };
  cleanAllPhones();

  // Separate explicit organizer blocks from footer & body
  const footerOrg = extractOrganizerBlocks(footerText);
  const bodyOrg = extractOrganizerBlocks(bodyText);
  let explicitOrganizer = footerOrg.explicitOrganizer || bodyOrg.explicitOrganizer;
  let explicitRaw = footerOrg.explicitRaw || bodyOrg.explicitRaw;
  const coOrganizers = Array.from(new Set([...footerOrg.coOrganizers, ...bodyOrg.coOrganizers]));
  let aboutLegalName = "";

  // Collect address candidates with source + year
  const addressCandidates: AddressCandidate[] = [];
  if (jsonLd.address) {
    addressCandidates.push({
      address: jsonLd.address,
      city: jsonLd.city,
      state: jsonLd.state,
      country: jsonLd.country,
      source: "json-ld",
      isVenue: false,
    });
  }
  addressCandidates.push(...extractAddressCandidates(footerText, "footer", footerYear));
  const extraBodyChunks: string[] = [];

  // Process Depth 2/3 subpages (contact -> about -> privacy priority)
  for (const sub of subpages) {
    if (!sub.html) continue;
    const $sub = cheerio.load(sub.html);
    const subLd = parseJsonLd($sub, sub.url);
    if (!baseResult.evidencePages.some((page) => page.sourceUrl === sub.url)) {
      const id = "page_" + String(baseResult.evidencePages.length + 1).padStart(2, "0");
      baseResult.evidencePages.push(collectEvidencePage(sub.html, sub.url, id));
    }
    if (!jsonLd.orgName && subLd.orgName) jsonLd.orgName = subLd.orgName;
    if (!jsonLd.address && subLd.address) {
      addressCandidates.push({
        address: subLd.address,
        city: subLd.city,
        state: subLd.state,
        country: subLd.country,
        source: "json-ld",
        isVenue: false,
      });
    }
    if (!jsonLd.eventCity && subLd.eventCity) jsonLd.eventCity = subLd.eventCity;
    if (!jsonLd.eventState && subLd.eventState) jsonLd.eventState = subLd.eventState;
    if (!jsonLd.eventCountry && subLd.eventCountry) jsonLd.eventCountry = subLd.eventCountry;
    if (!jsonLd.venueName && subLd.venueName) jsonLd.venueName = subLd.venueName;
    for (const ev of subLd.upcomingEvents) {
      if (jsonLd.upcomingEvents.length < 5 && !jsonLd.upcomingEvents.some((x) => x.name === ev.name)) {
        jsonLd.upcomingEvents.push(ev);
      }
    }
    for (const em of subLd.emails) addEmail(em, "json-ld");
    for (const ph of subLd.phones) addPhone(ph, "json-ld");

    $sub("script, style, noscript, svg, iframe, template").remove();
    $sub("br, p, div, li, td, th, h1, h2, h3, h4, span, a").after(" ");
    const subRaw = $sub("body").text();
    const subClean = cleanText(subRaw).slice(0, 3200);
    const subYear = extractYearFromText(subClean);

    if (!baseResult.pagesCrawled.includes(sub.url)) baseResult.pagesCrawled.push(sub.url);

    for (const em of extractEmailsFromScope($sub, null, subRaw, {
      isTrustedBlock: sub.source === "contact" || sub.source === "privacy",
    })) {
      addEmail(em, sub.source);
    }
    const subPhones = extractPhonesWithFaxFilter($sub, null, subRaw, {
      isTrustedBlock: sub.source === "contact" || sub.source === "privacy",
    });
    for (const f of subPhones.faxExcluded) faxExcludedAll.add(normalizePhoneKey(f));
    for (const ph of subPhones.phones) addPhone(ph, sub.source);

    const subOrg = extractOrganizerBlocks(subClean);
    if (!explicitOrganizer && subOrg.explicitOrganizer) {
      explicitOrganizer = subOrg.explicitOrganizer;
      explicitRaw = subOrg.explicitRaw;
    }
    for (const co of subOrg.coOrganizers) {
      if (!coOrganizers.includes(co)) coOrganizers.push(co);
    }
    if (sub.source === "about" && !aboutLegalName) {
      aboutLegalName = subOrg.explicitOrganizer || subOrg.legalEntities[0] || "";
    }
    if ((sub.source === "contact" || sub.source === "privacy") && !aboutLegalName && subOrg.legalEntities[0]) {
      aboutLegalName = subOrg.legalEntities[0];
    }

    if (sub.source === "contact" || sub.source === "about" || sub.source === "privacy") {
      addressCandidates.push(...extractAddressCandidates(subClean, sub.source, subYear));
      // Fallback: if no labeled address matched on contact page, look for direct street+city snippet
      if (sub.source === "contact" && addressCandidates.every((c) => c.source !== "contact")) {
        const directSan = sanitizeAddress(subClean);
        if (directSan) {
          const dLoc = extractLocationHints(directSan);
          addressCandidates.push({
            address: directSan,
            city: dLoc.city,
            state: dLoc.state,
            country: dLoc.country,
            source: "contact",
            year: subYear,
            isVenue: isVenueOnlyAddress(directSan),
          });
        }
      }
      extraBodyChunks.push(subClean.slice(0, 1100));
    } else {
      extraBodyChunks.push(subClean.slice(0, 800));
    }
  }
  cleanAllPhones();

  // Also gather address candidates from homepage body ONLY if none found yet
  if (addressCandidates.filter((c) => !c.isVenue).length === 0) {
    addressCandidates.push(...extractAddressCandidates(bodyText, "homepage", footerYear));
  }

  // Pick best HQ address (non-venue first; trust: json-ld -> contact -> footer -> about -> privacy -> homepage; newer year wins!)
  const sourceRank: Record<ContactSource, number> = {
    "json-ld": 6,
    contact: 5,
    footer: 4,
    about: 3,
    privacy: 2,
    homepage: 1,
  };
  const hqCandidates = addressCandidates
    .filter((c) => !c.isVenue && c.address)
    .sort((a, b) => {
      // Newer year beats older year when both have explicit years and are footer/contact
      if (a.year && b.year && a.year !== b.year && a.source === b.source) {
        return b.year - a.year;
      }
      return sourceRank[b.source] - sourceRank[a.source] || (b.year ?? 0) - (a.year ?? 0);
    });
  const distinctCandCountries = new Set(hqCandidates.map((c) => c.country).filter(Boolean));
  const looksLikeRegionalBranch = (c: AddressCandidate) =>
    Boolean(c.isBranchLabel) ||
    /^\s*(?:for|branch|regional|trade\s+fair\s+department|event\s+secretariat)\b/i.test(c.address) ||
    /\b(?:branch\s+office|regional\s+office|trade\s+fair\s+department|event\s+secretariat)\b/i.test(c.address);
  const hasHqLabel = (c: AddressCandidate) =>
    Boolean(c.isHqLabel) ||
    /\b(?:registered\s+office|head\s+office|corporate\s+office|headquarters|\bhq\b)\b/i.test(c.address);
  const explicitHqCands = hqCandidates.filter((c) => hasHqLabel(c) && !looksLikeRegionalBranch(c));
  const nonRegionalHq = hqCandidates.filter((c) => !looksLikeRegionalBranch(c));

  // Prefer local subsidiary HQ when event is in India and India contacts dominate over global parent (London/Munich)
  const hasIndiaContacts =
    allEmails.some((e) => /\.in$/i.test(e)) || allPhones.some((p) => p.replace(/\s+/g, "").startsWith("+91"));
  const eventIsIndia = normalizeCountryName(jsonLd.eventCountry || "") === "India" || /\bindia\b/i.test(bodyText);
  const localIndiaHq =
    hasIndiaContacts && eventIsIndia
      ? nonRegionalHq.filter((c) => normalizeCountryName(c.country) === "India")
      : [];

  let bestHq: AddressCandidate | undefined;
  if (localIndiaHq.length > 0 && explicitHqCands.every((c) => normalizeCountryName(c.country) !== "India")) {
    bestHq = localIndiaHq[0];
  } else if (explicitHqCands.length > 0) {
    bestHq = explicitHqCands[0];
  } else if (distinctCandCountries.size >= 2) {
    bestHq = localIndiaHq[0] || undefined;
  } else if (nonRegionalHq.length > 0) {
    bestHq = nonRegionalHq[0];
  } else {
    bestHq = undefined;
  }
  const venueCandidate = addressCandidates.find((c) => c.isVenue);

  // Determine venueName & eventCity SEPARATELY from HQ (purely generic patterns + Venue/Held-at labels)
  let venueName = jsonLd.venueName || "";
  let venueSnippet = venueName;
  const venueSearchText = `${bodyText}\n${metaDescription}`;
  if (!venueName) {
    const labelVenueMatch = venueSearchText.match(
      /\b(?:[Vv]enue\s*[:\-]|[Hh]eld\s+at|[Tt]aking\s+place\s+at|[Ll]ocation\s*[:\-])\s*([A-Z][A-Za-z0-9&.,'’\s-]{3,70}?)(?=\s*(?:\.|;|\||©|\n|$))/
    );
    if (labelVenueMatch && labelVenueMatch[1]) {
      venueName = cleanText(labelVenueMatch[1]);
      const start = labelVenueMatch.index ?? 0;
      venueSnippet = cleanText(venueSearchText.slice(start, start + labelVenueMatch[0].length + 40));
    }
  }
  if (!venueName) {
    for (const re of VENUE_NAME_PATTERNS) {
      const m = venueSearchText.match(re);
      if (m && m[0]) {
        venueName = cleanText(m[0]);
        const start = m.index ?? 0;
        venueSnippet = cleanText(venueSearchText.slice(start, start + m[0].length + 45));
        break;
      }
    }
  }
  // Derive HQ city/state/country STRICTLY from verified HQ address/JSON-LD/footer-single-office evidence
  // NEVER guess HQ from body mentions, event edition city, news/speaker text, or multi-office first branch!
  const venueLoc = venueSnippet ? extractLocationHints(venueSnippet) : { city: "", state: "", country: "" };
  const eventCity = normalizeCityName(jsonLd.eventCity || venueCandidate?.city || venueLoc.city || "");
  const eventState = jsonLd.eventState || venueCandidate?.state || venueLoc.state || "";
  const eventCountry = normalizeCountryName(jsonLd.eventCountry || venueCandidate?.country || venueLoc.country || "");

  const footerHasMultipleCountries = (() => {
    const countries = new Set<string>();
    for (const h of LOCATION_HINTS) {
      if (h.pattern.test(footerText)) countries.add(h.country);
    }
    return countries.size >= 2;
  })();
  const footerHasExplicitHqLabel = /\b(registered\s+office|head\s+office|corporate\s+office|headquarters|\bhq\b|secretariat)\b/i.test(footerText);
  const footerHasAddressLabel =
    footerHasExplicitHqLabel || /\b(?:office\s+)?address\s*[:\-]/i.test(footerText);
  const footerFallbackLoc =
    !footerHasMultipleCountries || footerHasExplicitHqLabel
      ? extractLocationHints(footerText)
      : { city: "", state: "", country: "", address: "" };
  const phoneCountry = normalizeCountryName(inferCountryFromPhone(allPhones));
  const hqAddress = bestHq?.address || jsonLd.address || "";
  let hqCity = normalizeCityName(
    bestHq?.city ||
      jsonLd.city ||
      (footerFallbackLoc.address || footerHasAddressLabel ? footerFallbackLoc.city : "") ||
      ""
  );
  let hqState =
    bestHq?.state ||
    jsonLd.state ||
    (footerFallbackLoc.address || footerHasAddressLabel ? footerFallbackLoc.state : "") ||
    "";
  const hqCountry = normalizeCountryName(
    bestHq?.country ||
      jsonLd.country ||
      (footerFallbackLoc.address || footerHasAddressLabel ? footerFallbackLoc.country : "") ||
      (footerHasMultipleCountries ? "" : phoneCountry) ||
      ""
  );

  // If inferred HQ city (without an explicit HQ/registered/corporate/contact address) equals the event edition city, clear HQ city!
  const hasStrongHqProof = Boolean(bestHq?.address || jsonLd.address || footerHasExplicitHqLabel);
  if (hqCity && eventCity && !hasStrongHqProof && hqCity.toLowerCase() === eventCity.toLowerCase()) {
    hqCity = "";
    hqState = "";
  }

  // Domain vs Footer/Contact Email mismatch check (ignores subdomains & free providers!)
  const siteRoot = getRootDomain(finalDomain || domain);
  const preliminaryEmails = rankAndCapEmails(allEmails, emailSources, siteRoot, explicitOrganizer || jsonLd.orgName || "", 10);
  const footerAndContactEmails = preliminaryEmails.filter((em) => {
    const src = emailSources[em];
    return src === "footer" || src === "contact" || src === "privacy" || src === "json-ld";
  });
  const emailsToCompare = footerAndContactEmails.length > 0 ? footerAndContactEmails : preliminaryEmails;
  const mismatchedDomains = new Set<string>();
  let freeEmailCount = 0;
  let corpEmailCount = 0;

  for (const email of emailsToCompare) {
    const emailDomain = getRootDomain(email);
    if (!emailDomain) continue;
    if (FREE_EMAIL_DOMAINS.has(emailDomain) || UNRELATED_FREE_EMAIL_DOMAINS.has(emailDomain)) {
      freeEmailCount++;
      continue;
    }
    corpEmailCount++;
    if (emailDomain !== siteRoot) {
      mismatchedDomains.add(emailDomain);
    }
  }

  // Association House trigger: if address says "Association/Federation/Chamber House", search page text for association entity
  const assocHouseEntity = (() => {
    const addrText = `${hqAddress} ${footerText}`;
    if (!/\b(?:association|federation|chamber)\s+house\b/i.test(addrText)) return "";
    const match = `${footerText} ${bodyText}`.match(
      /\b([A-Z][A-Za-z0-9&.'\s-]{2,65}\s+(?:Association|Federation|Confederation|Chamber\s+of\s+Commerce|Council))\b/
    );
    return match ? cleanLegalEntityName(match[1]) : "";
  })();

  // Prefer local Indian subsidiary over global parent PLC/GmbH when local contacts exist
  const allLegalPool = [...footerOrg.legalEntities, ...bodyOrg.legalEntities];
  const localSubsidiary =
    hasIndiaContacts && eventIsIndia
      ? allLegalPool.find((e) => /\bindia\s+(?:pvt\.?\s*ltd\.?|private\s+limited|llp|ltd\.?|limited)\b/i.test(e)) || ""
      : "";
  const isGlobalParent = (name: string) => /\b(plc|gmbh|ag|nv|sa)\b/i.test(name);

  // Organizer hierarchy resolution (Priority 3) — copyright/designed-by/powered-by NEVER become Organizer Name alone!
  const footerLegalClean = cleanLegalEntityName(footerOrg.legalEntities[0] || "");
  const isCopyrightOnlyFooter =
    Boolean(footerLegalClean) &&
    Boolean(copyrightText) &&
    copyrightText.toLowerCase().includes(footerLegalClean.toLowerCase().slice(0, 10)) &&
    !explicitOrganizer &&
    !mismatchedDomains.size &&
    !/\b(organi[sz]ed|presented|hosted|managed)\b/i.test(footerText) &&
    !allEmails.some((e) => {
      const tok = footerLegalClean.toLowerCase().split(/\s+/)[0] || "";
      return tok.length >= 4 && getRootDomain(e).includes(tok);
    });
  let organizerCandidate = "";
  let organizerEvidenceSource: ScrapeResult["organizerEvidenceSource"] = "";

  if (localSubsidiary && (!explicitOrganizer || isGlobalParent(explicitOrganizer))) {
    organizerCandidate = localSubsidiary;
    organizerEvidenceSource = "footer_legal";
    if (explicitOrganizer && isGlobalParent(explicitOrganizer) && !coOrganizers.includes(explicitOrganizer)) {
      coOrganizers.push(`Parent: ${explicitOrganizer}`);
    }
  } else if (explicitOrganizer) {
    organizerCandidate = explicitOrganizer;
    organizerEvidenceSource = "explicit";
  } else if (
    footerLegalClean &&
    !isCopyrightOnlyFooter &&
    /\b(pvt|ltd|limited|llp|inc|gmbh|plc|council|association|federation|confederation|forum|society|foundation|chamber)\b/i.test(footerLegalClean)
  ) {
    organizerCandidate = footerLegalClean;
    organizerEvidenceSource = "footer_legal";
  } else if (assocHouseEntity) {
    organizerCandidate = assocHouseEntity;
    organizerEvidenceSource = "about";
  } else if (jsonLd.orgName && !/^(home|welcome|index)$/i.test(jsonLd.orgName)) {
    organizerCandidate = cleanLegalEntityName(jsonLd.orgName);
    organizerEvidenceSource = organizerCandidate ? "json_ld" : "";
  } else if (aboutLegalName) {
    organizerCandidate = cleanLegalEntityName(aboutLegalName);
    organizerEvidenceSource = organizerCandidate ? "about" : "";
  } else if (mismatchedDomains.size > 0) {
    const extDom = Array.from(mismatchedDomains)[0];
    organizerCandidate = extDom;
    organizerEvidenceSource = "email_domain";
  }

  // Joint organizer preservation: up to 3 entities separated by semicolons when explicitly co-/jointly organized
  const isJointExplicit =
    Boolean(organizerCandidate) &&
    coOrganizers.length > 0 &&
    /\b(jointly|co-?organi[sz]ed|in\s+association\s+with|\band\b)/i.test(explicitRaw || "");
  if (isJointExplicit) {
    const nonParentCo = coOrganizers.filter((c) => !/^Parent:/i.test(c) && cleanLegalEntityName(c));
    if (nonParentCo.length > 0) {
      organizerCandidate = [organizerCandidate, ...nonParentCo].slice(0, 3).join("; ");
    }
  }

  // Rule 3: If 3+ third-party .gov/.nic emails exist and none match site/org domain, drop matching unowned directory phones too
  const orgTokensForDir =
    organizerEvidenceSource === "email_domain"
      ? []
      : (organizerCandidate || "")
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((t) => t.length >= 3 && !/^(pvt|ltd|private|limited|llp|inc|plc|gmbh|group|events|india|global|the|and|gov|nic|com|org|net|edu|mail|email)$/.test(t));
  const thirdPartyGovAll = allEmails.filter((e) => {
    const d = getRootDomain(e);
    return /(?:^|\.)(gov|nic)\.[a-z]{2}$/i.test(d) && d !== siteRoot;
  });
  const anyAllMatchesSiteOrOrg = allEmails.some((e) => {
    const d = getRootDomain(e);
    if (FREE_EMAIL_DOMAINS.has(d) || UNRELATED_FREE_EMAIL_DOMAINS.has(d)) return false;
    return d === siteRoot || orgTokensForDir.some((t) => d.includes(t));
  });
  const droppedAsGovDirectory = thirdPartyGovAll.length >= 3 && !anyAllMatchesSiteOrOrg;
  if (droppedAsGovDirectory && organizerEvidenceSource === "email_domain" && /(?:^|\.)(gov|nic)\.[a-z]{2}$/i.test(organizerCandidate)) {
    organizerCandidate = "";
    organizerEvidenceSource = "";
  }
  const rawFooterEmails = rankAndCapEmails(footerEmailsList, emailSources, siteRoot, organizerCandidate, 4);
  const rawFinalEmails = rankAndCapEmails(allEmails, emailSources, siteRoot, organizerCandidate, 4);
  const finalEmails = droppedAsGovDirectory
    ? rawFinalEmails.filter((e) => !(/(?:^|\.)(gov|nic)\.[a-z]{2}$/i.test(getRootDomain(e)) && getRootDomain(e) !== siteRoot))
    : rawFinalEmails;
  const finalFooterEmails = droppedAsGovDirectory
    ? rawFooterEmails.filter((e) => !(/(?:^|\.)(gov|nic)\.[a-z]{2}$/i.test(getRootDomain(e)) && getRootDomain(e) !== siteRoot))
    : rawFooterEmails;
  const finalPhones = droppedAsGovDirectory ? [] : rankAndCapPhones(allPhones, phoneSources, hqCountry, 4);
  if (droppedAsGovDirectory) {
    for (const d of Array.from(mismatchedDomains)) {
      if (/(?:^|\.)(gov|nic)\.[a-z]{2}$/i.test(d)) mismatchedDomains.delete(d);
    }
  }

  // Rule 6: Never leave state equal to country
  const cleanHqState =
    hqState && hqCountry && hqState.trim().toLowerCase() === hqCountry.trim().toLowerCase()
      ? ""
      : hqState;

  baseResult.title = title.slice(0, 180);
  baseResult.ogSiteName = ogSiteName;
  baseResult.metaDescription = metaDescription.slice(0, 400);
  baseResult.headingsText = headingsText;
  baseResult.bodyText = extraBodyChunks.length > 0 ? `${bodyText}\n${extraBodyChunks.join(" ")}`.slice(0, 9200) : bodyText;
  baseResult.footerText = footerText;
  baseResult.copyrightText = copyrightText;
  baseResult.jsonLdOrgName = jsonLd.orgName;
  baseResult.jsonLdAddress = jsonLd.address;
  baseResult.jsonLdCity = jsonLd.city;
  baseResult.jsonLdState = jsonLd.state;
  baseResult.jsonLdCountry = jsonLd.country;
  baseResult.upcomingEvents = jsonLd.upcomingEvents;
  baseResult.siteState = siteState;
  baseResult.footerEmails = finalFooterEmails;
  baseResult.footerPhones = footerPhonesList.filter((p) => !faxExcludedAll.has(normalizePhoneKey(p))).slice(0, 6);
  baseResult.emails = finalEmails;
  baseResult.phones = finalPhones;
  baseResult.emailSources = emailSources;
  baseResult.phoneSources = phoneSources;
  baseResult.explicitOrganizerText = explicitRaw;
  baseResult.organizerCandidate = organizerCandidate;
  baseResult.organizerEvidenceSource = organizerEvidenceSource;
  baseResult.coOrganizers = coOrganizers;
  baseResult.aboutLegalName = aboutLegalName;
  baseResult.hqCity = hqCity;
  baseResult.hqState = cleanHqState;
  baseResult.hqCountry = hqCountry;
  baseResult.hqAddress = hqAddress;
  baseResult.eventCity = eventCity;
  baseResult.eventState = eventState;
  baseResult.eventCountry = eventCountry;
  baseResult.venueName = venueName;
  baseResult.city = hqCity;
  baseResult.state = cleanHqState;
  baseResult.country = hqCountry;
  baseResult.address = hqAddress;
  baseResult.faxNumbersExcluded = Array.from(faxExcludedAll).slice(0, 6);
  baseResult.addressCandidates = addressCandidates.slice(0, 8);
  baseResult.mismatchedEmailDomains = Array.from(mismatchedDomains);
  baseResult.emailDomainMismatch = baseResult.mismatchedEmailDomains.length > 0;
  baseResult.genericEmailsOnly = corpEmailCount === 0 && freeEmailCount > 0;

  return baseResult;
}

export interface VariantFetchDeps {
  lookupDns: (host: string) => Promise<Array<{ address: string }>>;
  lookupDoh?: (host: string) => Promise<boolean>;
  fetchUrl: (
    url: string,
    timeoutMs: number,
    headers?: { userAgent?: string; acceptLanguage?: string },
    signal?: AbortSignal,
  ) => Promise<{ status: number; finalUrl: string; html: string }>;
}

const TLS_ERROR_RE = /CERT_|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/i;
const SOCKET_ERROR_RE = /UND_ERR_SOCKET|ECONNRESET|EPIPE|ECONNREFUSED|SOCKET\s+HANG\s+UP|ETIMEDOUT/i;

async function checkPublicDoh(host: string, siteSignal?: AbortSignal): Promise<boolean> {
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`, {
        headers: { accept: "application/dns-json" },
        signal: siteSignal ? AbortSignal.any([siteSignal, controller.signal]) : controller.signal,
      });
      if (!res.ok) return false;
      const data = (await res.json()) as { Answer?: Array<{ data?: string; type?: number }> };
      return Array.isArray(data.Answer) && data.Answer.some((a) => a.type === 1 && typeof a.data === "string" && !isPrivateOrReservedIp(a.data));
    } finally {
      clearTimeout(t);
    }
  } catch {
    return false;
  }
}

export async function fetchWithVariantFallback(
  inputUrl: string,
  timeoutMs: number,
  deps: VariantFetchDeps = {
    lookupDns: (host) => dns.lookup(host, { all: true }),
    lookupDoh: (host) => checkPublicDoh(host, siteSignal),
    fetchUrl: (url, ms, hdrs) =>
      fetchWithTimeout(url, ms, {
        maxBytes: MAX_HTML_BYTES,
        adaptive: true,
        signal: siteSignal,
        userAgent: hdrs?.userAgent,
        acceptLanguage: hdrs?.acceptLanguage,
      }),
  },
  siteSignal?: AbortSignal,
): Promise<{
  fetched: { status: number; finalUrl: string; html: string } | null;
  siteStateOverride?: ScrapeResult["siteState"];
  error?: string;
  timedOut?: boolean;
}> {
  const domain = safeHostname(inputUrl);
  if (isBlockedHostname(domain)) {
    return { fetched: null, siteStateOverride: "blocked", error: "Blocked private or local address" };
  }

  const hostVariants = [domain];
  if (domain.startsWith("www.")) hostVariants.push(domain.slice(4));
  else hostVariants.push(`www.${domain}`);

  // The two independent DNS checks can run together. Keep the original host
  // order and reject the whole site if either answer contains a private IP.
  const preflightStarted = performance.now();
  const answers = await Promise.allSettled(hostVariants.map((host) => deps.lookupDns(host)));
  addScrapeMeasurement("dnsMs", performance.now() - preflightStarted);
  const blockedByPrivateIp = answers.some((answer) => answer.status === "fulfilled" &&
    answer.value.some((record) => isPrivateOrReservedIp(record.address)));
  const reachableHosts = hostVariants.filter((_, index) =>
    answers[index].status === "fulfilled" && answers[index].value.length > 0);
  if (blockedByPrivateIp) {
    return { fetched: null, siteStateOverride: "blocked", error: "Blocked private or reserved IP" };
  }
  if (reachableHosts.length === 0) {
    // Rule 8: Check public DoH before marking Dead (SSRF protections for fetching stay unchanged)
    const dohFn = deps.lookupDoh || checkPublicDoh;
    let dohResolved = false;
    for (const h of hostVariants) {
      if (await dohFn(h)) {
        dohResolved = true;
        break;
      }
    }
    if (dohResolved) {
      return {
        fetched: null,
        siteStateOverride: "blocked",
        error: "DNS resolution failed locally, verify manually",
      };
    }
    return { fetched: null, siteStateOverride: "dead", error: "DNS not found (ENOTFOUND)" };
  }

  const parsedIn = (() => {
    try {
      return new URL(inputUrl);
    } catch {
      return null;
    }
  })();
  const pathPart = parsedIn ? `${parsedIn.pathname === "/" ? "" : parsedIn.pathname}${parsedIn.search}` : "";
  const primaryHost = reachableHosts[0];
  const altHost = reachableHosts[1];
  const plan: Array<{ url: string; userAgent?: string; acceptLanguage?: string; isHttpDowngrade?: boolean }> = [
    { url: `https://${primaryHost}${pathPart}` },
  ];
  if (altHost && altHost !== primaryHost) {
    plan.push({
      url: `https://${altHost}${pathPart}`,
      userAgent: ALT_USER_AGENT,
      acceptLanguage: "en-GB,en;q=0.9,en-US;q=0.8",
    });
  } else {
    plan.push({
      url: `https://${primaryHost}${pathPart}`,
      userAgent: ALT_USER_AGENT,
      acceptLanguage: "en-GB,en;q=0.9,en-US;q=0.8",
    });
  }
  plan.push({ url: `http://${primaryHost}${pathPart}`, isHttpDowngrade: true });
  if (altHost && altHost !== primaryHost) {
    plan.push({ url: `http://${altHost}${pathPart}`, userAgent: ALT_USER_AGENT, isHttpDowngrade: true });
  }

  let fetched: { status: number; finalUrl: string; html: string } | null = null;
  let lastError = "";
  let sawTlsError = false;
  let sawSocketError = false;
  let sawHttpsNetworkFail = false;
  let timedOut = false;

  for (let idx = 0; idx < plan.length; idx++) {
    if (siteSignal?.aborted) return { fetched, siteStateOverride: "timeout", error: "Website budget exceeded", timedOut: true };
    const step = plan[idx];
    // Only downgrade to http:// when https:// failed at network/TLS level
    if (step.isHttpDowngrade && !sawHttpsNetworkFail && fetched) continue;
    try {
      addScrapeMeasurement("variants", 1);
      const res = await deps.fetchUrl(
        step.url,
        idx === 0 ? timeoutMs : Math.min(timeoutMs, 3500),
        step.userAgent ? { userAgent: step.userAgent, acceptLanguage: step.acceptLanguage } : undefined,
        siteSignal,
      );
      if (
        !fetched ||
        ((res.status >= 200 && res.status < 400) && !(fetched.status >= 200 && fetched.status < 400)) ||
        (res.html.length > fetched.html.length && res.status < 400)
      ) {
        fetched = res;
      }
      if (res.status >= 200 && res.status < 400 && res.html.length > 300) {
        break;
      }
      // Treat explicit access denial and rate limiting as final for this probe.
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const causeCode =
        err instanceof Error &&
        err.cause &&
        typeof err.cause === "object" &&
        "code" in err.cause &&
        typeof (err.cause as { code?: unknown }).code === "string"
          ? String((err.cause as { code: string }).code)
          : "";
      lastError = causeCode && !msg.includes(causeCode) ? `${msg} (${causeCode})` : msg;
      if (step.url.startsWith("https://")) sawHttpsNetworkFail = true;
      if (TLS_ERROR_RE.test(lastError)) sawTlsError = true;
      if (SOCKET_ERROR_RE.test(lastError)) sawSocketError = true;
      if (/^Blocked (private|non-HTTP)/i.test(msg)) {
        return { fetched: null, siteStateOverride: "blocked", error: msg };
      }
      if (msg.toLowerCase().includes("abort")) {
        timedOut = true;
        // Allow 1 alternate-host / alt-UA retry on timeout before giving up
        if (idx >= 1) break;
      }
    }
  }

  if (!fetched) {
    if (timedOut) {
      return { fetched: null, siteStateOverride: "timeout", error: lastError || "Request timed out", timedOut: true };
    }
    if (sawTlsError || sawSocketError) {
      return { fetched: null, siteStateOverride: "server_error", error: lastError };
    }
    return { fetched: null, siteStateOverride: "dead", error: lastError || "Could not reach website" };
  }

  return { fetched, error: lastError || undefined, timedOut };
}

export async function scrapeWebsite(
  inputUrl: string,
  timeoutMs = 6000,
  depth: CrawlDepth = 2,
  options: { hardTimeoutMs?: number; subpageConcurrency?: number; evidenceRanking?: boolean; businessEvidence?: boolean; homepageTransport?: VariantFetchDeps } = {},
): Promise<ScrapeResult> {
  const signal = options.hardTimeoutMs ? AbortSignal.timeout(options.hardTimeoutMs) : undefined;
  const pageGate = pLimit(options.subpageConcurrency ?? 4);
  const configuredMaxPages = Number(process.env.MAX_PAGES_PER_SITE || 8);
  const maxPages = Number.isInteger(configuredMaxPages) && configuredMaxPages >= 1 ? configuredMaxPages : 8;
  const domain = safeHostname(inputUrl);
  const baseResult: ScrapeResult = {
    inputUrl,
    normalizedUrl: inputUrl,
    finalUrl: inputUrl,
    domain,
    finalDomain: domain,
    httpStatus: null,
    reachable: false,
    siteState: "dead",
    title: "",
    ogSiteName: "",
    metaDescription: "",
    headingsText: "",
    bodyText: "",
    footerText: "",
    jsonLdOrgName: "",
    jsonLdAddress: "",
    jsonLdCity: "",
    jsonLdState: "",
    jsonLdCountry: "",
    upcomingEvents: [],
    pagesCrawled: [],
    emails: [],
    footerEmails: [],
    phones: [],
    footerPhones: [],
    address: "",
    city: "",
    state: "",
    country: "",
    emailDomainMismatch: false,
    mismatchedEmailDomains: [],
    genericEmailsOnly: false,
    copyrightText: "",
    redirected: false,
  };

  const attempt = await fetchWithVariantFallback(inputUrl, timeoutMs, options.homepageTransport, signal);
  if (attempt.siteStateOverride === "blocked") {
    return { ...baseResult, siteState: "blocked", error: attempt.error };
  }
  let fetched = attempt.fetched;
  const lastError = attempt.error || "";
  const timedOutOnFirst = Boolean(attempt.timedOut);

  const needsCffiFallback =
    !signal?.aborted && !timedOutOnFirst &&
    (!fetched ||
      (fetched.status >= 200 && fetched.status < 300 && fetched.html.length < 250));
  if (needsCffiFallback && attempt.siteStateOverride !== "dead") {
    const pythonStarted = performance.now();
    const cffiRes = await fetchWithCurlCffi(inputUrl, 6000, signal);
    addScrapeMeasurement("pythonMs", performance.now() - pythonStarted);
    if (cffiRes && cffiRes.html.length > (fetched?.html.length || 0)) {
      fetched = cffiRes;
    }
  }

  if (signal?.aborted && fetched?.html) {
    return { ...parseScrapeFromHtml(inputUrl, fetched.finalUrl, fetched.status, fetched.html), siteState: "timeout", error: "Website budget exceeded" };
  }
  if (!fetched || signal?.aborted) {
    if (signal?.aborted) return { ...baseResult, siteState: "timeout", error: "Website budget exceeded" };
    // At Depth 2/3, if homepage timed out, try /contact, /contact-us, /about, /about-us before final Blocked label
    if (depth >= 2 && attempt.siteStateOverride === "timeout") {
      const rescuePaths = ["/contact", "/contact-us", "/about", "/about-us"];
      addScrapeMeasurement("rescueRequests", rescuePaths.length);
      const rescueResults = await Promise.allSettled(
        rescuePaths.map((p) => pageGate(() =>
          fetchWithTimeout(new URL(p, inputUrl).toString(), Math.min(timeoutMs, 2500), {
            userAgent: ALT_USER_AGENT,
            signal,
            acceptLanguage: "en-GB,en;q=0.9,en-US;q=0.8",
          }))
        )
      );
      const okSub = rescueResults
        .filter((r): r is PromiseFulfilledResult<{ status: number; finalUrl: string; html: string }> => r.status === "fulfilled")
        .map((r) => r.value)
        .find((v) => v.status >= 200 && v.status < 400 && v.html.length > 200);
      if (okSub) {
        return parseScrapeFromHtml(inputUrl, okSub.finalUrl, okSub.status, okSub.html);
      }
    }
    return {
      ...baseResult,
      error: lastError || "Could not reach website",
      siteState: attempt.siteStateOverride || "dead",
    };
  }

  // First pass parse to check site state and discover contact/about/privacy links
  const homeParseStarted = performance.now();
  const homeParsed = parseScrapeFromHtml(inputUrl, fetched.finalUrl, fetched.status, fetched.html);
  addScrapeMeasurement("parseMs", performance.now() - homeParseStarted);
  if (depth === 1 || maxPages <= 1 || homeParsed.siteState !== "ok" || !fetched.html) {
    return homeParsed;
  }

  // Safe SSRF-checked sitemap.xml fallback for sparse JS-shell / Wix sites
  let sitemapHints = "";
  let sitemapCrawledUrl = "";
  let sitemapFetched = 0;
  if (homeParsed.bodyText.length < 180) {
    const sitemapStarted = performance.now();
    try {
      const sitemapUrl = new URL("/sitemap.xml", fetched.finalUrl).toString();
      const smRes = await fetchWithTimeout(sitemapUrl, Math.min(timeoutMs, 3000), {
        maxBytes: 180_000,
        allowXml: true,
        signal,
      });
      sitemapFetched = 1;
      if (smRes.status >= 200 && smRes.status < 400 && smRes.html) {
        const locs = Array.from(smRes.html.matchAll(/<loc>([^<]+)<\/loc>/gi))
          .map((m) => m[1].trim())
          .slice(0, 20);
        const slugHints = locs
          .map((l) => {
            try {
              return new URL(l).pathname.replace(/[-_/]+/g, " ").trim();
            } catch {
              return "";
            }
          })
          .filter((p) => p.length >= 3 && !/^sitemap/i.test(p))
          .join(" | ");
        if (slugHints) {
          sitemapHints = slugHints.slice(0, 600);
          sitemapCrawledUrl = sitemapUrl;
          homeParsed.headingsText = [homeParsed.headingsText, slugHints.slice(0, 600)]
            .filter(Boolean)
            .join(" | ");
          homeParsed.pagesCrawled.push(sitemapUrl);
        }
      }
    } catch {
      // skip unavailable sitemap
    } finally {
      addScrapeMeasurement("sitemapMs", performance.now() - sitemapStarted);
    }
  }

  // Discover priority internal pages: contact -> about -> privacy -> events/portfolio
  const $ = cheerio.load(fetched.html);
  const links = discoverDepth2Links($, fetched.finalUrl, depth);
  // Also crawl privacy/terms/organiser subpages when looking for local subsidiary legal entity
  const fallbackPaths = ["/contact", "/contact-us", "/about", "/about-us", "/privacy-policy", "/terms"];
  const prioritizeEvents = options.businessEvidence || options.evidenceRanking && homeParsed.emails.length > 0 &&
    homeParsed.upcomingEvents.length === 0 && !homeParsed.explicitOrganizerText;
  const orderedSubTargets: string[] = [
    ...(prioritizeEvents ? [...links.events, ...links.portfolio] : []),
    ...links.contact,
    ...links.about,
    ...links.privacy,
    ...links.events,
    ...links.portfolio,
  ];
  for (const fp of fallbackPaths) {
    if (orderedSubTargets.every((u) => !u.toLowerCase().includes(fp))) {
      try {
        orderedSubTargets.push(new URL(fp, fetched.finalUrl).toString());
      } catch {
        // ignore
      }
    }
  }

  const needsDeepInfo =
    homeParsed.emails.length === 0 ||
    homeParsed.phones.length === 0 ||
    !homeParsed.hqAddress ||
    !homeParsed.organizerCandidate ||
    homeParsed.genericEmailsOnly;

  const uniqueTargets = Array.from(new Set(orderedSubTargets)).slice(0, Math.max(0, Math.min(needsDeepInfo ? 4 : 2, maxPages - 1 - sitemapFetched)));
  const subpages: SubpageFixture[] = [];

  if (uniqueTargets.length > 0) {
    const subResults = await Promise.allSettled(
      uniqueTargets.map((link) => pageGate(() => fetchWithTimeout(link, Math.min(timeoutMs, 3500), { signal })))
    );
    for (let i = 0; i < subResults.length; i++) {
      const settled = subResults[i];
      if (settled.status !== "fulfilled") continue;
      const sub = settled.value;
      if (sub.status >= 200 && sub.status < 400 && sub.html &&
          detectSiteState(sub.status, "", cleanText(cheerio.load(sub.html)("body").text()).slice(0, 2200)) === "ok") {
        const finalSubUrl = sub.finalUrl || uniqueTargets[i];
        subpages.push({
          url: finalSubUrl,
          source: classifySubpageSource(finalSubUrl),
          html: sub.html,
        });
      }
    }
  }

  const finalParseStarted = performance.now();
  const finalParsed = parseScrapeFromHtml(inputUrl, fetched.finalUrl, fetched.status, fetched.html, subpages);
  addScrapeMeasurement("parseMs", performance.now() - finalParseStarted);
  if (subpages.length < uniqueTargets.length || depth > 1 && !uniqueTargets.length) finalParsed.incompleteEvidence = true;
  if (signal?.aborted) return { ...finalParsed, siteState: "timeout", error: "Website budget exceeded" };
  if (sitemapHints) {
    finalParsed.headingsText = [finalParsed.headingsText, sitemapHints].filter(Boolean).join(" | ");
    if (sitemapCrawledUrl && !finalParsed.pagesCrawled.includes(sitemapCrawledUrl)) finalParsed.pagesCrawled.push(sitemapCrawledUrl);
  }

  // Depth 3: visit up to 3 external linked event domains as context (SSRF-checked)
  if (depth === 3 && links.external.length > 0 && maxPages > 1 + sitemapFetched + uniqueTargets.length) {
    const linkedEvidence = finalParsed.evidencePages?.[0]?.links || [];
    const affiliated = links.external.filter((url) => linkedEvidence.some((link) => link.url === url &&
      /\b(?:our|flagship|organi[sz]ed|owned|produced|part of|a brand of)\b/i.test(link.text + " " + link.context)));
    const externalTargets = (options.businessEvidence ? affiliated : links.external).slice(0, maxPages - 1 - sitemapFetched - uniqueTargets.length);
    const extResults = await Promise.allSettled(
      externalTargets.map((link) => pageGate(() => fetchWithTimeout(link, Math.min(timeoutMs, 4000), { signal })))
    );
    const extNotes: string[] = [];
    for (let i = 0; i < extResults.length; i++) {
      const settled = extResults[i];
      if (settled.status !== "fulfilled") continue;
      const ext = settled.value;
      if (ext.status >= 200 && ext.status < 400 && ext.html) {
        const $ext = cheerio.load(ext.html);
        $ext("script, style, noscript, svg, iframe, template").remove();
        const extTitle = cleanText($ext("title").first().text()).slice(0, 90);
        const extText = cleanText($ext("body").text()).slice(0, 1000);
        finalParsed.pagesCrawled.push(`[ext] ${ext.finalUrl || externalTargets[i]}`);
        const evidence = finalParsed.evidencePages;
        if (evidence && !evidence.some((page) => page.sourceUrl === ext.finalUrl)) {
          evidence.push(collectEvidencePage(ext.html, ext.finalUrl || externalTargets[i], "page_" + String(evidence.length + 1).padStart(2, "0")));
        }
        extNotes.push(`[Linked external site: ${extTitle}]`);
        (finalParsed.externalPageContext ||= []).push(`${ext.finalUrl || externalTargets[i]} | ${extTitle} | ${extText}`);
      }
    }
    if (extNotes.length > 0) {
      finalParsed.bodyText = `${finalParsed.bodyText}\n${extNotes.join(" ")}`.slice(0, 9600);
    }
  }

  return signal?.aborted ? { ...finalParsed, siteState: "timeout", error: "Website budget exceeded" } : finalParsed;
}
