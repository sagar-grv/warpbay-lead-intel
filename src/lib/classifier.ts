import pLimit from "p-limit";
import { z } from "zod";
import { NEGATIVE_KEYWORD_CATEGORIES, POSITIVE_ORGANIZER_SIGNALS } from "./keywords";
import type { AnalyzedRow, LLMConfig, NegativeSignalHit, ScrapeResult } from "./types";
import { getRootDomain } from "./url-utils";

// Independent concurrency gates per provider so Gemini never waits behind Groq (doubles throughput!)
const groqGate = pLimit(2);
const geminiGate = pLimit(3);
const otherGate = pLimit(2);
let autoTurnCounter = 0;

const LLMClassificationSchema = z.object({
  companyOrEventName: z.string().default(""),
  type: z.string().default("Unknown"),
  eventType: z.string().default(""),
  score: z.number().min(0).max(100),
  organizerName: z.string().default(""),
  city: z.string().default(""),
  state: z.string().default(""),
  country: z.string().default(""),
  address: z.string().default(""),
  notes: z.string().default(""),
  evidenceQuote: z.string().default(""),
});

export function verifyQuoteInSource(quote: string, scrape: ScrapeResult): boolean {
  const cleaned = quote.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (cleaned.length < 10) return false;
  const corpus = `${scrape.title} ${scrape.ogSiteName} ${scrape.metaDescription} ${scrape.headingsText} ${scrape.bodyText} ${scrape.footerText}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ");
  if (corpus.includes(cleaned)) return true;
  const words = cleaned.split(" ").filter((w) => w.length > 2);
  if (words.length < 3) return false;
  const matched = words.filter((w) => corpus.includes(w)).length;
  return matched / words.length >= 0.8;
}

export function capScoreByTypeAndNotes(score: number, type: string, notes: string): number {
  let finalScore = Math.max(0, Math.min(100, Math.round(score)));
  const lowerType = type.toLowerCase();
  const lowerNotes = notes.toLowerCase();

  if (
    /dead|for sale|expired|parked|placeholder/.test(lowerType) ||
    /domain for sale|domain expired|domain auction|inactive or placeholder|insufficient data|website down/.test(
      lowerNotes
    )
  ) {
    return Math.min(finalScore, 10);
  }

  // Never cap genuine Organizer or hybrid Organizer labels (e.g. "Organizer + agency", "Venue + Organizer")
  if (/\borgani[sz]er\b/.test(lowerType) && !/not\s+(an?\s+)?organi[sz]er/.test(lowerType)) {
    return finalScore;
  }

  if (
    /(event agency|event-service|marketing\/?pr agency|marketing agency|pr agency|stall fabrication|av\/?event-tech supplier|av supplier|venue\/?hospitality|^venue$|dmc|travel agency|training|education|directory|media\/directory|ngo\/?govt|wedding\/?social|b2c entertainment|product\/?service company|exhibitor\/?participant)/.test(
      lowerType
    ) ||
    /not an (event )?organizer|not a (b2b|trade show)( expo)? organizer|no b2b trade show focus|no organizer signals|pco\/mice planner|for clients|for overseas organi[sz]ers/.test(
      lowerNotes
    )
  ) {
    return Math.min(finalScore, 32);
  }

  return finalScore;
}

export function detectSignals(scrape: ScrapeResult): {
  positiveSignals: string[];
  positiveWeight: number;
  negativeSignals: NegativeSignalHit[];
  negativePenalty: number;
  primaryNegativeInTitle: boolean;
} {
  // Placement-weighted zones: title/headings > meta > body > footer
  const titleZone = `${scrape.title} ${scrape.ogSiteName} ${scrape.headingsText}`.toLowerCase();
  const metaZone = scrape.metaDescription.toLowerCase();
  const bodyZone = scrape.bodyText.toLowerCase();
  const footerZone = scrape.footerText.toLowerCase();
  const fullHaystack = `${titleZone} ${metaZone} ${bodyZone} ${footerZone}`;

  const positiveSignals: string[] = [];
  let positiveWeight = 0;

  // Very strong: JSON-LD future Event structured data directly on the site
  if (scrape.upcomingEvents && scrape.upcomingEvents.length > 0) {
    positiveSignals.push("json-ld:Event");
    positiveWeight += 28;
  }

  for (const sig of POSITIVE_ORGANIZER_SIGNALS) {
    if (titleZone.includes(sig.phrase)) {
      positiveSignals.push(sig.phrase);
      positiveWeight += Math.round(sig.weight * 1.5);
    } else if (metaZone.includes(sig.phrase)) {
      positiveSignals.push(sig.phrase);
      positiveWeight += Math.round(sig.weight * 1.25);
    } else if (bodyZone.includes(sig.phrase)) {
      positiveSignals.push(sig.phrase);
      positiveWeight += sig.weight;
    } else if (footerZone.includes(sig.phrase)) {
      positiveSignals.push(sig.phrase);
      positiveWeight += Math.round(sig.weight * 0.5);
    }
  }

  const negativeSignals: NegativeSignalHit[] = [];
  let negativePenalty = 0;
  let primaryNegativeInTitle = false;

  for (const [category, keywords] of Object.entries(NEGATIVE_KEYWORD_CATEGORIES)) {
    const matchedTitle: string[] = [];
    const matchedOther: string[] = [];
    for (const kw of keywords) {
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`\\b${escaped}\\b`, "i");
      if (re.test(titleZone)) {
        matchedTitle.push(kw);
      } else if (re.test(metaZone) || re.test(bodyZone)) {
        matchedOther.push(kw);
      }
      // Footer-only mentions are intentionally ignored for negative penalties (avoids noise)
    }
    const matched = Array.from(new Set([...matchedTitle, ...matchedOther]));
    if (matched.length > 0) {
      negativeSignals.push({ category, keywords: matched });
      const baseWeight =
        category === "Exhibition suppliers" ||
        category === "Event-service agencies and suppliers" ||
        category === "Weddings and social events" ||
        category === "Marketing, media and PR agencies" ||
        category === "AV and tech suppliers" ||
        category === "Travel and DMC" ||
        category === "Venues and hospitality"
          ? 16
          : 10;
      if (matchedTitle.length > 0) {
        primaryNegativeInTitle = true;
        negativePenalty += Math.min(matchedTitle.length * baseWeight + 14, 42);
      } else {
        negativePenalty += Math.min(matchedOther.length * (baseWeight / 2) + 6, 22);
      }
    }
  }

  // Also check JSON-LD org name as an implicit positive signal when paired with event keywords
  if (scrape.jsonLdOrgName && /expo|summit|exhibition|trade|conference/i.test(fullHaystack)) {
    positiveWeight += 6;
  }

  return {
    positiveSignals: positiveSignals.slice(0, 12),
    positiveWeight: Math.min(positiveWeight, 95),
    negativeSignals,
    negativePenalty: Math.min(negativePenalty, 80),
    primaryNegativeInTitle,
  };
}

function guessNameFromDomain(domain: string): string {
  const root = getRootDomain(domain);
  const first = root.split(".")[0] || domain;
  return first
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function sanitizeOrganizerName(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/^[©®™\s]+/, "")
    .replace(/^copyright\s*/i, "")
    .replace(/^\(c\)\s*/i, "")
    .replace(/^\d{4}\s*[-–—|•:]?\s*/, "")
    .replace(/all rights? reserved.*$/i, "")
    .replace(/privacy\s+policy.*$/i, "")
    .replace(/terms\s*(&|and)?\s*conditions.*$/i, "")
    .replace(/powered by.*$/i, "")
    .replace(/designed by.*$/i, "")
    .replace(/[\s.,|•–—-]+$/, "")
    .replace(/^[\s.,|•–—-]+/, "")
    .trim();
  if (!cleaned || cleaned.length < 2) return fallback;
  if (/^(gmail|yahoo|outlook|hotmail)$/i.test(cleaned)) return fallback;
  // Reject leaked JS code snippets or trademark/copyright boilerplate
  if (/[{}();=<>]|function\s*\(|indexof|charat|return\s+|trademark|reserved\s+20\d{2}/i.test(cleaned)) return fallback;
  return cleaned.slice(0, 80);
}

function guessOrganizerFromMismatch(scrape: ScrapeResult): string {
  const fallback = guessNameFromDomain(scrape.finalDomain || scrape.domain);
  if (scrape.emailDomainMismatch && scrape.mismatchedEmailDomains.length > 0) {
    const corp = scrape.mismatchedEmailDomains.find(
      (d) => !/^(gmail|yahoo|outlook|hotmail|rediffmail)/i.test(d)
    );
    if (corp) return guessNameFromDomain(corp);
  }
  if (scrape.jsonLdOrgName) {
    return sanitizeOrganizerName(scrape.jsonLdOrgName, fallback);
  }
  if (scrape.ogSiteName) {
    return sanitizeOrganizerName(scrape.ogSiteName, fallback);
  }
  if (scrape.copyrightText) {
    return sanitizeOrganizerName(scrape.copyrightText, fallback);
  }
  return fallback;
}

function cleanTitleName(title: string, domain: string): string {
  const fallback = guessNameFromDomain(domain);
  if (!title) return fallback;
  const split = title.split(/\s*[|–—•:]\s*/)[0]?.trim();
  if (
    split &&
    split.length >= 2 &&
    split.length <= 60 &&
    !/^(home|welcome|index|untitled|official website|main)$/i.test(split)
  ) {
    return split;
  }
  return fallback;
}

/**
 * Zero-cost deterministic classifier using the exact negative-keyword categories
 * and positive B2B organizer signals from the Meta AI specification.
 */
function classifyHeuristic(
  scrape: ScrapeResult,
  signals: ReturnType<typeof detectSignals>
): Omit<AnalyzedRow, "id" | "processedAt" | "providerUsed"> {
  const notes: string[] = [];

  if (scrape.siteState === "for_sale") {
    return {
      website: scrape.inputUrl,
      companyOrEventName: guessNameFromDomain(scrape.domain),
      type: "Domain for sale",
      eventType: "",
      score: 0,
      organizerName: "",
      emails: scrape.emails,
      phones: scrape.phones,
      address: scrape.address,
      city: scrape.city,
      state: scrape.state,
      country: scrape.country,
      notes: "Domain for sale / GoDaddy-style landing page",
      status: "dead",
      siteState: scrape.siteState,
      httpStatus: scrape.httpStatus,
      emailDomainMismatch: scrape.emailDomainMismatch,
      mismatchedEmailDomains: scrape.mismatchedEmailDomains,
      positiveSignals: [],
      negativeSignals: [],
      pagesCrawled: scrape.pagesCrawled,
    };
  }

  if (scrape.siteState === "placeholder" || scrape.siteState === "parked") {
    return {
      website: scrape.inputUrl,
      companyOrEventName: guessNameFromDomain(scrape.domain),
      type: scrape.siteState === "parked" ? "Site parked" : "Placeholder",
      eventType: "",
      score: 5,
      organizerName: "",
      emails: scrape.emails,
      phones: scrape.phones,
      address: scrape.address,
      city: scrape.city,
      state: scrape.state,
      country: scrape.country,
      notes:
        scrape.siteState === "parked"
          ? "Site parked or suspended; verify manually"
          : "Hosting placeholder / under construction",
      status: "dead",
      siteState: scrape.siteState,
      httpStatus: scrape.httpStatus,
      emailDomainMismatch: scrape.emailDomainMismatch,
      mismatchedEmailDomains: scrape.mismatchedEmailDomains,
      positiveSignals: [],
      negativeSignals: [],
      pagesCrawled: scrape.pagesCrawled,
    };
  }

  if (scrape.siteState === "blocked" || scrape.siteState === "timeout") {
    return {
      website: scrape.inputUrl,
      companyOrEventName: guessNameFromDomain(scrape.domain),
      type: "Not checked",
      eventType: "",
      score: 10,
      organizerName: "",
      emails: scrape.emails,
      phones: scrape.phones,
      address: scrape.address,
      city: scrape.city,
      state: scrape.state,
      country: scrape.country,
      notes:
        scrape.siteState === "timeout"
          ? `Site timed out (${scrape.error || "no response"}); check by hand`
          : `Blocks automated access (HTTP ${scrape.httpStatus ?? "403"}); check by hand`,
      status: "blocked",
      siteState: scrape.siteState,
      httpStatus: scrape.httpStatus,
      emailDomainMismatch: scrape.emailDomainMismatch,
      mismatchedEmailDomains: scrape.mismatchedEmailDomains,
      positiveSignals: [],
      negativeSignals: [],
      pagesCrawled: scrape.pagesCrawled,
      error: scrape.error,
    };
  }

  if (scrape.siteState === "dead") {
    return {
      website: scrape.inputUrl,
      companyOrEventName: guessNameFromDomain(scrape.domain),
      type: "Dead/blocked",
      eventType: "",
      score: 5,
      organizerName: "",
      emails: scrape.emails,
      phones: scrape.phones,
      address: scrape.address,
      city: scrape.city,
      state: scrape.state,
      country: scrape.country,
      notes: scrape.httpStatus
        ? `HTTP ${scrape.httpStatus}; dead or unreachable`
        : `Unreachable (${scrape.error || "connection failed"})`,
      status: "dead",
      siteState: scrape.siteState,
      httpStatus: scrape.httpStatus,
      emailDomainMismatch: scrape.emailDomainMismatch,
      mismatchedEmailDomains: scrape.mismatchedEmailDomains,
      positiveSignals: [],
      negativeSignals: [],
      pagesCrawled: scrape.pagesCrawled,
      error: scrape.error,
    };
  }

  // Compute score from positive organizer signals minus negative penalties.
  // Crucial rule: real B2B expos often mention "shell scheme", "booth design",
  // "stand design", "logistics", "factory" in their exhibitor manuals!
  // So when strong organizer intent exists, dampen supplier-keyword penalties.
  const strongOrganizerTerms = [
    "book a stall",
    "book your stall",
    "stall booking",
    "book a booth",
    "booth booking",
    "exhibit with us",
    "why exhibit",
    "exhibitor list",
    "exhibitor registration",
    "visitor registration",
    "delegate registration",
    "floor plan",
    "organised by",
    "organized by",
    "upcoming exhibitions",
    "trade show",
    "trade fair",
    "b2b expo",
  ];
  const strongHits = signals.positiveSignals.filter((s) =>
    strongOrganizerTerms.includes(s)
  ).length;
  const effectivePenalty = signals.primaryNegativeInTitle
    ? signals.negativePenalty
    : strongHits >= 2
    ? Math.round(signals.negativePenalty * 0.25)
    : strongHits === 1
    ? Math.round(signals.negativePenalty * 0.55)
    : signals.negativePenalty;

  let rawScore = 30 + signals.positiveWeight - effectivePenalty;
  if (strongHits >= 2 && !signals.primaryNegativeInTitle) {
    rawScore += 18;
  } else if (signals.positiveSignals.length >= 4 && signals.negativeSignals.length <= 1) {
    rawScore += 12;
  }
  const score = Math.max(5, Math.min(95, Math.round(rawScore)));

  // Infer Type & Event Type
  let type = "Unknown";
  let eventType = "";
  const topNeg = signals.negativeSignals
    .slice()
    .sort((a, b) => b.keywords.length - a.keywords.length)[0];

  if (score >= 70) {
    type = "Organizer";
    if (signals.positiveSignals.includes("trade show") || signals.positiveSignals.includes("trade fair")) {
      eventType = "trade shows";
    } else if (signals.positiveSignals.includes("b2b expo") || signals.positiveSignals.includes("expo")) {
      eventType = "B2B expo";
    } else if (signals.positiveSignals.includes("b2b summit") || signals.positiveSignals.includes("summit")) {
      eventType = "B2B summit";
    } else if (signals.positiveSignals.includes("confex")) {
      eventType = "confex";
    } else {
      eventType = "B2B conferences";
    }
  } else if (score >= 50) {
    type = topNeg?.category.includes("Media") ? "Media + Events" : "Hybrid / Verify";
    eventType = topNeg?.category.includes("Consumer") ? "consumer/events" : "events/summits";
  } else if (topNeg) {
    const map: Record<string, string> = {
      "Event-service agencies and suppliers": "Event agency",
      "Weddings and social events": "Wedding/social planner",
      "Exhibition suppliers": "Stall fabrication",
      "AV and tech suppliers": "AV/event-tech supplier",
      "Venues and hospitality": "Venue/hospitality",
      "Travel and DMC": "DMC / travel agency",
      "Marketing, media and PR agencies": "Marketing/PR agency",
      "Media, directories and listings": "Media/directory",
      "Consumer entertainment (B2C)": "B2C entertainment",
      "Education and training": "Training/education",
      "Non-profits and government": "NGO/govt",
      "Attending/sponsoring/product companies": "Product/service company",
      "Generic hosting-only signals": "Exhibitor/participant",
    };
    type = map[topNeg.category] || "Not organizer";
  } else {
    type = "Unclear (low signals)";
  }

  if (scrape.emailDomainMismatch) {
    notes.push(`Email domain differs (${scrape.mismatchedEmailDomains.join(", ")})`);
  } else if (scrape.genericEmailsOnly) {
    notes.push("Uses free email domain");
  }
  if (scrape.redirected) {
    notes.push(`Redirects to ${scrape.finalDomain}`);
  }
  if (signals.positiveSignals.length > 0) {
    notes.push(`Signals: ${signals.positiveSignals.slice(0, 3).join(", ")}`);
  }
  if (topNeg) {
    notes.push(`Neg: ${topNeg.keywords.slice(0, 2).join(", ")}`);
  }

  return {
    website: scrape.inputUrl,
    companyOrEventName: cleanTitleName(scrape.title, scrape.finalDomain || scrape.domain),
    type,
    eventType,
    score,
    organizerName: guessOrganizerFromMismatch(scrape),
    emails: scrape.emails,
    phones: scrape.phones,
    address: scrape.address,
    city: scrape.city,
    state: scrape.state,
    country: scrape.country,
    notes: notes.join("; ").slice(0, 220),
    status: "done",
    siteState: scrape.siteState,
    httpStatus: scrape.httpStatus,
    emailDomainMismatch: scrape.emailDomainMismatch,
    mismatchedEmailDomains: scrape.mismatchedEmailDomains,
    positiveSignals: signals.positiveSignals,
    negativeSignals: signals.negativeSignals,
    pagesCrawled: scrape.pagesCrawled,
  };
}

function buildLLMPrompt(scrape: ScrapeResult, signals: ReturnType<typeof detectSignals>): string {
  const negSummary = signals.negativeSignals
    .map((n) => `- ${n.category}: ${n.keywords.join(", ")}`)
    .join("\n");

  return `You are an expert B2B trade show / expo / summit / conference organizer classifier.
Analyze the scraped website data below and return ONLY valid JSON matching this schema:
{
  "companyOrEventName": string,
  "type": string, // e.g. "Organizer", "Organizer + agency", "Venue + Organizer", "Media + Events", "B2C entertainment", "Event agency", "Stall fabrication", "Marketing agency", "AV supplier", "Venue", "DMC", "Training provider", "NGO/govt", "Directory", "Dead/blocked"
  "eventType": string, // short tag like "B2B expo", "trade shows", "B2B summits", "B2B conferences", "confex", "pharma summits", "industrial expo", or "" if not organizer
  "score": number, // 0-100 probability it is a genuine B2B/trade/expo/summit/scientific conference organizer:
  //   85-95 = clear own B2B trade shows, expos, summits, or scientific/security conferences with stall/delegate booking
  //   70-84 = likely organizer/hybrid (including industry associations, export promotion councils running major trade fairs like IHGF, or bioclusters running own major expos)
  //   50-69 = media+events, chambers, awards organizers, B2C/wedding expos
  //   20-35 = event management agencies, PCO/MICE planners for clients, exhibition mgmt agencies for overseas organizers, stall fabrication, marketing/PR/AV/DMC/venue/training, B2C entertainment/comic/literature festivals
  //   0-15  = unrelated, dead, expired, parked, for-sale, or insufficient data
  // IMPORTANT: Mentioning "volunteer" (CFP/event volunteers) or "ministry" (govt support) on a conference/expo site does NOT make it an NGO/charity!
  // IMPORTANT: NEVER score 50+ if you conclude it is "not an organizer", "PCO/MICE planner", "client events", "media outlet", "directory", or "insufficient data"!
  "organizerName": string, // CRITICAL: If footer email domain differs from website domain (and is NOT a free provider like gmail/yahoo), identify the parent/actual organizer company from the email domain or footer/copyright!
  "city": string,
  "state": string,
  "country": string,
  "address": string,
  "notes": string, // concise <= 15 words. Mention if email domain differs, key upcoming editions/shows, or why not an organizer.
  "evidenceQuote": string // REQUIRED: Copy ONE short exact verbatim sentence/phrase (6-20 words) from the provided page text that proves your classification!
}

Website URL: ${scrape.inputUrl}
Final URL: ${scrape.finalUrl}
Title: ${scrape.title}
OG Site Name: ${scrape.ogSiteName || "none"}
JSON-LD Organization: ${scrape.jsonLdOrgName || "none"}
JSON-LD Upcoming Events: ${
    scrape.upcomingEvents && scrape.upcomingEvents.length > 0
      ? scrape.upcomingEvents.map((e) => `${e.name} (${e.startDate || "TBD"} @ ${e.location || "TBD"})`).join(" | ")
      : "none"
  }
Headings: ${scrape.headingsText.slice(0, 600) || "none"}
Meta Description: ${scrape.metaDescription}
Copyright/Footer snippet: ${scrape.copyrightText}
Footer Text: ${scrape.footerText.slice(0, 1200)}
Extracted Emails: ${scrape.emails.join(", ") || "none"}
Email Domain Mismatch Detected: ${scrape.emailDomainMismatch ? `YES (${scrape.mismatchedEmailDomains.join(", ")})` : "NO"}
Extracted Phones: ${scrape.phones.join(", ") || "none"}
Location hints: City=${scrape.city}, State=${scrape.state}, Country=${scrape.country}, Address=${scrape.address}

Positive Organizer Signals Found: ${signals.positiveSignals.join(", ") || "none"}
Negative Keyword Signals Found:
${negSummary || "none"}

Homepage Text Excerpt:
${scrape.bodyText.slice(0, 3200)}`;
}

function parseJsonFromLLM(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const jsonStr = fenced ? fenced[1].trim() : trimmed;
  const start = jsonStr.indexOf("{");
  const end = jsonStr.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("No JSON object found in LLM response");
  return JSON.parse(jsonStr.slice(start, end + 1));
}

async function callGemini(prompt: string, apiKey: string, model: string): Promise<z.infer<typeof LLMClassificationSchema>> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
      },
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 160)}`);
  }
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  return LLMClassificationSchema.parse(parseJsonFromLLM(text));
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callOpenAICompatible(
  endpoint: string,
  prompt: string,
  apiKey: string,
  model: string,
  extraHeaders?: Record<string, string>
): Promise<z.infer<typeof LLMClassificationSchema>> {
  const body: Record<string, unknown> = {
    model,
    temperature: 0.1,
    messages: [
      { role: "system", content: "Return strictly valid JSON only, no markdown or extra text." },
      { role: "user", content: prompt },
    ],
  };
  if (endpoint.includes("groq.com") || endpoint.includes("openrouter.ai")) {
    body.response_format = { type: "json_object" };
  }

  let lastErr = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        ...(extraHeaders || {}),
      },
      body: JSON.stringify(body),
    });
    if (res.status === 429 && attempt === 0) {
      const retryAfter = Number(res.headers.get("retry-after") || "0");
      await sleep(retryAfter > 0 ? Math.min(retryAfter * 1000, 4000) : 1800);
      continue;
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      lastErr = `LLM HTTP ${res.status}: ${errText.slice(0, 120)}`;
      throw new Error(lastErr);
    }
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content || "";
    return LLMClassificationSchema.parse(parseJsonFromLLM(text));
  }
  throw new Error(lastErr || "Rate limited");
}

