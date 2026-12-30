# WarpBay — Lead Intelligence

> **B2B event organizer screening, enrichment, and ranking platform** built on a **\$0 stack** (`Next.js 15.5 App Router` · `React 19` · `TypeScript 5.7` · `Tailwind CSS 3.4` · `IndexedDB` · multi-provider free LLM router · `Vercel Hobby`).

[![Live Demo](https://img.shields.io/badge/Live%20Demo-warpbay--lead--intel.vercel.app-8b5cf6?style=for-the-badge&logo=vercel)](https://warpbay-lead-intel.vercel.app)
[![Tests](https://img.shields.io/badge/Tests-211%2F211%20passing-10b981?style=for-the-badge&logo=node.js)](./tests)
[![Taxonomy](https://img.shields.io/badge/Taxonomy-21%20Canonical%20Types-a855f7?style=for-the-badge)](./docs/DATA_SCHEMA.md)
[![Stack](https://img.shields.io/badge/Cost-%240%20Free%20Tier-0ea5e9?style=for-the-badge)](./ARCHITECTURE.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-slate?style=for-the-badge)](./LICENSE)

WarpBay ingests bulk lists of company and event website URLs, scrapes them safely, separates genuine **B2B conference, exhibition, and trade show organizers** from agencies, representation firms, stall builders, software vendors, weddings, venues, media, and dead/parked/hijacked domains, flags footer email-domain mismatches to reveal parent organizers, extracts verified contacts and upcoming JSON-LD events, ranks highest organizer probability first, and exports formula-safe CSV/TSV or pushes directly to Google Sheets.

---

## Live Demo

- **Production App:** [https://warpbay-lead-intel.vercel.app](https://warpbay-lead-intel.vercel.app)
- **API Health:** [https://warpbay-lead-intel.vercel.app/api/health](https://warpbay-lead-intel.vercel.app/api/health)
- **Access Mode:** Open demo mode protected by Origin CSRF checks, per-IP burst rate limits, and HMAC-signed quota cookies (`2,000/day` & `20,000/month`). Setting `WARPBAY_REVIEWER_PASSCODE` automatically locks server-side AI keys behind an `HttpOnly` signed cookie (defaulting visitors to free Heuristic + BYOK mode).

---

## Documentation Index

| Document | Contents |
|---|---|
| [**docs/FRONTEND.md**](./docs/FRONTEND.md) | UI component hierarchy, Obsidian & Violet design tokens, CSS motion system, a11y, IndexedDB & pagination |
| [**docs/BACKEND.md**](./docs/BACKEND.md) | Scraping pipeline, DoH/TLS resilience, multi-provider LLM router, cooldown state machine, shared finalizer |
| [**docs/API_REFERENCE.md**](./docs/API_REFERENCE.md) | Exact REST schemas, limits, rate limits, cookies, and error codes for all 8 `/api/*` endpoints |
| [**docs/DATA_SCHEMA.md**](./docs/DATA_SCHEMA.md) | `BatchJob`, `AnalyzedRow`, `ScrapeResult` schemas, **21 canonical types**, score caps, CSV/TSV/Sheets columns |
| [**ARCHITECTURE.md**](./ARCHITECTURE.md) | High-level system architecture, Mermaid data flow, and key `$0` design decisions |
| [**SECURITY.md**](./SECURITY.md) | Threat model, SSRF/DNS rebinding defense, prompt isolation, secret redaction, known trade-offs |
| [**CONTRIBUTING.md**](./CONTRIBUTING.md) | Local setup, branch workflow, mandatory test/typecheck/build gates, coding guardrails |
| [**scripts/README.md**](./scripts/README.md) | Optional local `curl_cffi` bulk pre-filter and Google Apps Script webhook setup |

---

## Repository Structure

```text
warpbay-lead-intel/
├── src/
│   ├── app/                          # Next.js 15 App Router (Frontend shell + Backend API routes)
│   │   ├── layout.tsx                # Root shell, viewport theme-color, skip link
│   │   ├── globals.css               # Design tokens, glass surfaces, CSS motion system, a11y
│   │   ├── page.tsx                  # Entry page mounting <OrganizerDashboard />
│   │   ├── error.tsx                 # Route-level error boundary
│   │   ├── global-error.tsx          # Root error boundary
│   │   └── api/                      # Backend Route Handlers (Node.js runtime)
│   │       ├── analyze-batch/        # POST: scrape, classify & rank URLs (60s maxDuration)
│   │       ├── chat/                 # POST: "Ask Your Data" AI query (30s maxDuration)
│   │       ├── sheets-push/          # POST: Google Apps Script relay (302 redirect safe)
│   │       ├── test-llm/             # POST: BYOK provider key validator
│   │       ├── health/               # GET:  env key booleans, auth mode & quota limits
│   │       └── auth/                 # GET status · POST unlock · POST lock
│   ├── components/                   # Frontend UI components (React 19 + Tailwind CSS)
│   │   ├── OrganizerDashboard.tsx    # App shell, sidebar, chunked runner, paginated lead table
│   │   ├── ScreeningOverview.tsx     # Jobs overview, SVG outcomes donut, quota meters, bulk actions
│   │   ├── ScoreChart.tsx            # Interactive 5-bucket score distribution filter
│   │   ├── ParentOrganizerView.tsx   # Collapsible parent-organizer grouping view
│   │   ├── NewJobModal.tsx           # Bulk URL paste/CSV drop with 3-depth selector
│   │   ├── RowDetailDrawer.tsx       # Lead inspector, inline edits, status tags, evidence quotes
│   │   ├── DataChatDrawer.tsx        # AI chat drawer grounded strictly on active batch rows
│   │   └── SettingsModal.tsx         # BYOK keys, model tests, passcode unlock, Sheets URL
│   └── lib/                          # Shared core engine (scraping, AI, security, data, export)
│       ├── scraper.ts                # Streaming fetcher, subpage crawler, contact/address/JSON-LD parser
│       ├── classifier.ts             # Signal scorer, claim verifier & shared finalizeClassifiedRow()
│       ├── keywords.ts               # Positive organizer signals & 13 negative categories
│       ├── llm-fallback.ts           # Multi-provider model pool router & cooldown circuit breaker
│       ├── security.ts               # Origin CSRF, IP rate limiter, HMAC cookies & passcode verify
│       ├── url-safety.ts             # SSRF guard (IP literal, IPv6-mapped, scheme & DNS checks)
│       ├── url-utils.ts              # URL normalization, tracking-param strip & dedupe keys
│       ├── prompt-safety.ts          # Control-char strip & <untrusted_webpage_data> isolation
│       ├── logger.ts                 # Structured JSON logger with automatic secret redaction
│       ├── export.ts                 # Formula-safe CSV/TSV builders & score sorting
│       ├── row-helpers.ts            # Failed/blocked predicates & set-difference resume helpers
│       ├── storage.ts                # Singleton IndexedDB handle & cross-batch domain cache
│       ├── types.ts                  # Shared TypeScript models & 21 canonical types
│       └── sample-data.ts            # 15 built-in demo URLs for instant testing
├── scripts/                          # Optional local high-speed pre-filter & Sheets webhook
│   ├── bulk_scrape.py                # Parallel curl_cffi pre-filter (5,000–50,000+ URLs locally)
│   ├── fetch_one.py                  # Chrome TLS fingerprint fallback (local only)
│   ├── google_sheets_webhook.gs      # Zero-OAuth Apps Script receiver (WARPBAY_SECRET check)
│   ├── requirements.txt              # Python dependencies
│   └── README.md                     # Scripts documentation
├── tests/                            # 211/211 automated tests across 19 suites (zero extra deps)
│   ├── loader.mjs                    # Custom ESM TypeScript test loader
│   ├── core.test.ts                  # URL dedupe, SSRF, CSV formula, parsers, pause/resume
│   ├── security.test.ts              # HMAC cookies, passcode, quota, rate limit, prompt safety
│   ├── llm-fallback.test.ts          # Rotation, fallback, cooldowns, failure classification
│   ├── classifier.test.ts            # Quote verification, category caps, footer-only negatives
│   └── regression-*.test.ts          # 8 offline mocked-HTML generic guard regression suites
├── docs/                             # Detailed technical documentation
│   ├── FRONTEND.md                   # UI architecture, design tokens, motion & a11y
│   ├── BACKEND.md                    # Pipeline, scraper, LLM router & finalizer
│   ├── API_REFERENCE.md              # Endpoint contracts for all 8 /api/* routes
│   └── DATA_SCHEMA.md                # Data models, 21 canonical types, score caps & exports
├── ARCHITECTURE.md                   # System diagram & key architectural decisions
├── SECURITY.md                       # Threat model & production security controls
├── CONTRIBUTING.md                   # Setup, branch workflow, verification gates & guardrails
├── next.config.ts                    # Security headers (CSP, X-Frame-Options, etc.)
├── tailwind.config.ts                # Theme color & typography mapping
├── tsconfig.json                     # Strict TypeScript configuration
├── .env.example                      # Safe environment variable template
└── LICENSE                           # MIT License
```

---

## Key Features

- **Three-Depth Screening Pipeline:**
  - `Depth 1` (*Quick homepage*): homepage HTML, metadata, footer, and JSON-LD (max `8` URLs/req).
  - `Depth 2` (*Company and events*, recommended): adds internal contact, about, privacy, events, and portfolio pages (max `8` URLs/req).
  - `Depth 3` (*Linked sites*): visits up to 3 external linked domains (max `3` URLs/req to fit Vercel Hobby timeouts).
- **Multi-Provider Free LLM Router:** Round-robin & automatic cooldown failover across **Groq** (`openai/gpt-oss-20b` → `openai/gpt-oss-120b` → `qwen/qwen3.8-27b`), **Google Gemini** (`gemini-flash-lite-latest` → `gemini-3.1-flash-lite`), **NVIDIA NIM**, **OpenRouter**, and zero-key **Heuristic (`\$0`, `≤ 84` cap)**.
- **Evidence-First Classification:** Single shared `finalizeClassifiedRow()` step across LLM and Heuristic modes enforcing **21 canonical types**, normalized negative-evidence guards (representation, PCO, travel/MICE, stall fabrication, venue operator, digital marketing, software provider, type-vs-notes contradiction, parked/for-sale, hijacked domain), zero-invention email/phone/quote checks, parent `PLC`/`GmbH` HQ blanking on India events, and strict score caps (`95` requires 4/4, `90` ≥ 3/4, `84` Heuristic/Association/Gov/Venue+Org, `55` B2C, `45` rep/PCO/agency slogan, `25` supplier/software, `10` digital marketing, `5` parked/hijacked).
- **Hardened Security:** Hop-by-hop SSRF/DNS-rebinding blocking (`max 5` manual redirects), `x-goog-api-key` header hygiene, secret-redacting structured JSON logs, `<untrusted_webpage_data>` prompt isolation, formula-safe CSV/TSV exports, HTTPS-only Apps Script redirect validation, Origin CSRF checks, per-IP burst limits, HMAC quota cookies, and CSP headers.
- **Polished Obsidian & Violet UI:** Off-main-thread CSS motion system (`cubic-bezier(0.23, 1, 0.32, 1)`, GPU-only `transform`/`opacity`/`scaleX`), translucent frosted header with `prefers-reduced-transparency` fallback, `prefers-reduced-motion` support, global `:focus-visible` rings, `Escape`/backdrop close on all modals & drawers, Light/Dark themes, SVG outcomes donut, `100`-row pagination, and singleton **IndexedDB** persistence for `10,000+` rows.

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Frontend** | Next.js `15.5.31` (App Router), React `19`, TypeScript `5.7`, Tailwind CSS `3.4`, `lucide-react` |
| **Client Storage** | Browser IndexedDB (`warpbay_organizer_intel_db`) + cross-batch domain cache |
| **Backend / APIs** | Next.js Node.js Route Handlers (`/api/*`), `zod`, `p-limit` |
| **Scraping** | Streaming `fetch` (adaptive `350 KB`–`1.5 MB` cap) + `cheerio` + DoH fallback · Optional local `curl_cffi` |
| **AI Routing** | Groq, Google Gemini, NVIDIA NIM, OpenRouter free tiers + Heuristic engine (`\$0`) |
| **Testing** | Built-in `node --test` + custom ESM TS loader (**`211/211`** passing across **`19`** suites) |
| **Hosting & CI/CD** | Vercel Hobby (`\$0`) connected to GitHub `main` (auto-deploy on push) |

---

## Quick Start

```bash
git clone https://github.com/sagar-grv/warpbay-lead-intel.git
cd warpbay-lead-intel
npm install
cp .env.example .env.local   # Optional: add free Groq / Gemini / NVIDIA keys
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Works immediately in **Heuristic (`\$0`)** mode even with zero API keys.

### Environment Variables

| Variable | Required | Description |
|---|---|---|
| `GROQ_API_KEY` | Optional | Free key from [console.groq.com/keys](https://console.groq.com/keys) |
| `GEMINI_API_KEY` | Optional | Free key from [aistudio.google.com/apikey](https://aistudio.google.com/apikey) |
| `NVIDIA_API_KEY` | Optional | Optional free key from [build.nvidia.com](https://build.nvidia.com/) |
| `OPENROUTER_API_KEY` | Optional | Optional free key from [openrouter.ai/keys](https://openrouter.ai/keys) |
| `DEFAULT_LLM_PROVIDER` | Optional | `auto` \| `groq` \| `gemini` \| `nvidia` \| `openrouter` \| `heuristic` |
| `WARPBAY_REVIEWER_PASSCODE` | Optional | Locks server-side AI keys behind an `HttpOnly` HMAC-signed cookie |
| `WARPBAY_SESSION_SECRET` | Optional | Random 32-byte hex secret for HMAC cookie signing |

---

## Verification & Build

```bash
npm test            # 211/211 unit, security & regression tests (19 suites)
npx tsc --noEmit    # Strict TypeScript check
npm run build       # Production Next.js build
```

---

## Recent Milestones

```text
1568519 feat(ui): polish motion system, glass chrome, a11y & focus-visible rings
6f5c195 Merge branch 'fix/negative-evidence-guards' into main
2e6d9b3 fix(classifier,scraper): deterministic normalized negative-evidence and hygiene guards
433f499 Merge branch 'fix/heuristic-organizer-guards' into main
beb1cfa Merge branch 'fix/fetch-and-organizer-extraction' into main
78a292d Merge branch 'fix/supplier-software-patterns' into main
3f821a9 fix(intel): parent HQ India check, honorific strip & council/govt initiative detection
13f2d16 docs: add ARCHITECTURE.md and SECURITY.md
0405a0f feat(security): add HMAC reviewer passcode gate, quota cookie & IP rate limiter
```

---

## License

Licensed under the [MIT License](./LICENSE).
