# WarpBay — Lead Intelligence

Screen large lists of company and event website URLs, identify genuine B2B conference/exhibition/trade show organizers, detect footer email-domain mismatches, extract contacts & upcoming JSON-LD events, rank highest organizer probability first, and export clean CSV/TSV or push directly to Google Sheets — **built on a \$0 free-tier stack**.

## Key Features

- **3 Screening Depth Levels:**
  1. `Quick homepage` — fastest homepage check.
  2. `Company and events` *(Recommended)* — checks internal contact, events, portfolio, and about pages.
  3. `Linked sites` — also visits up to 3 linked external event domains for context.
- **Free Multi-Provider AI + Deterministic Fallback:**
  - Auto round-robin across **Groq** (`openai/gpt-oss-20b` / `120b` / `qwen/qwen3.8-27b`) and **Google Gemini** (`gemini-flash-lite-latest` / `gemini-3.1-flash-lite`), plus optional **NVIDIA NIM** and **OpenRouter**.
  - Runs 100% free in **Heuristic Mode** with zero API keys.
  - **AI Rescue** flags flagship organizers behind bot blocks/timeouts (`Organizer (verify)`, capped ≤ 78) without fabricating emails, phones, or street addresses.
  - Verbatim **evidence quote verification** and strict non-organizer score caps.
- **Clean Data & Security Guardrails:**
  - Preserves valid modern ICANN TLDs (`.international`, `.company`, `.network`, `.design`, `.consulting`) while fixing HTML-glued mail suffixes (`gmail.comfor`).
  - Filters junk phones (agenda times, Unix timestamps, leading dashes) and JS/nav noise in addresses.
  - **SSRF protection** blocks private/loopback/link-local/metadata IPs in scrapers and restricts Google Sheets webhook pushes to HTTPS `script.google.com` / `script.googleusercontent.com`.
  - **Formula-injection protection** neutralizes `=`, `+`, `@`, `-`, `\t`, `\r` prefixes in CSV and TSV exports.
  - Preserves meaningful query parameters (e.g., `?id=1` vs `?id=2`) while stripping tracking parameters during deduplication.
- **Modern Dashboard (`Obsidian & Violet` + Light Mode):**
  - **Screening jobs** overview with donut outcomes chart, quota bars, bulk job export/delete, and clear-all-data.
  - **Lead directory** with sticky headers, pinned columns, individual/select-all checkboxes, **Table / Grouped** views, **Retry**, **Ask Data (AI)** drawer, inline row editing, and **Lead Status** tags (`verified`, `contacted`, `review`, `ignore`).
  - **IndexedDB persistence** with cross-batch domain caching and safe pause/resume via set-difference.

## Local Development

```bash
npm install
cp .env.example .env.local   # Add optional free GEMINI_API_KEY / GROQ_API_KEY
npm run dev
```

Open `http://localhost:3000`.

## Automated Tests

Uses Node's built-in test runner with **zero extra test dependencies** (Node 22.15+ / 26+):

```bash
npm test
npx tsc --noEmit
npm run build
```

## Optional High-Speed Local Pre-Filter (`curl_cffi`)

For 5,000–50,000+ URLs locally, pre-filter candidates with Chrome TLS impersonation before uploading into the web app:

```bash
pip install -r scripts/requirements.txt
python scripts/bulk_scrape.py urls.txt -o candidates.csv -c 25 --only-candidates 50
```

See [scripts/README.md](scripts/README.md) and [scripts/google_sheets_webhook.gs](scripts/google_sheets_webhook.gs) for details.
