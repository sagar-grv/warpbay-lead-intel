# Backend Architecture

WarpBay's backend runs on **Next.js 15.5 Node.js Route Handlers** (`runtime = "nodejs"`), deployed on **Vercel Hobby (`\$0`)** with zero external databases or paid infrastructure.

---

## Directory Structure

```text
src/
├── app/api/
│   ├── analyze-batch/route.ts   # Core scrape + classify batch endpoint (maxDuration 60s)
│   ├── chat/route.ts            # "Ask Your Data" AI query endpoint (maxDuration 30s)
│   ├── sheets-push/route.ts     # Google Sheets Apps Script webhook relay
│   ├── test-llm/route.ts        # Validates BYOK provider API keys
│   ├── health/route.ts          # Env key booleans, auth state, and quota limits
│   └── auth/
│       ├── status/route.ts      # Reviewer session status
│       ├── unlock/route.ts      # Constant-time passcode check -> HttpOnly HMAC cookie
│       └── lock/route.ts        # Clears reviewer session cookie
└── lib/
    ├── scraper.ts               # Safe streaming fetcher, subpage crawler, contact/address/JSON-LD parser
    ├── classifier.ts            # Signal detector, LLM prompt builder, claim verifier, shared finalizer
    ├── keywords.ts              # Positive organizer signals & 13 negative keyword categories
    ├── llm-fallback.ts          # Multi-provider model pool router + cooldown circuit breaker
    ├── security.ts              # Origin CSRF check, sliding-window IP limiter, HMAC cookies/passcode
    ├── url-safety.ts            # SSRF guard: scheme, IP literal, IPv6-mapped & DNS checks
    ├── url-utils.ts             # URL normalization, tracking-param strip, deduplication keys
    ├── prompt-safety.ts         # Control-char strip & <untrusted_webpage_data> isolation
    ├── logger.ts                # Structured JSON logger with automatic secret/token redaction
    ├── export.ts                # Formula-safe CSV/TSV builders and score sorting
    ├── row-helpers.ts           # Failed/blocked predicates & set-difference resume helpers
    ├── storage.ts               # Client IndexedDB wrapper + cross-batch domain cache
    ├── types.ts                 # Shared TypeScript interfaces & 21 canonical types
    └── sample-data.ts           # 15 built-in demo URLs for quick testing
```

Optional local high-volume helpers:

```text
scripts/
├── bulk_scrape.py               # Parallel curl_cffi pre-filter for 5,000–50,000+ URLs locally
├── fetch_one.py                 # Chrome TLS fingerprint fallback (local only; skipped on Vercel)
├── google_sheets_webhook.gs     # Zero-OAuth Google Apps Script receiver with WARPBAY_SECRET check
├── requirements.txt             # Python dependencies for local scripts
└── README.md                    # Usage guide for local scripts
```

---

## Scraping Pipeline (`src/lib/scraper.ts`)

1. **SSRF & Redirect Safety:** Every URL (initial, `www`/bare/`http`/`https` variant retry, subpage, Level-3 link, and redirect hop up to `5`) is validated through `assertSafePublicUrl()` (`url-safety.ts`), resolving DNS (`all: true`) and blocking loopback, RFC1918, link-local, metadata (`169.254.169.254`), and IPv6-mapped private addresses.
2. **Adaptive Streaming Cap:** Reads HTML incrementally (`350 KB` early stop once footer + body + contact signals are complete, up to `1.5 MB` for large SSR pages) before parsing with Cheerio.
3. **Variant & Error Resilience:**
   - Retries alternate `www` ↔ bare host and `https` ↔ `http` on network/TLS failures.
   - Distinguishes `DNS dead`, `socket error`, `timeout`, `bot blocked`, and `server error` (`Server error (verify)` `25` for unrecovered TLS errors).
   - Uses read-only DNS-over-HTTPS (`cloudflare-dns.com/dns-query`) to avoid false `Dead / parked` classifications when local DNS misses.
   - Strips contacts, organizer, and address from Cloudflare/WAF/`403`/`520` challenge pages.
4. **Depth Modes:**
   - **Depth 1:** Homepage HTML, metadata, footer, and JSON-LD only.
   - **Depth 2:** Prioritizes internal `contact` → `about` → `privacy` → `events`/`portfolio` links plus fallback paths (`/contact`, `/contact-us`, `/about`, `/about-us`, `/privacy-policy`, `/terms`).
   - **Depth 3:** Also visits up to 3 external linked domains (external pages cannot prove ownership; API caps Depth 3 requests to `3` URLs/call).
