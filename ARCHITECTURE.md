# WarpBay Lead Intelligence — Architecture

## Overview
WarpBay screens batches of company and event website URLs to identify genuine B2B conference, exhibition, and trade show organizers, extract verified contacts/locations/JSON-LD upcoming events, flag footer email-domain mismatches, and export ranked CSV/TSV or push to Google Sheets — **built to run on a \$0 stack (Vercel Hobby + free LLM tiers + browser IndexedDB)**.

```mermaid
flowchart LR
  UI["React 19 Dashboard (IndexedDB + Pagination)"] -->|"Chunks: max 8 (Depth 1-2) / max 3 (Depth 3)"| API["POST /api/analyze-batch"]
  API --> Guard["security.ts (Origin + IP Rate Limit + HMAC Quota + Reviewer Gate)"]
  Guard --> Scraper["scraper.ts (assertSafePublicUrl + manual redirects + 300 KB cap)"]
  Scraper -->|"Local only (403/503)"| CFFI["scripts/fetch_one.py (curl_cffi TLS)"]
  Scraper --> Classify["classifier.ts (Signals + Prompt Isolation + Quote Verification)"]
  Classify --> Router["llm-fallback.ts (Round-Robin + Cooldowns)"]
  Router --> Providers["Groq -> Gemini -> NVIDIA -> OpenRouter -> Heuristic ($0)"]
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
- Streams HTML up to a **300 KB cap** (`readStreamCapped`) before loading Cheerio.
- Extracts `JSON-LD` (`Organization`, future `Event`, `PostalAddress`) and `og:site_name` before stripping `<script>`, `<style>`, `<svg>`, and `<noscript>`.
- Preserves modern ICANN TLDs (`.international`, `.company`, `.network`, `.design`) while repairing HTML-glued mail suffixes (`gmail.comfor`).
- `scripts/fetch_one.py` and `scripts/bulk_scrape.py` remain isolated Python helpers for local high-volume pre-filtering (`curl_cffi`); Vercel gracefully skips `fetch_one.py`.

### 5. UI Responsiveness & Fault Tolerance
- `useDeferredValue(search)` + `100`-row pagination keep `Lead directory` responsive at 10,000+ rows while bulk select/export still target the full filtered set.
- `src/app/error.tsx` and `src/app/global-error.tsx` preserve local IndexedDB data during unexpected UI crashes.
