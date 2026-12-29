import { execFile } from "node:child_process";
import { promises as dns } from "node:dns";
import path from "node:path";
import { promisify } from "node:util";
import * as cheerio from "cheerio";
import {
  FOR_SALE_PATTERNS,
  FREE_EMAIL_DOMAINS,
  PARKED_PATTERNS,
  PLACEHOLDER_PATTERNS,
} from "./keywords";
import type { CrawlDepth, ScrapeResult, UpcomingEventInfo } from "./types";
import { assertSafePublicUrl, isBlockedHostname, isPrivateOrReservedIp } from "./url-safety";
import { getRootDomain, safeHostname } from "./url-utils";

const execFileAsync = promisify(execFile);

async function fetchWithCurlCffi(
  url: string,
  timeoutMs: number
): Promise<{ status: number; finalUrl: string; html: string } | null> {
  try {
    const scriptPath = path.join(process.cwd(), "scripts", "fetch_one.py");
    const timeoutSec = Math.max(5, Math.ceil(timeoutMs / 1000)).toString();
    const { stdout } = await execFileAsync("python", [scriptPath, url, timeoutSec], {
      timeout: timeoutMs + 5000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout || "{}") as {
      ok?: boolean;
      status?: number;
      finalUrl?: string;
      html?: string;
    };
    if (parsed.ok && typeof parsed.status === "number") {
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

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,12}/g;
const PHONE_REGEX =
  /(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{3,5}(?:[\s.-]?\d{2,4})?/g;

const COUNTRY_HINTS = [
  "India",
  "USA",
  "United States",
  "UAE",
  "United Arab Emirates",
  "Dubai",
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
];

const INDIAN_STATES_CITIES: Array<{ pattern: RegExp; city?: string; state?: string; country: string }> = [
  { pattern: /\b(new\s+delhi|delhi)\b/i, city: "New Delhi", state: "Delhi", country: "India" },
  { pattern: /\b(navi\s+mumbai|vashi|cbd\s+belapur)\b/i, city: "Navi Mumbai", state: "Maharashtra", country: "India" },
  { pattern: /\b(mumbai|andheri|bkc|prabhadevi|nariman\s+point|chembur|malad)\b/i, city: "Mumbai", state: "Maharashtra", country: "India" },
  { pattern: /\b(bengaluru|bangalore|koramangala|indiranagar)\b/i, city: "Bengaluru", state: "Karnataka", country: "India" },
  { pattern: /\b(hyderabad|hitex|madhapur|banjara\s+hills|abids)\b/i, city: "Hyderabad", state: "Telangana", country: "India" },
  { pattern: /\b(chennai|madras)\b/i, city: "Chennai", state: "Tamil Nadu", country: "India" },
  { pattern: /\b(coimbatore)\b/i, city: "Coimbatore", state: "Tamil Nadu", country: "India" },
  { pattern: /\b(kolkata|calcutta)\b/i, city: "Kolkata", state: "West Bengal", country: "India" },
  { pattern: /\b(ahmedabad|isanpur|sg\s+highway)\b/i, city: "Ahmedabad", state: "Gujarat", country: "India" },
  { pattern: /\b(gandhinagar)\b/i, city: "Gandhinagar", state: "Gujarat", country: "India" },
  { pattern: /\b(pune|kasarwadi|hinjewadi)\b/i, city: "Pune", state: "Maharashtra", country: "India" },
  { pattern: /\b(greater\s+noida|knowledge\s+park)\b/i, city: "Greater Noida", state: "UP", country: "India" },
  { pattern: /\b(noida)\b/i, city: "Noida", state: "UP", country: "India" },
  { pattern: /\b(gurugram|gurgaon|udyog\s+vihar|sohna\s+rd)\b/i, city: "Gurugram", state: "Haryana", country: "India" },
  { pattern: /\b(faridabad)\b/i, city: "Faridabad", state: "Haryana", country: "India" },
  { pattern: /\b(jaipur)\b/i, city: "Jaipur", state: "Rajasthan", country: "India" },
  { pattern: /\b(thane|mira\s+road)\b/i, city: "Thane", state: "Maharashtra", country: "India" },
  { pattern: /\b(bhopal)\b/i, city: "Bhopal", state: "MP", country: "India" },
  { pattern: /\b(dubai)\b/i, city: "Dubai", state: "Dubai", country: "UAE" },
  { pattern: /\b(abu\s+dhabi)\b/i, city: "Abu Dhabi", state: "Abu Dhabi", country: "UAE" },
  { pattern: /\b(riyadh)\b/i, city: "Riyadh", state: "Riyadh", country: "Saudi Arabia" },
  { pattern: /\b(jeddah)\b/i, city: "Jeddah", state: "Makkah", country: "Saudi Arabia" },
  { pattern: /\b(london)\b/i, city: "London", state: "England", country: "UK" },
  { pattern: /\b(new\s+york)\b/i, city: "New York", state: "New York", country: "USA" },
  { pattern: /\b(singapore)\b/i, city: "Singapore", state: "", country: "Singapore" },
  { pattern: /\b(bangkok)\b/i, city: "Bangkok", state: "", country: "Thailand" },
  { pattern: /\b(kuala\s+lumpur|malaysia)\b/i, city: "", state: "", country: "Malaysia" },
  { pattern: /\b(jakarta)\b/i, city: "Jakarta", state: "Jakarta", country: "Indonesia" },
  { pattern: /\b(accra)\b/i, city: "Accra", state: "", country: "Ghana" },
  { pattern: /\b(hong\s+kong)\b/i, city: "Hong Kong", state: "", country: "Hong Kong" },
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
  /^(com|org|net|in|co|io|ai|uk|us|ae|sa|de|fr|sg|my|id|info|biz|me|online|global|events)(for|expo|contact|sales|info|call|tel|email|phone|whatsapp|website|here|today|now|click|register|book|visit|to|or|at|by|us|enquiries|inquiries)$/i;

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

  // Strip doubled/label-glued local parts (e.g. "informationinfo" -> "info", "inquirieshello" -> "hello")
  const labelPrefixes: Array<[RegExp, string]> = [
    [/^(?:general\s*)?inquiries(hello|info|contact|sales)$/, "$1"],
    [/^information(info|contact|hello)$/, "$1"],
    [/^email(info|hello|contact|success|sales|support)$/, "$1"],
    [/^(partnerships)\1$/, "$1"],
    [/^(press)\1$/, "$1"],
    [/^(info)\1$/, "$1"],
    [/^(contact)\1$/, "$1"],
    [/^(hello)\1$/, "$1"],
    [/^(sales)\1$/, "$1"],
  ];
  for (const [re, rep] of labelPrefixes) {
    if (re.test(local)) {
      local = local.replace(re, rep);
    }
  }

  // Fix HTML-concatenated TLDs like "gmail.comfor" or "gmail.comexpo"
  // without corrupting valid modern ICANN TLDs like .international, .company, .network, .design.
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
  if (NOISE_EMAIL_SUBSTRINGS.some((s) => email.includes(s))) return null;
  if (/^(test|user|name|yourname|email)@(test|address|domain|email)\./.test(email)) return null;
  return email;
}

function extractEmailsFromScope(
  $: cheerio.CheerioAPI,
  scope: cheerio.Cheerio<any> | null,
  rawText: string
): string[] {
  const found = new Set<string>();
  const mailLinks = scope ? scope.find('a[href^="mailto:"]') : $('a[href^="mailto:"]');
  mailLinks.each((_, el) => {
    const href = $(el).attr("href") || "";
    const cleaned = cleanEmail(href);
    if (cleaned) found.add(cleaned);
  });

  const matches = rawText.match(EMAIL_REGEX) || [];
  for (const m of matches) {
    const cleaned = cleanEmail(m);
    if (cleaned) found.add(cleaned);
  }

  return Array.from(found).slice(0, 12);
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
  // Strip stray unbalanced closing parenthesis like "+91 11) 23353353"
  if (!trimmed.includes("(") && trimmed.includes(")")) {
    trimmed = trimmed.replace(/\)/g, "");
  }
  // Reject values starting with a dash or containing letters
  if (!trimmed || /^[-–—]/.test(trimmed) || /[a-zA-Z]/.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, "");
  // Reasonable phone length (exclude short IDs/years/extensions/zip codes)
  if (digits.length < 10 || digits.length > 15) return null;
  // Filter obvious date ranges, agenda times (e.g. "2026 0830-0930"), or repeated digits
  if (/^(\d)\1{7,}$/.test(digits)) return null;
  if (/^(19|20)\d{2}\s+\d{4}\s*[-–]\s*\d{4}$/.test(trimmed)) return null;
  if (/^(19|20)\d{2}(19|20)\d{2}/.test(digits)) return null;
  if (/^\d{4}\s*[-–]\s*\d{4}$/.test(trimmed)) return null;
  if (/^00\d{2}-/.test(trimmed)) return null;
  // Reject unformatted 13-15 digit IDs / Unix ms timestamps / VAT/CR numbers
  if (!trimmed.startsWith("+") && !/[\s()-]/.test(trimmed) && digits.length >= 13) return null;
  // Reject obvious Unix millisecond timestamps (16/17/18 + 11 digits)
  if (/^1[678]\d{11}$/.test(digits)) return null;
  return trimmed;
}

function extractPhonesFromScope(
  $: cheerio.CheerioAPI,
  scope: cheerio.Cheerio<any> | null,
  rawText: string
): string[] {
  const found = new Set<string>();
  const seenDigits = new Set<string>();
  const telLinks = scope ? scope.find('a[href^="tel:"]') : $('a[href^="tel:"]');

  telLinks.each((_, el) => {
    const href = $(el).attr("href") || "";
    const cleaned = cleanPhone(href);
    if (cleaned) {
      const digits = cleaned.replace(/\D/g, "");
      if (!seenDigits.has(digits)) {
        seenDigits.add(digits);
        found.add(cleaned);
      }
    }
  });

  // Only match likely phone strings with +, spaces, dashes, or parentheses
  const matches = rawText.match(PHONE_REGEX) || [];
  for (const m of matches) {
    if (!/[+\s()-]/.test(m) && m.replace(/\D/g, "").length < 10) continue;
    // Skip pure decimal or date strings
    if (/\d{1,2}\/\d{1,2}\/\d{2,4}/.test(m)) continue;
    if (/^\d{4}\s*-\s*\d{4}$/.test(m.trim())) continue;
    const cleaned = cleanPhone(m);
    if (cleaned) {
      const digits = cleaned.replace(/\D/g, "");
      if (digits.length >= 10 && !seenDigits.has(digits)) {
        seenDigits.add(digits);
        found.add(cleaned);
      }
    }
  }

  return Array.from(found).slice(0, 8);
}

export function sanitizeAddress(raw: string): string {
  const cleaned = raw
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length < 10) return "";
  // Reject JS, HTML, nav menus, cookie banners, forms, or CTA boilerplate
  if (
    /[{}();=<>\[\]↗→•]{1,}|function\s*\(|var\s+\w+\s*=|return\s+(false|true)|emailfld|indexof|document\.|window\.|cookies|captcha|all rights reserved|subscribe|privacy policy|phone number \(optional\)|book a live walkthrough|online registration & abstract|get directions|schedule pick a time|quick links|opening hours|contact person|exhibitor feedback|photo gallery|video gallery|copyright\s*©/i.test(
      cleaned
    )
  ) {
    return "";
  }
  // Require at least one real street/postal indicator so random prose isn't saved as Address
  const hasAddressSignal =
    /\b(\d{5,6}|floor|road|rd\.?|street|st\.?|marg|sector|plot|tower|plaza|complex|house|building|suite|avenue|ave\.?|nagar|phase|block|bhawan|bldg|lane|highway|hwy|park)\b/i.test(
      cleaned
    );
  if (!hasAddressSignal) return "";
  return cleaned.slice(0, 140);
}

function extractLocationHints(text: string): {
  city: string;
  state: string;
  country: string;
  address: string;
} {
  let city = "";
  let state = "";
  let country = "";
  let address = "";

  for (const hint of INDIAN_STATES_CITIES) {
    if (hint.pattern.test(text)) {
      if (!city && hint.city) city = hint.city;
      if (!state && hint.state) state = hint.state;
      if (!country) country = hint.country;
      break;
    }
  }

  if (!country) {
    for (const c of COUNTRY_HINTS) {
      const re = new RegExp(`\\b${c.replace(/\s+/g, "\\s+")}\\b`, "i");
      if (re.test(text)) {
        country = c === "United States" ? "USA" : c === "United Kingdom" ? "UK" : c === "United Arab Emirates" ? "UAE" : c;
        break;
      }
    }
  }

  // Try to capture a short clean address snippet near an address/office keyword
  const addressMatch = text.match(
    /(?:address|office|headquarters|venue|registered office)[:\s-]*([^\n]{12,140})/i
  );
  if (addressMatch && addressMatch[1]) {
    address = sanitizeAddress(addressMatch[1]);
  }

  return { city, state, country, address };
}

function detectSiteState(
  httpStatus: number | null,
  title: string,
  bodyText: string
): ScrapeResult["siteState"] {
  if (httpStatus === 403 || httpStatus === 401 || httpStatus === 429) {
    return "blocked";
  }
  if (httpStatus === 404 || httpStatus === 410 || (httpStatus && httpStatus >= 500)) {
    return "dead";
  }

  const sample = `${title}\n${bodyText.slice(0, 1800)}`;
  if (FOR_SALE_PATTERNS.some((re) => re.test(sample))) return "for_sale";
  if (PARKED_PATTERNS.some((re) => re.test(sample))) return "parked";
  if (bodyText.length < 300 && PLACEHOLDER_PATTERNS.some((re) => re.test(sample))) {
    return "placeholder";
  }
  if (
    /just a moment|attention required|cloudflare|verify you are human|access denied|robot check/i.test(
      `${title} ${bodyText.slice(0, 500)}`
    ) &&
    bodyText.length < 1500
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

const MAX_HTML_BYTES = 300_000;

async function readStreamCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const txt = await res.text();
    return txt.length > maxBytes ? txt.slice(0, maxBytes) : txt;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let bytesRead = 0;
  let result = "";
  try {
    while (bytesRead < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - bytesRead;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      bytesRead += chunk.byteLength;
      result += decoder.decode(chunk, { stream: true });
    }
    result += decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
  return result;
}

const MAX_REDIRECT_HOPS = 5;

async function fetchWithTimeout(
  url: string,
  timeoutMs: number
): Promise<{ status: number; finalUrl: string; html: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let currentUrl = url;

  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      // Validate protocol, hostname, AND resolved DNS IPs on initial request & EVERY redirect hop
      await assertSafePublicUrl(currentUrl);

      const res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Cache-Control": "no-cache",
        },
      });

      if (res.status >= 300 && res.status < 400) {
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
      if (!contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
        await res.body?.cancel().catch(() => {});
        return { status: res.status, finalUrl: currentUrl, html: "" };
      }
      // Stream HTML and stop at 300 KB so huge pages never blow up RAM or latency
      const html = await readStreamCapped(res, MAX_HTML_BYTES);
      return { status: res.status, finalUrl: currentUrl, html };
    }
    throw new Error("Too many redirects");
  } finally {
    clearTimeout(timer);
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

    if (
      types.some((t) =>
        /organization|corporation|localbusiness|eventorganizer|association/i.test(t)
      )
    ) {
      if (!out.orgName && typeof obj.name === "string" && obj.name.trim().length <= 80) {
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
        else if (!out.country && addr.addressCountry && typeof (addr.addressCountry as Record<string, unknown>).name === "string") {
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
          out.address = parts.join(", ").slice(0, 140);
        }
      }
    }

    if (types.some((t) => /event/i.test(t) && !/organizer/i.test(t))) {
      const startDate = typeof obj.startDate === "string" ? obj.startDate.slice(0, 10) : "";
      const endDate = typeof obj.endDate === "string" ? obj.endDate.slice(0, 10) : "";
      const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 90) : "";
      const isFuture = !startDate || startDate >= nowIso;
      if (name && isFuture && out.upcomingEvents.length < 5) {
        let locName = "";
        const loc = obj.location as Record<string, unknown> | undefined;
        if (loc && typeof loc === "object") {
          if (typeof loc.name === "string") locName = loc.name.trim();
          const lAddr = loc.address as Record<string, unknown> | undefined;
          if (!locName && lAddr && typeof lAddr.addressLocality === "string") {
            locName = lAddr.addressLocality.trim();
          }
        }
        out.upcomingEvents.push({
          name,
          startDate,
          endDate,
          location: locName,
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

function findSecondaryLinks(
  $: cheerio.CheerioAPI,
  baseUrl: string,
  depth: CrawlDepth = 2
): { internal: string[]; external: string[] } {
  const contactLinks: string[] = [];
  const eventLinks: string[] = [];
  const portfolioLinks: string[] = [];
  const aboutLinks: string[] = [];
  const externalLinks: string[] = [];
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
          externalLinks.push(resolved.toString());
        }
        return;
      }

      const isContact =
        /contact|reach-us|get-in-touch/i.test(href) || /\bcontact\b|\breach us\b/.test(label);
      const isEvents =
        /events?|exhibitors?|upcoming|calendar|shows?|editions?|expo/i.test(href) ||
        /\bupcoming\b|\bevents\b|\bexhibitors?\b|\bshows\b|\bexpo\b/.test(label);
      const isPortfolio =
        /portfolio|our-work|brands|subsidiar|division/i.test(href) ||
        /\bportfolio\b|\bour shows\b|\bour brands\b|\bour events\b/.test(label);
      const isAbout = /about|who-we-are|organizer|organiser/i.test(href) || /\babout\b/.test(label);
      if (!isContact && !isEvents && !isPortfolio && !isAbout) return;

      seen.add(key);
      if (isContact) contactLinks.push(resolved.toString());
      else if (isEvents) eventLinks.push(resolved.toString());
      else if (isPortfolio) portfolioLinks.push(resolved.toString());
      else aboutLinks.push(resolved.toString());
    } catch {
      // ignore invalid URLs
    }
  });

  if (depth === 1) return { internal: [], external: [] };

  const internal = [
    ...contactLinks.slice(0, 2),
    ...eventLinks.slice(0, 2),
    ...portfolioLinks.slice(0, 1),
    ...aboutLinks.slice(0, 1),
  ].slice(0, 5);

  return { internal, external: depth === 3 ? externalLinks.slice(0, 3) : [] };
}

export async function scrapeWebsite(
  inputUrl: string,
  timeoutMs = 6000,
  depth: CrawlDepth = 2
): Promise<ScrapeResult> {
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

  let fetched: { status: number; finalUrl: string; html: string } | null = null;
  let lastError = "";

  // Block literal private/local/metadata hostnames immediately (SSRF protection)
  if (isBlockedHostname(domain)) {
    return {
      ...baseResult,
      siteState: "blocked",
      error: "Blocked private or local address",
    };
  }

  // Fast DNS pre-check (<100ms) — also checks alternate www/bare host and blocks private IPs
  let dnsReachable = false;
  let blockedByPrivateIp = false;
  const hostVariants = [domain];
  if (domain.startsWith("www.")) hostVariants.push(domain.slice(4));
  else hostVariants.push(`www.${domain}`);

  for (const h of hostVariants) {
    try {
      const records = await dns.lookup(h, { all: true });
      if (records.some((r) => isPrivateOrReservedIp(r.address))) {
        blockedByPrivateIp = true;
        break;
      }
      if (records.length > 0) {
        dnsReachable = true;
        break;
      }
    } catch {
      // try next variant
    }
  }
  if (blockedByPrivateIp) {
    return {
      ...baseResult,
      siteState: "blocked",
      error: "Blocked private or reserved IP",
    };
  }
  if (!dnsReachable) {
    return {
      ...baseResult,
      siteState: "dead",
      error: "DNS not found (ENOTFOUND)",
    };
  }

  // Try URL variants: original, http fallback, and www/bare alternate
  const attempts = [inputUrl];
  if (inputUrl.startsWith("https://")) {
    attempts.push(inputUrl.replace(/^https:\/\//, "http://"));
  }
  const parsedIn = (() => {
    try {
      return new URL(inputUrl);
    } catch {
      return null;
    }
  })();
  if (parsedIn) {
    const altHost = parsedIn.hostname.startsWith("www.")
      ? parsedIn.hostname.slice(4)
      : `www.${parsedIn.hostname}`;
    attempts.push(`${parsedIn.protocol}//${altHost}${parsedIn.pathname === "/" ? "" : parsedIn.pathname}${parsedIn.search}`);
  }
  const uniqueAttempts = Array.from(new Set(attempts));

  let timedOutOnFirst = false;
  for (let idx = 0; idx < uniqueAttempts.length; idx++) {
    const url = uniqueAttempts[idx];
    try {
      const res = await fetchWithTimeout(url, idx === 0 ? timeoutMs : Math.min(timeoutMs, 4000));
      fetched = res;
      // Stop immediately on usable HTML or explicit bot-block (jump straight to curl_cffi)
      if (
        (res.status >= 200 && res.status < 400 && res.html.length > 300) ||
        res.status === 401 ||
        res.status === 403 ||
        res.status === 429
      ) {
        break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastError = msg;
      if (/^Blocked (private|non-HTTP)/i.test(msg)) {
        return {
          ...baseResult,
          siteState: "blocked",
          error: msg,
        };
      }
      if (msg.toLowerCase().includes("abort")) {
        baseResult.siteState = "timeout";
        timedOutOnFirst = true;
        // Don't burn another 8-16s retrying alternate hosts after a hard timeout
        break;
      }
    }
  }

  // Trigger curl_cffi Chrome TLS fallback ONLY for real bot blocks / 503 / tiny JS shells (skip hard timeouts!)
  const needsCffiFallback =
    !timedOutOnFirst &&
    (!fetched ||
      fetched.status === 401 ||
      fetched.status === 403 ||
      fetched.status === 429 ||
      fetched.status === 503 ||
      fetched.html.length < 250);
  if (needsCffiFallback) {
    const cffiRes = await fetchWithCurlCffi(inputUrl, 6000);
    if (cffiRes && cffiRes.html.length > (fetched?.html.length || 0)) {
      fetched = cffiRes;
    }
  }

  if (!fetched) {
    return {
      ...baseResult,
      error: lastError || "Could not reach website",
      siteState: baseResult.siteState === "timeout" ? "timeout" : "dead",
    };
  }

  baseResult.httpStatus = fetched.status;
  baseResult.finalUrl = fetched.finalUrl;
  baseResult.finalDomain = safeHostname(fetched.finalUrl);
  baseResult.redirected =
    getRootDomain(baseResult.finalDomain) !== getRootDomain(baseResult.domain);
  baseResult.pagesCrawled.push(fetched.finalUrl);
  baseResult.reachable = fetched.status >= 200 && fetched.status < 400;

  if (!fetched.html) {
    baseResult.siteState = detectSiteState(fetched.status, "", "");
    return baseResult;
  }

  const $ = cheerio.load(fetched.html);

  // 1) Extract JSON-LD structured data & Open Graph BEFORE stripping <script> tags!
  const jsonLd = parseJsonLd($, fetched.finalUrl);
  const ogSiteName = cleanText(
    $('meta[property="og:site_name"]').attr("content") || ""
  ).slice(0, 80);

  // 2) Strip scripts/styles/noscript/svg FIRST so JS/CSS never leaks into footer/copyright/address!
  $("script, style, noscript, svg, iframe, template").remove();

  // Add whitespace separators after inline/block tags so adjacent text doesn't glue emails/words together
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

  // Extract footer from cleaned DOM
  const footerSelectors = [
    "footer",
    "[role='contentinfo']",
    ".footer",
    "#footer",
    ".site-footer",
    ".main-footer",
  ];
  const footerChunks: string[] = [];
  let footerEmails: string[] = [];
  let footerPhones: string[] = [];

  for (const sel of footerSelectors) {
    const el = $(sel);
    if (el.length > 0) {
      const fText = cleanText(el.text());
      if (fText.length > 10) footerChunks.push(fText);
      footerEmails.push(...extractEmailsFromScope($, el, el.text()));
      footerPhones.push(...extractPhonesFromScope($, el, el.text()));
    }
  }

  const footerText = cleanText(Array.from(new Set(footerChunks)).join(" | ")).slice(0, 2200);
  footerEmails = Array.from(new Set(footerEmails));
  footerPhones = Array.from(new Set(footerPhones));

  // Find copyright line (often names the actual parent organizer!)
  const copyrightMatch = (footerText || $("body").text()).match(
    /(?:©|copyright|\(c\))\s*(?:20\d{2}\s*[-–]?\s*)?(?:20\d{2}\s*)?([^\n|•]{3,90})/i
  );
  const copyrightText = copyrightMatch ? cleanText(copyrightMatch[1]).slice(0, 90) : "";

  // Extract secondary internal (+ optional external for depth=3) links
  const secondaryLinks = findSecondaryLinks($, fetched.finalUrl, depth);

  const fullBodyRaw = $("body").text();
  const bodyText = cleanText(fullBodyRaw).slice(0, 7500);

  const siteState = detectSiteState(fetched.status, title, bodyText);
  baseResult.title = title.slice(0, 180);
  baseResult.ogSiteName = ogSiteName;
  baseResult.metaDescription = metaDescription.slice(0, 400);
  baseResult.headingsText = headingsText;
  baseResult.bodyText = bodyText;
  baseResult.footerText = footerText;
  baseResult.copyrightText = copyrightText;
  baseResult.jsonLdOrgName = jsonLd.orgName;
  baseResult.jsonLdAddress = jsonLd.address;
  baseResult.jsonLdCity = jsonLd.city;
  baseResult.jsonLdState = jsonLd.state;
  baseResult.jsonLdCountry = jsonLd.country;
  baseResult.upcomingEvents = [...jsonLd.upcomingEvents];
  baseResult.siteState = siteState;

  let allEmails = Array.from(
    new Set([...jsonLd.emails, ...footerEmails, ...extractEmailsFromScope($, null, fullBodyRaw)])
  );
  let allPhones = Array.from(
    new Set([...jsonLd.phones, ...footerPhones, ...extractPhonesFromScope($, null, fullBodyRaw)])
  );
  let contactLocationText = footerText;
  let extraBodyChunks: string[] = [];

  // Level 2+: internal contact/events/portfolio/about pages (+ fallback /contact-us, /contact)
  if (depth >= 2 && siteState === "ok") {
    const subTargets = [...secondaryLinks.internal];
    if (allEmails.length === 0 && subTargets.every((l) => !/contact/i.test(l))) {
      try {
        subTargets.unshift(new URL("/contact-us", fetched.finalUrl).toString());
        subTargets.push(new URL("/contact", fetched.finalUrl).toString());
      } catch {
        // ignore
      }
    }

    const targets = Array.from(new Set(subTargets)).slice(0, allEmails.length === 0 ? 4 : 2);
    // Fast-path: skip extra subpage fetches when homepage already has email + phone + rich text
    const needsSubpages =
      allEmails.length === 0 || allPhones.length === 0 || bodyText.length < 1200;
    if (targets.length > 0 && needsSubpages) {
      const subResults = await Promise.allSettled(
        targets.map((link) => fetchWithTimeout(link, Math.min(timeoutMs, 4000)))
      );
      for (let i = 0; i < subResults.length; i++) {
        const settled = subResults[i];
        if (settled.status !== "fulfilled") continue;
        const sub = settled.value;
        if (sub.status >= 200 && sub.status < 400 && sub.html) {
          const $sub = cheerio.load(sub.html);
          const subLd = parseJsonLd($sub, sub.finalUrl || targets[i]);
          if (!baseResult.jsonLdOrgName && subLd.orgName) baseResult.jsonLdOrgName = subLd.orgName;
          if (!baseResult.jsonLdCity && subLd.city) baseResult.jsonLdCity = subLd.city;
          if (!baseResult.jsonLdState && subLd.state) baseResult.jsonLdState = subLd.state;
          if (!baseResult.jsonLdCountry && subLd.country) baseResult.jsonLdCountry = subLd.country;
          if (!baseResult.jsonLdAddress && subLd.address) baseResult.jsonLdAddress = subLd.address;
          for (const ev of subLd.upcomingEvents) {
            if (baseResult.upcomingEvents.length < 5 && !baseResult.upcomingEvents.some((x) => x.name === ev.name)) {
              baseResult.upcomingEvents.push(ev);
            }
          }
          $sub("script, style, noscript, svg, iframe, template").remove();
          $sub("br, p, div, li, td, th, h1, h2, h3, h4, span, a").after(" ");
          const subText = $sub("body").text();
          baseResult.pagesCrawled.push(sub.finalUrl || targets[i]);
          allEmails = Array.from(new Set([...allEmails, ...subLd.emails, ...extractEmailsFromScope($sub, null, subText)]));
          allPhones = Array.from(new Set([...allPhones, ...subLd.phones, ...extractPhonesFromScope($sub, null, subText)]));
          const cleanedSub = cleanText(subText).slice(0, 1800);
          if (/contact/i.test(targets[i])) {
            contactLocationText = `${contactLocationText}\n${cleanedSub}`;
          }
          if (/events?|show|expo|portfolio|about/i.test(targets[i])) {
            extraBodyChunks.push(cleanedSub.slice(0, 900));
          }
        }
      }
    }
  }

  // Level 3: external linked event/brand sites (tagged as external context — cannot prove ownership alone!)
  if (depth === 3 && siteState === "ok" && secondaryLinks.external.length > 0) {
    const extResults = await Promise.allSettled(
      secondaryLinks.external.map((link) => fetchWithTimeout(link, Math.min(timeoutMs, 4500)))
    );
    for (let i = 0; i < extResults.length; i++) {
      const settled = extResults[i];
      if (settled.status !== "fulfilled") continue;
      const ext = settled.value;
      if (ext.status >= 200 && ext.status < 400 && ext.html) {
        const $ext = cheerio.load(ext.html);
        $ext("script, style, noscript, svg, iframe, template").remove();
        const extTitle = cleanText($ext("title").first().text()).slice(0, 90);
        const extUrl = ext.finalUrl || secondaryLinks.external[i];
        baseResult.pagesCrawled.push(`[ext] ${extUrl}`);
        extraBodyChunks.push(`[Linked external site: ${extTitle}]`);
      }
    }
  }

  if (extraBodyChunks.length > 0) {
    baseResult.bodyText = `${baseResult.bodyText}\n${extraBodyChunks.join(" ")}`.slice(0, 8800);
  }

  baseResult.footerEmails = footerEmails.slice(0, 8);
  baseResult.footerPhones = footerPhones.slice(0, 6);
  baseResult.emails = allEmails.slice(0, 10);
  baseResult.phones = allPhones.slice(0, 8);

  // Strict trust-ordered location extraction: JSON-LD PostalAddress -> Footer/Contact -> Meta/Body
  const footerLoc = extractLocationHints(contactLocationText);
  const fallbackLoc = extractLocationHints(`${metaDescription}\n${bodyText.slice(0, 1200)}`);
  baseResult.city = baseResult.jsonLdCity || footerLoc.city || fallbackLoc.city;
  baseResult.state = baseResult.jsonLdState || footerLoc.state || fallbackLoc.state;
  baseResult.country = baseResult.jsonLdCountry || footerLoc.country || fallbackLoc.country;
  baseResult.address = baseResult.jsonLdAddress || footerLoc.address || fallbackLoc.address;

  // Domain vs Footer/All Email mismatch check (key rule from Meta AI chat!)
  const siteRoot = getRootDomain(baseResult.finalDomain || baseResult.domain);
  const emailsToCompare = baseResult.footerEmails.length > 0 ? baseResult.footerEmails : baseResult.emails;
  const mismatchedDomains = new Set<string>();
  let freeEmailCount = 0;
  let corpEmailCount = 0;

  for (const email of emailsToCompare) {
    const emailDomain = getRootDomain(email);
    if (!emailDomain) continue;
    if (FREE_EMAIL_DOMAINS.has(emailDomain)) {
      freeEmailCount++;
      continue;
    }
    corpEmailCount++;
    if (emailDomain !== siteRoot) {
      mismatchedDomains.add(emailDomain);
    }
  }

  baseResult.mismatchedEmailDomains = Array.from(mismatchedDomains);
  baseResult.emailDomainMismatch = baseResult.mismatchedEmailDomains.length > 0;
  baseResult.genericEmailsOnly = corpEmailCount === 0 && freeEmailCount > 0;

  return baseResult;
}
