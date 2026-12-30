# WarpBay Lead Intelligence — Architecture

## Overview
WarpBay screens batches of company and event website URLs to identify genuine B2B conference, exhibition, and trade show organizers, extract verified contacts/locations/JSON-LD upcoming events, flag footer email-domain mismatches, and export ranked CSV/TSV or push to Google Sheets — **built to run on a \$0 stack (Vercel Hobby + free LLM tiers + browser IndexedDB)**.

```mermaid
flowchart LR
  UI["React 19 Dashboard (IndexedDB + Pagination)"] -->|"Chunks: max 8 (Depth 1-2) / max 3 (Depth 3)"| API["POST /api/analyze-batch (maxDuration 60s)"]
  API --> Guard["security.ts (Origin + IP Rate Limit + HMAC Quota + Optional Passcode)"]
  Guard --> Scraper["scraper.ts (assertSafePublicUrl + manual redirects + adaptive 350KB-1.5MB cap + DoH)"]
  Scraper -->|"Local only (403/503)"| CFFI["scripts/fetch_one.py (curl_cffi TLS)"]
  Scraper --> Classify["classifier.ts (Signals + Prompt Isolation + Shared Finalizer)"]
  Classify --> Router["llm-fallback.ts (Round-Robin + Cooldowns)"]
  Router --> Providers["Groq -> Gemini -> NVIDIA -> OpenRouter -> Heuristic ($0, <=84)"]
  UI --> Chat["POST /api/chat (Bounded <=250 rows)"]
  UI --> Sheets["POST /api/sheets-push (Apps Script Secret + 302 Guard)"]
```

## Core Design Decisions

### 1. Zero-Cost Client Persistence (`IndexedDB`)
- `src/lib/storage.ts` maintains a singleton `IDBDatabase` connection (`warpbay_organizer_intel_db`, `DB_VERSION = 1`).
- Persists 10,000+ analyzed rows locally with cross-batch domain caching (`buildDomainCache`).
- Returns explicit save success booleans so storage quota errors surface to the user instead of failing silently.
- Pause/resume computes remaining URLs via set-difference (`getRemainingUrls`) so parallel chunks finishing out of order never skip or duplicate websites.

### 2. Vercel Hobby Timeout Fit & Depth-Aware Chunking
- `/api/analyze-batch` enforces `concurrency <= 6`, `timeoutMs <= 8000` (default `6000`), and **depth-aware chunk caps**:
  - **Depth 1 (`Quick homepage`) & Depth 2 (`Company and events`):** max **8** URLs/request (client default `6`).
  - **Depth 3 (`Linked sites`):** max **3** URLs/request so external domain fan-out (`3 × 4`) stays well inside serverless limits.
- Partial chunks persist immediately to IndexedDB as each request returns.

### 3. Multi-Provider LLM Router & Circuit Breakers (`src/lib/llm-fallback.ts`)
- Builds a full fallback chain across all configured providers even when a user picks a preferred provider.
- **Model pools:**
  - `groq`: `openai/gpt-oss-20b` → `openai/gpt-oss-120b` → `qwen/qwen3.8-27b`
  - `gemini`: `gemini-flash-lite-latest` → `gemini-3.1-flash-lite`
  - `nvidia`: `meta/llama-3.1-8b-instruct` → `meta/llama-3.1-70b-instruct` → `nvidia/llama-3.1-nemotron-70b-instruct`
  - `openrouter`: `meta-llama/llama-3.3-70b-instruct:free` → `google/gemma-3-12b-it:free` → `qwen/qwen-2.5-72b-instruct:free`
- **Cooldown state machine:** `404`/`410` model → `10 min`, `401`/`403` whole provider → `5 min`, `429` → `30s`, transient `5xx`/timeout/bad JSON → `15s`. If all targets are cooling down, retries soonest-expiry first so recovery is never permanently blocked.
- **Deterministic fallback:** Zero-key Heuristic mode guarantees every URL still produces a ranked, explainable score.

