# Data Schema, Taxonomy & Scoring Reference

Source of truth: [`src/lib/types.ts`](../src/lib/types.ts), [`src/lib/export.ts`](../src/lib/export.ts), [`src/lib/classifier.ts`](../src/lib/classifier.ts), and [`src/lib/storage.ts`](../src/lib/storage.ts).

---

## Core Data Models

### `BatchJob` (IndexedDB record)

Stored in IndexedDB database **`warpbay_organizer_intel_db`** (version `1`), object store **`batches`** (`keyPath: "id"`).

| Field | Type | Description |
|---|---|---|
| `id` | `string` | Unique batch ID (`batch-<timestamp>`) |
| `name` | `string` | User-specified or auto-dated job label |
| `createdAt` | `string` | ISO-8601 creation timestamp |
| `updatedAt` | `string` | ISO-8601 last modification timestamp |
| `totalUrls` | `number` | Deduplicated URL count in job |
| `duplicatesRemoved` | `number` | Duplicate URLs stripped on paste/upload |
| `processedCount` | `number` | URLs completed so far |
| `status` | `"idle" \| "running" \| "completed" \| "paused"` | Lifecycle state |
| `provider` | `LLMProvider` | `"auto" \| "gemini" \| "groq" \| "nvidia" \| "openrouter" \| "heuristic"` |
| `depth` | `1 \| 2 \| 3` (optional) | Screening depth (`1` homepage, `2` company+events, `3` linked sites) |
| `urls` | `string[]` | Ordered list of normalized URLs |
| `results` | `AnalyzedRow[]` | Analyzed rows collected so far |

### `AnalyzedRow`

| Field | Type | Description |
|---|---|---|
| `id` | `string` | Row identifier (preserved across edits/exports) |
| `website` | `string` | Normalized website URL |
| `companyOrEventName` | `string` | Cleaned company or event display name (`"Hijacked domain"` if compromised) |
| `type` | `string` | One of the **21 canonical types** below |
| `eventType` | `string` | Event format descriptor (e.g., `B2B expo`, `conference`, `trade show`) |
| `score` | `number` | Calibrated organizer probability (`0`–`100`) |
| `organizerName` | `string` | Cleaned legal/verified organizer (semicolon-joined for co-organizers, max 3) |
| `emails` | `string[]` | Verified contact emails (capped at 4; corporate/organizer domains ranked first) |
| `phones` | `string[]` | Normalized phone numbers (capped at 4; fax/reg/ID/placeholder numbers excluded) |
| `address` | `string` | Sanitized HQ street address (venue addresses & org prefixes stripped) |
| `city`, `state`, `country` | `string` | Normalized HQ location (`state` blanked when `=== country` or non-city-state `=== city`) |
| `notes` | `string` | Concise classification reasoning, mismatch flags, fallback/error notes |
| `status` | `ClassificationStatus` | `"pending" \| "processing" \| "done" \| "blocked" \| "dead" \| "error"` |
| `siteState` | `ScrapeResult["siteState"]` | `"ok" \| "blocked" \| "dead" \| "parked" \| "for_sale" \| "placeholder" \| "timeout" \| "server_error"` |
| `httpStatus` | `number \| null` | Final HTTP response status code |
| `emailDomainMismatch` | `boolean` | `true` when non-free email root domain differs from website domain |
| `mismatchedEmailDomains` | `string[]` | External email domains detected (signals parent/agency organizer) |
| `positiveSignals` | `string[]` | Matched B2B organizer signal keywords |
| `negativeSignals` | `NegativeSignalHit[]` | Matched negative categories and keywords |
| `pagesCrawled` | `string[]` | All URLs fetched for this site (respecting Depth 1/2/3) |
| `providerUsed` | `string` | e.g., `gemini (gemini-flash-lite-latest)`, `groq (openai/gpt-oss-20b)`, `heuristic` |
| `evidenceQuote` | `string` (optional) | Verbatim supporting quote extracted from page text |
| `quoteVerified` | `boolean` (optional) | `true` if `evidenceQuote` was programmatically verified in scraped corpus |
| `upcomingEvents` | `UpcomingEventInfo[]` (optional) | Structured events parsed from JSON-LD (`name`, `startDate`, `endDate`, `location`, `url`) |
| `fallbackReason` | `string` (optional) | Why model/provider fallback occurred (e.g., `429`, `503`, `model-404`, `timeout`) |
| `leadStatus` | `LeadStatus` (optional) | User triage tag: `"" \| "verified" \| "contacted" \| "review" \| "ignore"` |
| `hqCity`, `hqState`, `hqCountry` | `string` (optional) | Separated HQ fields |
| `eventCity`, `eventState`, `eventCountry`, `venueName` | `string` (optional) | Separated event venue fields |
| `organizerVerified` | `boolean` (optional) | `true` when organizer identity passed verification checks |
| `unverifiedClaims` | `string[]` (optional) | LLM claims dropped/flagged during verification |
| `processedAt` | `string` | ISO-8601 processing timestamp |
| `error` | `string` (optional) | Error description if fetch/processing failed |

