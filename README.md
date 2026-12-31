# WarpBay — Lead Intelligence

## WarpBay Prospect local development

With Node 24, configure the existing PostgreSQL URL and backend service secret in root .env. Configure the Gemini backend key, the intended model and GEMINI_RPM (default 15). Keep any registration or job encryption secrets already in use.

- Run npm install if dependencies are missing.
- Run npm run db:setup once on an intended fresh development database, or when an upgrade requires pending migrations.
- Run npm run dev for Next on port 3000 and the backend on port 8080. Press Ctrl+C in that terminal to stop both. The launcher reports occupied ports without stopping existing services.
- Run npm run doctor for read-only checks. Run npm run gemini:test only to authorize a minimal live Gemini request through the running backend.
- npm run frontend:dev and npm run backend:start remain available for separate terminals.


> **B2B event organizer screening, enrichment, and ranking platform** built on a **\$0 stack** (`Next.js 15.5 App Router` · `React 19` · `TypeScript` · `Tailwind CSS` · `IndexedDB` · multi-provider free LLM router · `Vercel Hobby`).

[![Live Demo](https://img.shields.io/badge/Live%20Demo-warpbay--lead--intel.vercel.app-8b5cf6?style=for-the-badge&logo=vercel)](https://warpbay-lead-intel.vercel.app)
[![Tests](https://img.shields.io/badge/Tests-98%2F98%20passing-10b981?style=for-the-badge&logo=node.js)](./tests)
[![Stack](https://img.shields.io/badge/Cost-%240%20Free%20Tier-0ea5e9?style=for-the-badge)](./ARCHITECTURE.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-slate?style=for-the-badge)](./LICENSE)

WarpBay takes bulk lists of company and event website URLs, scrapes them safely, separates genuine **B2B conference, exhibition, and trade show organizers** from agencies, stall builders, weddings, venues, media, and dead/parked domains, flags footer email-domain mismatches to surface parent organizers, extracts verified contacts and upcoming JSON-LD events, ranks highest organizer probability first, and exports formula-safe CSV/TSV or pushes directly to Google Sheets.

---

## Live Demo

- **Production App:** [https://warpbay-lead-intel.vercel.app](https://warpbay-lead-intel.vercel.app)
- **API Health:** [https://warpbay-lead-intel.vercel.app/api/health](https://warpbay-lead-intel.vercel.app/api/health)
- **Current Access Mode:** Open demo mode with Origin CSRF validation, per-IP burst rate limits, and signed quota cookies (`2,000/day` & `20,000/month`). Setting `WARPBAY_REVIEWER_PASSCODE` in Vercel automatically locks server-side AI keys behind an `HttpOnly` HMAC-signed cookie (leaving visitors on free Heuristic + BYOK mode).

---

## Key Features

### 1. Three-Depth Screening Pipeline
| Depth | Mode | What It Crawls | Max Chunk / Req |
|---:|---|---|---:|
| `1` | **Quick homepage** | Homepage HTML, metadata, footer, and JSON-LD | `8` URLs |
| `2` | **Company and events** *(Recommended)* | Adds internal contact, events, portfolio, and about pages | `8` URLs |
| `3` | **Linked sites** | Also inspects up to 3 linked external event domains | `3` URLs |

### 2. Multi-Provider Free LLM Router with Cooldowns
- Unified fallback router ([`src/lib/llm-fallback.ts`](./src/lib/llm-fallback.ts)) across:
  - **Groq:** `openai/gpt-oss-20b` → `openai/gpt-oss-120b` → `qwen/qwen3.8-27b`
  - **Google Gemini:** `gemini-flash-lite-latest` → `gemini-3.1-flash-lite`
  - **NVIDIA NIM:** `meta/llama-3.1-8b-instruct` → `meta/llama-3.1-70b-instruct` → `nvidia/llama-3.1-nemotron-70b-instruct`
  - **OpenRouter:** `meta-llama/llama-3.3-70b-instruct:free` → `google/gemma-3-12b-it:free` → `qwen/qwen-2.5-72b-instruct:free`
  - **Heuristic Fallback (`\$0`, zero keys):** Deterministic placement-weighted signal scoring across 13 negative keyword categories.
- Smart per-model and per-provider cooldowns (`404`/`410` → `10m`, `401`/`403` provider → `5m`, `429` → `30s`, transient `5xx`/timeout/bad JSON → `15s`) so broken models are skipped across large batches.
- **Evidence-First Classification & Shared Finalizer:** Both LLM and Heuristic modes pass through one shared `finalizeClassifiedRow()` step enforcing strict claim/quote checks, organizer name cleaning (stripping nav noise, slogans, trailing location prose, honorifics like `Dr`/`Mr`/`Shri`, and dangling initials), parent `PLC`/`GmbH`/`AG`/`NV`/`SA` HQ blanking on India events (`Parent company, HQ not verified`), local subsidiary priority, and strict bare-domain/lowercase-phrase rejection.
- **Contact & Directory Hygiene:** Adaptive streaming HTML cap (`350 KB` early stop up to `1.5 MB` for large SSR pages), Cloudflare/WAF/403/520 challenge stripping, strict RFC/alpha-TLD email validation (rejects IP literals), non-organizer section filtering (exhibitor/speaker/sponsor/member/MSME-DI lists), utility inbox deprioritization (`privacy@`, `careers@`, `webmaster@`, `itsupport@`), and automatic dropping of 3+ unowned third-party `.gov`/`.nic` directory emails and matching phones.
- **Resilient Reachability & TLS Fallbacks:** Retries bare ↔ `www` and `https` ↔ `http` variants with SSRF checks on every hop, separates expired TLS errors (`Server error (verify)` `25`) from dead domains, and checks public DNS-over-HTTPS before marking a site `Dead / parked`.
- **Canonical 20-Type Taxonomy & Calibrated Score Caps:** Maps all LLM free-text labels into 20 canonical types in code (`Organizer (B2B expo)`, `Organizer (expo + conference)`, `Government (also organizes)`, `Association (also organizes)`, `Venue + Organizer`, `B2C expo`, `Media + Events`, `Event agency`, `Stall fabrication`, `Blocked (verify)`, `Server error (verify)`, `Dead / parked`, etc.) with unified caps:
  - **`95`** requires all 4: non-brand legal organizer + email + phone + HQ address (**`90`** requires ≥3/4)
  - **`84` max** for **Heuristic mode**, `Government (also organizes)`, `Association (also organizes)` (incl. Export Promotion Councils / federations / chambers / nodal agencies), and `Venue + Organizer` (strict ownership proof)
  - **`82` max** for brand-only organizers with no legal entity and no HQ
  - **`55` max** for `B2C expo` (book fairs, literature festivals, comic cons, consumer expos — enforced even for government/association hosts)
  - **`0–32`** for agencies (`20–32`), stall builders / venue-only (`10–19`), and dead/parked (`0–9`)

### 3. Production Security Hardening
- **Hop-by-Hop SSRF & DNS-Rebinding Defense:** Manual redirect validation (`max 5 hops`) + DNS-resolved IP checks blocking loopback, RFC1918, link-local/cloud metadata (`169.254.169.254`), and IPv6-mapped private addresses across initial URLs, subpages, Level-3 links, and Python fallback (`scripts/fetch_one.py`).
- **API Key Hygiene & Prompt-Injection Isolation:** Gemini keys travel via `x-goog-api-key` headers (never `?key=` URL query strings); structured JSON logs redact tokens automatically; untrusted HTML is sanitized inside `<untrusted_webpage_data>` delimiters.
- **Spreadsheet & Webhook Safety:** CSV/TSV exports neutralize formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`); Google Sheets pushes allow only HTTPS `script.google.com` / `script.googleusercontent.com` across `302` redirects and support optional `WARPBAY_SECRET` verification via Apps Script `PropertiesService`.
- **HTTP Security Headers & Error Boundaries:** `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, plus `error.tsx` and `global-error.tsx`.
- **Tiered Auth Ready:** Optional `WARPBAY_REVIEWER_PASSCODE` gates server-side AI keys behind constant-time verification and HMAC-SHA256 `HttpOnly; SameSite=Lax; Secure` cookies.

### 4. Modern Dashboard & 10,000+ Row Scale
- **Obsidian & Violet** dark mode + full Light mode toggle.
- **Screening jobs** overview with SVG outcomes donut, quota capacity meters, bulk export/delete, and clear-all-data.
- **Lead directory** with sticky headers, pinned columns, individual/select-all checkboxes, **Table / Grouped** parent-organizer views, **Retry**, **Ask Data (AI)** drawer, inline row edits, lead status tags (`verified`, `contacted`, `review`, `ignore`), `useDeferredValue`, and `100`-row pagination.
- **IndexedDB persistence** (`warpbay_organizer_intel_db`) using a singleton DB handle, cross-batch domain caching, and set-difference pause/resume so parallel chunks never skip or duplicate URLs.

---

## Architecture

```mermaid
flowchart LR
  UI["React 19 Dashboard (IndexedDB + Pagination)"] -->|"Chunks: max 8 (Depth 1-2) / max 3 (Depth 3)"| API["POST /api/analyze-batch"]
  API --> Guard["security.ts (Origin + IP Limit + HMAC Quota + Optional Passcode)"]
  Guard --> Scraper["scraper.ts (assertSafePublicUrl + manual redirects + adaptive 350KB-1.5MB cap)"]
  Scraper -->|"Local only (403/503)"| CFFI["scripts/fetch_one.py (curl_cffi TLS)"]
  Scraper --> Classify["classifier.ts (Signals + Prompt Isolation + Shared Finalizer)"]
  Classify --> Router["llm-fallback.ts (Round-Robin + Cooldowns)"]
  Router --> Providers["Groq -> Gemini -> NVIDIA -> OpenRouter -> Heuristic ($0)"]
  UI --> Chat["POST /api/chat (Bounded <=250 rows)"]
  UI --> Sheets["POST /api/sheets-push (Apps Script Secret + 302 Guard)"]
```

See [**ARCHITECTURE.md**](./ARCHITECTURE.md) and [**SECURITY.md**](./SECURITY.md) for deep technical details and threat modeling.

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Frontend** | Next.js `15.5.31` (App Router), React `19`, TypeScript `5.7`, Tailwind CSS `3.4`, `lucide-react` |
| **Client Storage** | Browser IndexedDB (zero-dependency singleton handle + domain cache) |
| **Backend / APIs** | Next.js Node.js Route Handlers (`/api/analyze-batch`, `/api/chat`, `/api/sheets-push`, `/api/test-llm`, `/api/health`, `/api/auth/*`), `zod`, `p-limit` |
| **Scraping** | Native streaming `fetch` (adaptive `350 KB` → `1.5 MB` cap, `60s` route budget) + `cheerio` + DoH fallback · Optional local Python `curl_cffi` |
| **AI Routing** | Groq, Google Gemini, NVIDIA NIM, OpenRouter free tiers + Heuristic engine (`≤ 84` cap) |
| **Testing** | Zero-dependency Node built-in `node --test` + custom ESM TS loader (`98/98` passing across 14 suites) |
| **Hosting & CI/CD** | Vercel Hobby (`\$0`) connected to GitHub `main` (auto-deploy on push) |

---

## Local Development

```bash
git clone https://github.com/sagar-grv/warpbay-lead-intel.git
cd warpbay-lead-intel
npm install
cp .env.example .env.local   # Optional: add free Groq / Gemini / NVIDIA keys
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Works out-of-the-box in **Heuristic (`\$0`)** mode even with zero API keys.

### Environment Variables

| Variable | Required | Description |
|---|---|---|
| `GROQ_API_KEY` | Optional | Free API key from [console.groq.com/keys](https://console.groq.com/keys) |
| `GEMINI_API_KEY` | Optional | Free API key from [aistudio.google.com/apikey](https://aistudio.google.com/apikey) |
| `NVIDIA_API_KEY` | Optional | Optional key from [build.nvidia.com](https://build.nvidia.com/) |
| `OPENROUTER_API_KEY` | Optional | Optional key from [openrouter.ai/keys](https://openrouter.ai/keys) |
| `DEFAULT_LLM_PROVIDER` | Optional | `auto` \| `groq` \| `gemini` \| `nvidia` \| `openrouter` \| `heuristic` |
| `WARPBAY_REVIEWER_PASSCODE` | Optional | When set, locks server-side AI keys behind an `HttpOnly` signed session cookie |
| `WARPBAY_SESSION_SECRET` | Optional | Recommended random 32-byte hex string for HMAC cookie signing |

---

## Automated Tests & Build

Uses Node's built-in test runner with **zero extra test dependencies** (Node 22.15+ / 26+):

```bash
npm test            # Unit, security and regression tests; set TEST_DATABASE_URL for isolated PostgreSQL coverage
npx tsc --noEmit    # Strict TypeScript check
npm run build       # Production Next.js build
```

Test coverage includes URL normalization/deduplication, SSRF DNS/IPv6-mapped/scheme blocking, HMAC passcode cookies, quota tampering, sliding-window IP rate limiting, Origin CSRF checks, prompt-injection tag escaping, secret log redaction, CSV/TSV formula neutralization, email TLD preservation/deobfuscation, Cloudflare/WAF/520 challenge stripping, `.gov`/`.nic` directory drops (including mixed non-gov sets), DNS/DoH/TLS fallbacks, Fax exclusion and phone normalization, HQ vs. event venue separation, parent `PLC`/`GmbH` HQ blanking (including foreign-only phone India events), organizer honorific/stopword cleaning, shared finalizer caps (`95` = 4/4, `90` ≥ 3/4, heuristic `≤ 84`, brand-only no-HQ `≤ 82`, B2C `≤ 55`, council/govt `≤ 84`), pause/resume set-difference, multi-provider LLM cooldown failover, and 50+ offline mocked-HTML regression fixtures.

---

## Optional High-Speed Local Pre-Filter (`curl_cffi`)

For **5,000–50,000+ URLs** locally, pre-filter candidates with Chrome TLS fingerprint impersonation before uploading into the web dashboard:

```bash
pip install -r scripts/requirements.txt
python scripts/bulk_scrape.py urls.txt -o candidates.csv -c 25 --only-candidates 50
```

For zero-OAuth Google Sheets syncing, paste [`scripts/google_sheets_webhook.gs`](./scripts/google_sheets_webhook.gs) into **Extensions → Apps Script** in your Sheet and optionally set the `WARPBAY_SECRET` Script Property. See [`scripts/README.md`](./scripts/README.md).

---

## Engineering Commit Highlights

```text
3f821a9 fix(intel): parent HQ India check, honorific strip & council/govt initiative detection
cdbed23 fix(intel): shared finalizer, heuristic 84 cap, gov dir drop & B2C precedence
7ea9c44 fix(intel): parent HQ guard, gov directory drop, DoH fallback & cap order
57b49e5 fix(intel): handle unseen-batch WAF, directory, B2C, govt, subsidiary & TLS patterns
bcd1f0f fix(intel): pick earliest HQ city, ignore regional branches & trim prefixes
bbfeaf0 chore(auth): allow open AI access when WARPBAY_REVIEWER_PASSCODE is unset
13f2d16 docs: add ARCHITECTURE.md and SECURITY.md for internship review
52ce386 test(security): add auth, quota, SSRF redirect & prompt-injection tests
3444f28 perf(ui): reuse IndexedDB handle, add Error Boundaries & paginate large batches
4cfc451 fix(llm): move Gemini key to header, isolate prompt data & add structured logger
8d9319e fix(api): depth-aware chunk cap, Sheets webhook secret & security headers
81f1bca fix(ssrf): enforce hop-by-hop redirect & DNS checks in crawler and fetch_one.py
0405a0f feat(security): add HMAC reviewer passcode gate, quota cookie & IP rate limiter
1b14975 Add unified multi-provider model fallback with cooldowns
```

---

## License

Licensed under the [MIT License](./LICENSE).