### 4. Scraping & Extraction Pipeline (`src/lib/scraper.ts`)
- Streams HTML with an **adaptive cap** (`350 KB` early stop once footer + body + contact signals arrive, up to **`1.5 MB`** for large SSR pages) via `readStreamCapped` before loading Cheerio.
- Parses footer elements, copyright blocks, legal entities, and explicit `"Organised by"` / `"Presented by"` / `"Managed by"` / `"Hosted by"` blocks separately from body text; enforces uppercase ASCII start + stopword rejection so lowercase descriptive phrases are never captured as organizers; trims trailing honorifics (`Dr`, `Mr`, `Mrs`, `Ms`, `Shri`, `Smt`, `Hon`), dangling initials, and trailing location prose.
- At Depth 2/3, prioritizes internal links in order: `contact` → `about` → `privacy` → `events` / `portfolio`, plus common fallback paths (`/contact`, `/contact-us`, `/about`, `/about-us`, `/privacy-policy`, `/terms`). Every subpage passes through the same `assertSafePublicUrl` and manual redirect checks.
- **Resilience & hygiene:** Retries bare ↔ `www` and `https` ↔ `http` variants (`fetchWithVariantFallback`), strips contacts/organizer/address on Cloudflare/WAF/`403`/`520` challenge pages, validates strict RFC/alpha-TLD emails (rejects IP literals), excludes non-organizer sections (exhibitor/speaker/sponsor/member/MSME-DI lists), deprioritizes utility inboxes (`privacy@`, `careers@`, `webmaster@`, `itsupport@`), drops 3+ unowned third-party `.gov`/`.nic` directory emails and matching phones (even when 1 non-gov email exists), separates expired TLS errors (`Server error (verify)` `25`) from dead domains, and checks public DoH (`cloudflare-dns.com/dns-query`) before labeling a site `Dead / parked`.
- Separates HQ location (`hqCity`, `hqState`, `hqCountry`, `hqAddress`) from event venue (`eventCity`, `eventState`, `eventCountry`, `venueName`), prefers local Indian subsidiary entities/HQ over global parent `PLC`/`GmbH` entities, and never defaults country to India.
- `scripts/fetch_one.py` and `scripts/bulk_scrape.py` remain isolated Python helpers for local high-volume pre-filtering (`curl_cffi`); Vercel gracefully skips `fetch_one.py`.

### 4b. Shared Finalizer, 21-Type Taxonomy & Score Calibration (`src/lib/classifier.ts`)
- Both LLM (`mergeLLMResult`) and Heuristic (`classifyHeuristic`) paths pass through one shared **`finalizeClassifiedRow()`** step enforcing:
  - Bare-domain / nav-polluted organizer rejection, honorific/initial stripping, and `state === country` clearing.
  - Utility email & `.gov`/`.nic` directory re-check against the final resolved organizer name.
  - **Parent HQ guard:** When organizer is a parent `PLC`/`GmbH`/`AG`/`NV`/`SA` and the event is India (via event location, domain, title, notes, or page text), foreign `city`/`state`/`country`/`address` are blanked with note `Parent company, HQ not verified` (even with foreign-only phones).
  - **B2C precedence:** Case-insensitive B2C check across `title`, `ogSiteName`, `metaDescription`, `headingsText`, `eventType`, `notes`, and `bodyText` runs before Government/Association so government book fairs / lit fests / comic cons cap at **`55`**.
  - **Council & Government initiative detection:** Maps `Export Promotion Council`, `council`, `federation`, `chamber`, `nodal agency`, `government initiative`, `state government initiative`, and `ministry initiative` (plus acronym expansions in page text/notes) to `Association (also organizes)` or `Government (also organizes)` capped at **`84`**, moving private secretariat companies to `notes`.
  - **Unified evidence caps:** `95` requires all 4 (non-brand legal organizer + email + phone + HQ address); `90` requires ≥3/4; **Heuristic mode caps strictly at `84`**; brand-only with no legal entity and no HQ caps at **`82`**; `Venue + Organizer` (`72–84`) requires explicit venue ownership signals; `Media + Events` (`50–69`); agencies (`20–32`); stall builders/venue-only (`10–19`); dead/parked (`0–9`).
- `verifyClaimsAgainstScrape()` enforces zero-invention rules: contacts must literally appear in scraped HTML/`mailto:`/`tel:`/JSON-LD, and unverified LLM claims are dropped or flagged. AI Rescue is disabled when `siteState !== "ok"`.

### 5. UI Responsiveness & Fault Tolerance
- `useDeferredValue(search)` + `100`-row pagination keep `Lead directory` responsive at 10,000+ rows while bulk select/export still target the full filtered set.
- `src/app/error.tsx` and `src/app/global-error.tsx` preserve local IndexedDB data during unexpected UI crashes.

## Deep-Dive Documentation
- [**docs/FRONTEND.md**](./docs/FRONTEND.md) — Component hierarchy, design tokens, CSS motion system, and accessibility
- [**docs/BACKEND.md**](./docs/BACKEND.md) — Scraping pipeline, LLM router, cooldowns, and shared finalizer
- [**docs/API_REFERENCE.md**](./docs/API_REFERENCE.md) — Exact REST contracts for all 8 `/api/*` endpoints
- [**docs/DATA_SCHEMA.md**](./docs/DATA_SCHEMA.md) — Data models, **21 canonical types**, score caps, and export schemas
- [**SECURITY.md**](./SECURITY.md) — Threat model, SSRF/DNS defense, and `$0` trade-offs
- [**CONTRIBUTING.md**](./CONTRIBUTING.md) — Setup, workflow, verification gates, and engineering guardrails
