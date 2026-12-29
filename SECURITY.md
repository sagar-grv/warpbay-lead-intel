# WarpBay Lead Intelligence — Security Model

## Threat Model & Boundaries
WarpBay processes **untrusted external URLs and webpage HTML** on a public Vercel Hobby deployment while holding free-tier LLM API keys in server environment variables.

| Threat | Defense | Primary File(s) |
|---|---|---|
| **Server LLM key drain by public visitors** | When `WARPBAY_REVIEWER_PASSCODE` is set, anonymous visitors default to **Heuristic (\$0)** or **BYOK** and server env keys unlock only with a valid `HttpOnly; SameSite=Lax; Secure` HMAC-SHA256 reviewer session cookie (`crypto.timingSafeEqual`). When no passcode is configured, server AI is open for demo use while remaining guarded by Origin CSRF checks, per-IP burst limits, and signed quota cookies. | [src/lib/security.ts](src/lib/security.ts), [src/app/api/auth/unlock/route.ts](src/app/api/auth/unlock/route.ts) |
| **Quota & burst abuse** | HMAC-signed `wb_quota` cookie enforces `2,000/day` & `20,000/month` (tampered cookies rejected `403`). In-memory sliding-window per-IP limiter caps bursts (`analyze-batch`: `20/min`, `chat`: `15/min`, `sheets-push`: `10/min`, `test-llm`: `5/min`, `auth/unlock`: `5/min`) with `429` + `Retry-After`. | [src/lib/security.ts](src/lib/security.ts) |
| **Cross-Origin (CSRF) API calls** | `isValidOrigin()` rejects requests whose `Origin` header does not match `Host` / `X-Forwarded-Host` (`403`). | [src/lib/security.ts](src/lib/security.ts) |
| **SSRF (private IPs, DNS rebinding, 301/302 bypass)** | `assertSafePublicUrl()` enforces `http:`/`https:`, blocks literal private/loopback/link-local/metadata/IPv6-mapped hosts (`127.0.0.1`, `10.x`, `172.16–31.x`, `192.168.x`, `169.254.169.254`, `::1`, `::ffff:127.0.0.1`, `fe80::`), resolves DNS (`all: true`), and verifies **every** initial request, subpage fetch, and manual redirect hop (max `5`). Same hop-by-hop check implemented in `scripts/fetch_one.py`. | [src/lib/url-safety.ts](src/lib/url-safety.ts), [src/lib/scraper.ts](src/lib/scraper.ts), [scripts/fetch_one.py](scripts/fetch_one.py) |
| **API key leakage in URLs or logs** | Gemini keys are sent in the **`x-goog-api-key`** header (never `?key=` query params). `logEvent()` outputs structured JSON and redacts `AIza...`, `gsk_...`, `nvapi-...`, `sk-or-...`, `Bearer` tokens, `?key=`, and sensitive object fields. | [src/lib/logger.ts](src/lib/logger.ts), [src/lib/classifier.ts](src/lib/classifier.ts) |
| **Prompt injection from scraped HTML** | All scraped text is sanitized (stripping control chars and closing delimiter spoofing) and wrapped in `<untrusted_webpage_data>` tags with explicit rules to treat inner text strictly as data. Output scores are capped by `finalizeClassifiedRow` / `capScoreByTypeAndNotes` and quotes verified programmatically against scraped text (`verifyQuoteInSource`). Cloudflare/WAF/`403`/`520` challenge pages are stripped before extraction. | [src/lib/prompt-safety.ts](src/lib/prompt-safety.ts), [src/lib/classifier.ts](src/lib/classifier.ts), [src/lib/scraper.ts](src/lib/scraper.ts), [src/app/api/chat/route.ts](src/app/api/chat/route.ts) |
| **Spreadsheet formula injection** | CSV and TSV exports prefix cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` with a leading `'`. | [src/lib/export.ts](src/lib/export.ts) |
| **Google Sheets webhook spoofing / redirect SSRF** | `/api/sheets-push` allows only HTTPS `script.google.com` and `script.googleusercontent.com` across manual redirect hops (handling `302` POST→GET properly). `scripts/google_sheets_webhook.gs` verifies `WARPBAY_SECRET` from Apps Script `PropertiesService` in constant time when set (forwarded from `X-WarpBay-Secret` in JSON body because Apps Script `doPost(e)` omits custom HTTP headers). | [src/app/api/sheets-push/route.ts](src/app/api/sheets-push/route.ts), [scripts/google_sheets_webhook.gs](scripts/google_sheets_webhook.gs) |
| **Browser injection / clickjacking** | `next.config.ts` sets `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy`. | [next.config.ts](next.config.ts) |

## Environment Variables (Production)
| Variable | Required | Purpose |
|---|---|---|
| `WARPBAY_REVIEWER_PASSCODE` | Recommended in prod | Passcode to unlock server-side AI keys via `HttpOnly` cookie |
| `WARPBAY_SESSION_SECRET` | Recommended in prod (`≥16 chars`) | Dedicated HMAC signing key (otherwise derived via SHA-256 from passcode) |
| `GROQ_API_KEY` / `GEMINI_API_KEY` / `NVIDIA_API_KEY` / `OPENROUTER_API_KEY` | Optional | Free-tier LLM provider keys (used only when reviewer cookie is valid in prod) |

## Known Limitations (`$0` Trade-offs)
- **In-memory IP rate limits** reset on serverless cold starts and are per-instance; paired with HMAC-signed quota cookies for `$0` protection. Upgrade path: Upstash Redis free tier if multi-region strict counting is ever required.
- **Google Apps Script webhook** uses a JSON body `secret` field instead of a raw HTTP header due to platform constraints (`doPost(e)`).
- **`script-src 'unsafe-inline'`** is retained for Next.js 15 App Router hydration without dynamic middleware nonces (`'unsafe-eval'` is restricted to local development).
- **DoH fallback (`cloudflare-dns.com/dns-query`)** is used strictly as a read-only existence check to avoid false `Dead / parked` labels when local DNS misses; every actual HTTP fetch still enforces `assertSafePublicUrl()` and private-IP blocking on every redirect hop.