5. **Contact & Entity Hygiene:**
   - Strict RFC/alpha-TLD email validation (rejects IP literals, placeholder free-mail prefixes, hard-drops `privacy@`/`dpo@`/`legal@`/`compliance@`/`grievance@`).
   - Excludes contacts inside exhibitor, speaker, sponsor, member, and MSME-DI directory sections; drops 3+ unowned third-party `.gov`/`.nic` directory emails and matching phones.
   - Excludes fax numbers, registration/CVE/ticket/order IDs, and placeholder phone sequences; normalizes Indian STD/0091 formats and collapses duplicates.
   - Separates HQ location (`hqCity`, `hqState`, `hqCountry`, `hqAddress`) from event venue (`eventCity`, `eventState`, `eventCountry`, `venueName`).
   - Cleans organizer names (`cleanLegalEntityName`): strips navigation/imperative/tagline/country prefixes, trailing honorifics (`Dr`/`Mr`/`Mrs`/`Ms`/`Shri`/`Smt`/`Hon`), registrar names, testimonial person-hyphen patterns, unexpanded bare acronyms, and long client-list concatenations.

---

## Multi-Provider LLM Router (`src/lib/llm-fallback.ts`)

Both `/api/analyze-batch` and `/api/chat` build a full ordered chain across all configured providers (preferred provider first, remaining providers appended as fallbacks):

| Provider | Model Pool (in fallback order) | Auth Header |
|---|---|---|
| **Groq** | `openai/gpt-oss-20b` → `openai/gpt-oss-120b` → `qwen/qwen3.8-27b` | `Authorization: Bearer` |
| **Google Gemini** | `gemini-flash-lite-latest` → `gemini-3.1-flash-lite` | `x-goog-api-key` |
| **NVIDIA NIM** | `meta/llama-3.1-8b-instruct` → `meta/llama-3.1-70b-instruct` → `nvidia/llama-3.1-nemotron-70b-instruct` | `Authorization: Bearer` |
| **OpenRouter** | `meta-llama/llama-3.3-70b-instruct:free` → `google/gemma-3-12b-it:free` → `qwen/qwen-2.5-72b-instruct:free` | `Authorization: Bearer` |
| **Heuristic** | Zero-key deterministic signal scorer (`\$0`, capped at `84`) | None |

**Cooldown State Machine:**
- `401` / `403` (auth failure) → whole **provider** cools down for **5 minutes**.
- `404` / `410` (`model-404`) → **model** cools down for **10 minutes** (never treated as site 404).
- `429` (rate limit) → **model** cools down for **30 seconds**.
- Timeout / `5xx` / malformed JSON → **model** cools down for **15 seconds**.
- If every target is cooling down, the router retries the soonest-to-expire target so recovery is never blocked.

---

## Shared Classification Finalizer (`src/lib/classifier.ts`)

Both LLM responses and Heuristic results pass through one shared `finalizeClassifiedRow()` step enforcing:

1. **Zero-Invention Claim Verification:** Extracted emails/phones must appear in scraped HTML/`mailto:`/`tel:`/JSON-LD; evidence quotes must match source text (`quoteVerified`).
2. **Normalized Deterministic Negative-Evidence Scan:** Normalizes dotted acronyms (`M.I.C.E.` → `mice`, `P.C.O.` → `pco`), hyphens, punctuation, and whitespace across title, meta, headings, footer, body, and LLM fields.
   - Representation / PCO / travel / MICE / self-described event-agency slogans → `Event agency <= 45` (unless explicit flagship/own-event + proof).
   - Stall fabrication / venue operator / consultancy negation → `<= 30`.
   - Digital marketing / SEO / web / branding / creative agency → `Other company <= 10`.
   - Supplier / software provider / type-vs-notes contradiction → `<= 25`.
   - Parked / domain-for-sale → `Dead / parked <= 5` (clears organizer, contacts, location).
   - Hijacked / gambling domain → `Other company <= 5` (wipes company name to `"Hijacked domain"`, organizer, contacts, location).
3. **Private vs. Association / Government Identity:** Resets false LLM `Association`/`Government` labels on private legal entities (`Pvt Ltd`/`LLP`/`Inc`/`LLC`/`Ltd`/`GmbH`) unless the entity name itself carries association/government identity.
4. **Parent HQ Guard:** Blanks foreign parent `PLC`/`GmbH`/`AG`/`NV`/`SA` HQ fields on India events unless local subsidiary evidence exists.
5. **Deduplication & Hygiene:** Drops `state === country`, drops duplicated `city === state` (except recognized city-states), drops duplicated org/company prefixes from `Address`, and recovers explicit `"organizer is X"` / `"organized by X"` names when blank.

---

## Security Controls

See [`SECURITY.md`](../SECURITY.md) for the full threat model and known `$0` trade-offs.