export async function classifyWebsite(
  scrape: ScrapeResult,
  config: LLMConfig
): Promise<AnalyzedRow> {
  const signals = detectSignals(scrape);
  const heuristicBase = classifyHeuristic(scrape, signals);

  const baseId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();

  const geminiKey = config.geminiApiKey?.trim() || process.env.GEMINI_API_KEY?.trim() || "";
  const groqKey = config.groqApiKey?.trim() || process.env.GROQ_API_KEY?.trim() || "";
  const nvidiaKey = config.nvidiaApiKey?.trim() || process.env.NVIDIA_API_KEY?.trim() || "";
  const openrouterKey =
    config.openrouterApiKey?.trim() || process.env.OPENROUTER_API_KEY?.trim() || "";

  const geminiModel = config.geminiModel?.trim() || process.env.GEMINI_MODEL?.trim() || "gemini-flash-lite-latest";
  const groqModel = config.groqModel?.trim() || process.env.GROQ_MODEL?.trim() || "openai/gpt-oss-20b";
  const nvidiaModel = config.nvidiaModel?.trim() || process.env.NVIDIA_MODEL?.trim() || "meta/llama-3.1-8b-instruct";
  const openrouterModel =
    config.openrouterModel?.trim() ||
    process.env.OPENROUTER_MODEL?.trim() ||
    "meta-llama/llama-3.3-70b-instruct:free";

  const hasAnyKey = Boolean(geminiKey || groqKey || nvidiaKey || openrouterKey);

  // Skip LLM only for confirmed for_sale / parked / placeholder pages, heuristic-only mode, or obvious non-organizers.
  // For BLOCKED / TIMEOUT / DEAD / 503 sites: run a lightweight AI Rescue check when a key is available so
  // flagship organizers (e.g. IMTEX, ACREX, Smart Cities India, India MedTech Expo) aren't buried at score 5!
  const isUnreadableCandidate =
    !(scrape.error || "").includes("DNS not found") &&
    !(scrape.error || "").startsWith("Blocked private") &&
    (scrape.siteState === "blocked" ||
      scrape.siteState === "timeout" ||
      scrape.siteState === "dead");

  if (
    config.provider === "heuristic" ||
    scrape.siteState === "for_sale" ||
    scrape.siteState === "parked" ||
    scrape.siteState === "placeholder"
  ) {
    return {
      ...heuristicBase,
      id: baseId,
      upcomingEvents: scrape.upcomingEvents,
      providerUsed: "heuristic",
      processedAt: now,
    };
  }

  if (isUnreadableCandidate && hasAnyKey) {
    const rescuePrompt = `A scraper could NOT fully read this website (HTTP=${scrape.httpStatus ?? "none"}, state=${scrape.siteState}, error=${scrape.error || "blocked"}).
Known evidence:
- URL: ${scrape.inputUrl}
- Domain: ${scrape.domain}
- Partial title: ${scrape.title || "none"}
- Partial emails found: ${scrape.emails.join(", ") || "none"}
- Partial phones found: ${scrape.phones.join(", ") || "none"}
- Location hint: ${[scrape.city, scrape.state, scrape.country].filter(Boolean).join(", ") || "none"}

Task: Determine whether this domain is a REAL, well-known B2B trade show / expo / conference / summit organizer whose site simply blocked scraping or was temporarily down — OR if it is an unknown, dead, unrelated, or agency site.
STRICT SAFETY RULES:
- Return ONLY valid JSON matching the schema below.
- Do NOT invent emails, phones, or street addresses (leave city/state/country/address empty unless confident from domain knowledge).
- If it IS a known real B2B organizer (e.g. flagship expo/trade show/council show), set score 65-78 and type="Organizer (verify)" so a human reviews it instead of burying it at 5.
- If it is a known agency/supplier/venue/software/media site, set score 20-35 and the appropriate type.
- If unknown/dead/unrelated, set score 0-12 and type="Not checked" or "Dead/blocked".

Schema:
{
  "companyOrEventName": string,
  "type": string,
  "eventType": string,
  "score": number,
  "organizerName": string,
  "city": string,
  "state": string,
  "country": string,
  "address": "",
  "notes": string // Start with "AI rescue (site ${scrape.siteState}): ..." and keep <= 16 words
}`;

    const rescueOrder: Array<"gemini" | "groq"> =
      config.provider === "groq" ? ["groq", "gemini"] : ["gemini", "groq"];

    const runRescue = async (order: Array<"gemini" | "groq">): Promise<AnalyzedRow> => {
      for (const p of order) {
        try {
          let parsed: z.infer<typeof LLMClassificationSchema> | null = null;
          let label = "";
          if (p === "gemini" && geminiKey) {
            parsed = await callGemini(rescuePrompt, geminiKey, geminiModel);
            label = `gemini-rescue (${geminiModel})`;
          } else if (p === "groq" && groqKey) {
            parsed = await callOpenAICompatible(
              "https://api.groq.com/openai/v1/chat/completions",
              rescuePrompt,
              groqKey,
              groqModel
            );
            label = `groq-rescue (${groqModel})`;
          }
          if (parsed) {
            const safeScore = Math.max(0, Math.min(78, Math.round(parsed.score)));
            return {
              ...heuristicBase,
              id: baseId,
              companyOrEventName: parsed.companyOrEventName?.trim() || heuristicBase.companyOrEventName,
              type: parsed.type?.trim() || heuristicBase.type,
              eventType: parsed.eventType?.trim() || "",
              score: safeScore,
              organizerName: sanitizeOrganizerName(parsed.organizerName || "", heuristicBase.organizerName),
              city: heuristicBase.city || parsed.city?.trim() || "",
              state: heuristicBase.state || parsed.state?.trim() || "",
              country: heuristicBase.country || parsed.country?.trim() || "",
              notes: parsed.notes?.trim() || `AI rescue (${scrape.siteState}); verify manually.`,
              status: safeScore >= 50 ? "done" : heuristicBase.status,
              quoteVerified: false,
              providerUsed: label,
              processedAt: now,
            };
          }
        } catch {
          // try next rescue provider
        }
      }
      return {
        ...heuristicBase,
        id: baseId,
        providerUsed: "heuristic",
        fallbackReason: scrape.siteState,
        processedAt: now,
      };
    };

    const primaryRescueGate =
      rescueOrder[0] === "gemini" && geminiKey ? geminiGate : groqGate;
    return primaryRescueGate(() => runRescue(rescueOrder));
  }

  // Fast-path: skip LLM on obvious low-confidence non-organizers
  const onlySoftGovtVolunteer =
    signals.negativeSignals.length === 1 &&
    signals.negativeSignals[0].category === "Non-profits and government" &&
    signals.negativeSignals[0].keywords.every((k) => k === "volunteer" || k === "ministry");

  const obviousNonOrganizer =
    !onlySoftGovtVolunteer &&
    signals.positiveSignals.length === 0 &&
    signals.negativeSignals.length > 0 &&
    heuristicBase.score <= 20;

  if (scrape.siteState !== "ok" || obviousNonOrganizer) {
    return {
      ...heuristicBase,
      id: baseId,
      upcomingEvents: scrape.upcomingEvents,
      providerUsed: "heuristic",
      processedAt: now,
    };
  }

  const prompt = buildLLMPrompt(scrape, signals);

  const providerOrder: Array<"groq" | "gemini" | "nvidia" | "openrouter"> =
    config.provider === "groq"
      ? ["groq"]
      : config.provider === "gemini"
      ? ["gemini"]
      : config.provider === "nvidia"
      ? ["nvidia"]
      : config.provider === "openrouter"
      ? ["openrouter"]
      : groqKey && geminiKey && autoTurnCounter++ % 2 === 1
      ? ["gemini", "groq", "nvidia", "openrouter"]
      : ["groq", "gemini", "nvidia", "openrouter"];

  function mergeLLMResult(
    parsed: z.infer<typeof LLMClassificationSchema>,
    providerLabel: string
  ): AnalyzedRow {
    const cleanType = parsed.type?.trim() || heuristicBase.type;
    const cleanEventType = parsed.eventType?.trim() || heuristicBase.eventType;
    const cleanName = parsed.companyOrEventName?.trim() || heuristicBase.companyOrEventName;
    const cleanOrganizer = sanitizeOrganizerName(
      parsed.organizerName?.trim() || "",
      heuristicBase.organizerName
    );
    const cleanNotes = parsed.notes?.trim() || heuristicBase.notes;
    const evidenceQuote = (parsed.evidenceQuote || "").trim().slice(0, 220);
    const quoteVerified = evidenceQuote ? verifyQuoteInSource(evidenceQuote, scrape) : false;

    const finalScore = capScoreByTypeAndNotes(parsed.score, cleanType, cleanNotes);

    return {
      ...heuristicBase,
      id: baseId,
      companyOrEventName: cleanName,
      type: cleanType,
      eventType: cleanEventType,
      score: finalScore,
      organizerName: cleanOrganizer,
      city: parsed.city?.trim() || heuristicBase.city,
      state: parsed.state?.trim() || heuristicBase.state,
      country: parsed.country?.trim() || heuristicBase.country,
      address: parsed.address?.trim() || heuristicBase.address,
      notes: cleanNotes,
      evidenceQuote: evidenceQuote || undefined,
      quoteVerified,
      upcomingEvents: scrape.upcomingEvents,
      providerUsed: providerLabel,
      processedAt: now,
    };
  }

  let lastFallbackReason = "";
  const runClassify = async (): Promise<AnalyzedRow> => {
    for (const p of providerOrder) {
      try {
        if (p === "groq" && groqKey) {
          // Rotate across active Groq free models if one hits rate limits (429)
          const groqCandidates = Array.from(
            new Set([groqModel, "openai/gpt-oss-120b", "qwen/qwen3.8-27b"])
          );
          for (const gm of groqCandidates) {
            try {
              const parsed = await callOpenAICompatible(
                "https://api.groq.com/openai/v1/chat/completions",
                prompt,
                groqKey,
                gm
              );
              return mergeLLMResult(parsed, `groq (${gm})`);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              lastFallbackReason = msg.includes("429")
                ? "429 rate limit"
                : msg.includes("404")
                ? "404 model"
                : msg.slice(0, 40);
              if (!msg.includes("429") && !msg.includes("404")) throw err;
            }
          }
        }
        if (p === "gemini" && geminiKey) {
          const geminiCandidates = Array.from(
            new Set([geminiModel, "gemini-3.1-flash-lite"])
          );
          for (const gm of geminiCandidates) {
            try {
              const parsed = await callGemini(prompt, geminiKey, gm);
              return mergeLLMResult(parsed, `gemini (${gm})`);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              lastFallbackReason = msg.includes("429")
                ? "429 rate limit"
                : msg.includes("404")
                ? "404 model"
                : msg.slice(0, 40);
              if (!msg.includes("429") && !msg.includes("404")) throw err;
            }
          }
        }
        if (p === "nvidia" && nvidiaKey) {
          const parsed = await callOpenAICompatible(
            "https://integrate.api.nvidia.com/v1/chat/completions",
            prompt,
            nvidiaKey,
            nvidiaModel
          );
          return mergeLLMResult(parsed, `nvidia (${nvidiaModel})`);
        }
        if (p === "openrouter" && openrouterKey) {
          const parsed = await callOpenAICompatible(
            "https://openrouter.ai/api/v1/chat/completions",
            prompt,
            openrouterKey,
            openrouterModel,
            { "X-Title": "Warpbay Organizer Intel" }
          );
          return mergeLLMResult(parsed, `openrouter (${openrouterModel})`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastFallbackReason = msg.slice(0, 40);
      }
    }

    // Graceful fallback to free heuristic classification with transparent fallbackReason
    return {
      ...heuristicBase,
      id: baseId,
      upcomingEvents: scrape.upcomingEvents,
      providerUsed: "heuristic",
      fallbackReason: lastFallbackReason || "no key",
      processedAt: now,
    };
  };

  const lead = providerOrder[0];
  if (lead === "gemini" && geminiKey) return geminiGate(runClassify);
  if (lead === "groq" && groqKey) return groqGate(runClassify);
  return otherGate(runClassify);
}
