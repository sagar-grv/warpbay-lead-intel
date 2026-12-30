# API Reference

All API endpoints are Next.js Node.js Route Handlers under `src/app/api/`.

## Common Security Behavior

- **Origin CSRF Check:** Mutating `POST` routes verify `Origin` matches `Host` / `X-Forwarded-Host` (`403 Forbidden origin`).
- **Rate Limiting:** Per-IP sliding-window limits return `429` with a `Retry-After` header (in seconds).
- **Cookie Security:** Signed cookies use `HttpOnly; SameSite=Lax` (plus `Secure` in production).
  - `wb_quota` — HMAC-signed daily (`2,000`) & monthly (`20,000`) URL attempt counter (`35 days`). Tampered cookies return `403`.
  - `wb_reviewer` — Optional HMAC-signed reviewer session cookie (`7 days`) when `WARPBAY_REVIEWER_PASSCODE` is set.
- **No Secret Leakage:** API responses never return API key values; `/api/health` exposes booleans only.

---

## Endpoints Summary

| Method | Path | Rate Limit | Max Duration | Purpose |
|---|---|---|---|---|
| `GET` | `/api/health` | — | default | Service health, auth mode, quota limits, env key booleans |
| `POST` | `/api/analyze-batch` | `20 / min` | `60s` | Scrape, classify, and rank up to 8 URLs (3 at Depth 3) |
| `POST` | `/api/chat` | `15 / min` | `30s` | Query up to 250 analyzed rows with AI (or local keyword fallback) |
| `POST` | `/api/sheets-push` | `10 / min` | default | Relay ranked rows to an HTTPS Google Apps Script webhook |
| `POST` | `/api/test-llm` | `5 / min` | default | Test a user-supplied BYOK LLM API key |
| `GET` | `/api/auth/status` | — | default | Check whether passcode gate is enabled and unlocked |
| `POST` | `/api/auth/unlock` | `5 / min` | default | Exchange reviewer passcode for `wb_reviewer` cookie |
| `POST` | `/api/auth/lock` | — | default | Clear `wb_reviewer` cookie |

---

## `GET /api/health`

Returns runtime health without leaking secrets.

**Response `200`:**

```json
{
  "ok": true,
  "authRequired": false,
  "authConfigured": false,
  "reviewerUnlocked": false,
  "quotaLimits": { "daily": 2000, "monthly": 20000 },
  "envKeys": {
    "groq": true,
    "gemini": true,
    "nvidia": true,
    "openrouter": false
  },
  "defaultProvider": "auto"
}
```

---

## `POST /api/analyze-batch`

Scrapes and classifies a chunk of URLs in parallel (`p-limit`).

**Request Body:**

```json
{
  "urls": ["https://example-expo.com"],
  "concurrency": 4,
  "timeoutMs": 6000,
  "depth": 2,
  "llmConfig": {
    "provider": "auto",
    "geminiApiKey": "",
    "groqApiKey": "",
    "nvidiaApiKey": "",
    "openrouterApiKey": "",
    "geminiModel": "",
    "groqModel": "",
    "nvidiaModel": "",
    "openrouterModel": ""
  }
}
```

**Validation Rules (`zod`):**
- `urls`: `1..8` items (`1..3` when `depth === 3`).
- `concurrency`: `1..6` (default `4`).
- `timeoutMs`: `3000..8000` (default `6000`).
- `depth`: `1 | 2 | 3` (default `2`).
- `llmConfig.provider`: `"auto" | "gemini" | "groq" | "nvidia" | "openrouter" | "heuristic"`.
- Quota cookie is enforced unless the caller provides a BYOK API key.

**Response `200`:**

```json
{
  "results": [ /* AnalyzedRow[] */ ],
  "serverKeysActive": true,
  "quota": { "dailyUsed": 6, "monthlyUsed": 42 }
}
```

**Errors:** `400` invalid payload / Depth 3 > 3 URLs · `403` forbidden origin or tampered quota cookie · `429` rate limit or quota exceeded · `500` server error.

---

## `POST /api/chat`

Answers natural-language questions strictly from the provided rows (wrapped inside `<untrusted_webpage_data>` tags to prevent prompt injection). Falls back to zero-cost local keyword search when no LLM keys are active or all providers fail.

**Request Body:**

```json
{
  "question": "List organizers (70+) with emails in Mumbai or Delhi",
  "rows": [ /* up to 250 compact rows; server indexes first 220 */ ],
  "llmConfig": {
    "geminiApiKey": "",
    "groqApiKey": "",
    "nvidiaApiKey": "",
    "openrouterApiKey": ""
  }
}
```

**Response `200`:**

```json
{
  "answer": "• Example Expo (90) — https://example-expo.com · info@example-expo.com",
  "providerUsed": "gemini (gemini-flash-lite-latest)"
}
```

---

## `POST /api/sheets-push`

Sorts rows highest score first and posts a 15-column matrix to a validated HTTPS Google Apps Script webhook (`script.google.com` or `script.googleusercontent.com` across up to `3` manual redirect hops).

**Optional Header:** `X-WarpBay-Secret: <shared-secret>` (forwarded in JSON body as `secret` because Apps Script `doPost(e)` omits custom HTTP headers).

**Request Body:**

```json
{
  "webhookUrl": "https://script.google.com/macros/s/.../exec",
  "webhookSecret": "optional-shared-secret",
  "sheetName": "Warpbay Ranked",
  "rows": [ /* 1..5000 AnalyzedRow objects */ ]
}
```

**Response `200`:** `{ "ok": true, "count": 42 }`

**Sheet Columns (15):** `Rank`, `Website`, `Company/Event Name`, `Type`, `Event Type`, `Score`, `Organizer Name`, `Emails`, `Phones`, `Address`, `City`, `State`, `Country`, `Lead Status`, `Notes`.

---

## `POST /api/test-llm`

Verifies a single BYOK key against its provider API with secret redaction on error messages.

**Request Body:** `{ "provider": "gemini" | "groq" | "nvidia" | "openrouter", "apiKey": "...", "model": "optional" }`

**Response `200`:** `{ "ok": true, "provider": "gemini", "model": "gemini-flash-lite-latest" }`

---

## Authentication Endpoints (`/api/auth/*`)

- **`GET /api/auth/status`:** `{ "ok": true, "authRequired": bool, "authConfigured": bool, "reviewerUnlocked": bool, "serverKeysAvailable": bool }`
- **`POST /api/auth/unlock`:** Body `{ "passcode": "..." }`. Uses `crypto.timingSafeEqual`. Returns `200` + sets `wb_reviewer` cookie (`7 days`), or `401` invalid passcode, or `400` if passcode env var is unset.
- **`POST /api/auth/lock`:** Clears `wb_reviewer` cookie (`Max-Age=0`). Returns `{ "ok": true, "reviewerUnlocked": false }`.
