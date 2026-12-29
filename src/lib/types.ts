export type ClassificationStatus =
  | "pending"
  | "processing"
  | "done"
  | "blocked"
  | "dead"
  | "error";

export type LLMProvider = "auto" | "gemini" | "groq" | "nvidia" | "openrouter" | "heuristic";

export const CANONICAL_TYPES = [
  "Organizer (B2B expo)",
  "Organizer (B2B conference)",
  "Organizer (trade show)",
  "Organizer (summit)",
  "Organizer (expo + conference)",
  "Venue + Organizer",
  "Media + Events",
  "Association (also organizes)",
  "Government (also organizes)",
  "Event agency",
  "Stall fabrication",
  "Software provider",
  "Venue",
  "Hotel / venue",
  "Training provider",
  "B2C expo",
  "Blocked (verify)",
  "Server error (verify)",
  "Dead / parked",
  "Not checked",
  "Other company",
] as const;

export type CanonicalType = (typeof CANONICAL_TYPES)[number];

export type LeadStatus = "" | "verified" | "contacted" | "review" | "ignore";
export type CrawlDepth = 1 | 2 | 3;

export interface LLMConfig {
  provider: LLMProvider;
  geminiApiKey?: string;
  groqApiKey?: string;
  nvidiaApiKey?: string;
  openrouterApiKey?: string;
  geminiModel?: string;
  groqModel?: string;
  nvidiaModel?: string;
  openrouterModel?: string;
  sheetsWebhookUrl?: string;
  sheetsWebhookSecret?: string;
}

export interface NegativeSignalHit {
  category: string;
  keywords: string[];
}

export interface UpcomingEventInfo {
  name: string;
  startDate: string;
  endDate: string;
  location: string;
  url: string;
}

export type ContactSource =
  | "footer"
  | "contact"
  | "about"
  | "privacy"
  | "json-ld"
  | "homepage";

export interface AddressCandidate {
  address: string;
  city: string;
  state: string;
  country: string;
  source: ContactSource;
  year?: number;
  isVenue?: boolean;
  isHqLabel?: boolean;
  isBranchLabel?: boolean;
}

export interface ScrapeResult {
  inputUrl: string;
  normalizedUrl: string;
  finalUrl: string;
  domain: string;
  finalDomain: string;
  httpStatus: number | null;
  reachable: boolean;
  siteState: "ok" | "blocked" | "dead" | "parked" | "for_sale" | "placeholder" | "timeout" | "server_error";
  title: string;
  ogSiteName: string;
  metaDescription: string;
  headingsText: string;
  bodyText: string;
  footerText: string;
  jsonLdOrgName: string;
  jsonLdAddress: string;
  jsonLdCity: string;
  jsonLdState: string;
  jsonLdCountry: string;
  upcomingEvents: UpcomingEventInfo[];
  pagesCrawled: string[];
  emails: string[];
  footerEmails: string[];
  phones: string[];
  footerPhones: string[];
  address: string;
  city: string;
  state: string;
  country: string;
  emailDomainMismatch: boolean;
  mismatchedEmailDomains: string[];
  genericEmailsOnly: boolean;
  copyrightText: string;
  redirected: boolean;
  emailSources?: Record<string, ContactSource>;
  phoneSources?: Record<string, ContactSource>;
  explicitOrganizerText?: string;
  organizerCandidate?: string;
  organizerEvidenceSource?: "explicit" | "footer_legal" | "email_domain" | "json_ld" | "about" | "brand" | "";
  coOrganizers?: string[];
  aboutLegalName?: string;
  hqCity?: string;
  hqState?: string;
  hqCountry?: string;
  hqAddress?: string;
  eventCity?: string;
  eventState?: string;
  eventCountry?: string;
  venueName?: string;
  faxNumbersExcluded?: string[];
  addressCandidates?: AddressCandidate[];
  error?: string;
}

export interface AnalyzedRow {
  id: string;
  website: string;
  companyOrEventName: string;
  type: string;
  eventType: string;
  score: number;
  organizerName: string;
  emails: string[];
  phones: string[];
  address: string;
  city: string;
  state: string;
  country: string;
  notes: string;
  status: ClassificationStatus;
  siteState: ScrapeResult["siteState"];
  httpStatus: number | null;
  emailDomainMismatch: boolean;
  mismatchedEmailDomains: string[];
  positiveSignals: string[];
  negativeSignals: NegativeSignalHit[];
  pagesCrawled: string[];
  providerUsed: string;
  evidenceQuote?: string;
  quoteVerified?: boolean;
  upcomingEvents?: UpcomingEventInfo[];
  fallbackReason?: string;
  processedAt: string;
  leadStatus?: LeadStatus;
  hqCity?: string;
  hqState?: string;
  hqCountry?: string;
  eventCity?: string;
  eventState?: string;
  eventCountry?: string;
  venueName?: string;
  organizerVerified?: boolean;
  unverifiedClaims?: string[];
  error?: string;
}

export interface BatchJob {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  totalUrls: number;
  duplicatesRemoved: number;
  processedCount: number;
  status: "idle" | "running" | "completed" | "paused";
  provider: LLMProvider;
  depth?: CrawlDepth;
  urls: string[];
  results: AnalyzedRow[];
}