### `ScrapeResult` (Internal Pipeline Output)

Produced by `scrapeWebsite()` and passed into `classifyWebsite()`. Contains raw normalized metadata (`title`, `ogSiteName`, `metaDescription`, `headingsText`, `bodyText`, `footerText`, `copyrightText`), structured JSON-LD data (`jsonLdOrgName`, `jsonLdAddress`, `upcomingEvents`), provenance maps (`emailSources`, `phoneSources` tagged as `"footer" | "contact" | "about" | "privacy" | "json-ld" | "homepage"`), `organizerCandidate`, `coOrganizers`, `aboutLegalName`, `addressCandidates` (`AddressCandidate[]`), `faxNumbersExcluded`, and separated HQ vs. event venue fields.

---

## Canonical Type Taxonomy (21 Types)

Enforced in code (`CANONICAL_TYPES` in [`src/lib/types.ts`](../src/lib/types.ts)):

| Category | Canonical Types |
|---|---|
| **Strong Organizers** | `Organizer (B2B expo)`, `Organizer (B2B conference)`, `Organizer (trade show)`, `Organizer (summit)`, `Organizer (expo + conference)` |
| **Hybrid / Institutional** | `Venue + Organizer`, `Media + Events`, `Association (also organizes)`, `Government (also organizes)` |
| **Non-Organizer / Services** | `Event agency`, `Stall fabrication`, `Software provider`, `Venue`, `Hotel / venue`, `Training provider`, `B2C expo`, `Other company` |
| **Reachability / Status** | `Blocked (verify)`, `Server error (verify)`, `Dead / parked`, `Not checked` |

---

## Score Calibration & Guardrail Caps

| Band / Rule | Score Range | Condition |
|---|---|---|
| **Top Organizer** | `95` | Non-brand legal organizer + email + phone + HQ address (**4/4**) |
| **Strong Organizer** | `90` | At least **3/4** evidence fields present |
| **Heuristic Cap** | `≤ 84` | Maximum score in zero-key Heuristic mode (`≤ 66` if organizer unverified) |
| **Association / Government / Venue + Organizer** | `≤ 84` | Export Promotion Councils, federations, chambers, ministries, nodal agencies, dual venue+organizer |
| **Brand-Only (No HQ)** | `≤ 82` | Brand fallback organizer with no legal entity or HQ address |
| **Seminar / Webinar / Training Conf.** | `≤ 72` | Pure conference/summit with seminar/webinar/training wording (no explicit own expo + proof) |
| **Own-Event Hybrid Agency** | `60–72` | Event agency with named own recurring B2B flagship event |
| **Media + Events** | `55–69` | Business media entities running conferences/exhibitions |
| **B2C / Consumer** | `≤ 55` | Book fairs, lit fests, comic cons, consumer expos (overrides Gov/Assoc) |
| **Representation / PCO / Travel / Internal Assoc** | `≤ 45` | Foreign trade fair representation, PCO, travel/MICE agency, member-only body, self-described agency slogan |
| **Trust / Social / Wellness** | `≤ 32` | Non-commercial wellness, charitable, or social entities |
| **Fabrication / Venue Operator / Consultancy Negation** | `≤ 30` | Stall fabrication, external venue provider, explicit negation |
| **Clean Agency Floor** | `15–30` | Reachable wedding/corporate/event agency with contact data |
| **Supplier / Software / Contradiction** | `≤ 25` | AV rental, booth builders, registration/ticketing software, type-vs-notes contradiction |
| **Digital Marketing / Creative** | `≤ 10` | SEO/PPC/web/branding/social/video agencies without B2B event ownership |
| **Dead / Parked / Hijacked** | `≤ 5` | For-sale/parked domains (`Dead / parked`) or compromised gambling sites (`Hijacked domain`) |

---

## Export Column Formats

Exports are generated by [`src/lib/export.ts`](../src/lib/export.ts), sorted highest `score` first, and neutralize spreadsheet formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`) with a leading `'`.

- **CSV / TSV (default 12 columns):** `Website`, `Company/Event Name`, `Type`, `Event Type`, `Score`, `Organizer Name`, `Emails`, `Phones`, `City`, `State`, `Country`, `Notes`
- **Optional toggles:** `Rank` (prepended) and `Address` (inserted before `City`) — up to **14 columns**.
- **Google Sheets Push (`/api/sheets-push`, 15 columns):** Adds `Lead Status` between `Country` and `Notes` (always includes `Rank` and `Address`).
