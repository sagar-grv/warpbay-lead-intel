# Environment variables

Use the root `.env.example` as a template. Never commit real `.env` or `.env.local` files. The backend reads `.env` in the npm scripts; Next.js reads `.env.local`. Cloud Run should receive secrets from Secret Manager and non-secret settings as service environment variables. `DATABASE_URL` **or** the five explicit database settings are required for backend processes.

| Variable | Where | Required / default | Purpose |
| --- | --- | --- | --- |
| `API_BASE_URL` | Next server | Durable mode required | HTTPS URL of Cloud Run API, or `http://localhost:8080` in development |
| `BACKEND_API_SECRET` | Next server, API | Durable mode required, 32+ chars | Shared server-to-server API credential; never exposed as `NEXT_PUBLIC_*` |
| `WARPBAY_SESSION_SECRET` | Next server | Durable mode required, 16+ chars | HMAC signer for owner/reviewer cookies; keep identical across Next instances |
| `WARPBAY_REVIEWER_PASSCODE` | Next server | Optional, recommended | Reviewer unlock gate; when set, job proxy requires reviewer session |
| `JOB_CREDENTIAL_KEY` | API, classifier | Required for BYOK jobs; base64 32 bytes | AES-256-GCM key for encrypted BYOK/model settings in PostgreSQL |
| `DATABASE_URL` | API, workers, dispatcher, migrations | Required unless explicit DB fields provided | PostgreSQL connection string |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | API, workers, dispatcher | Alternative to `DATABASE_URL`; port 5432 | Explicit PostgreSQL connection; `DB_HOST=/cloudsql/PROJECT:REGION:INSTANCE` on Cloud Run |
| `DB_POOL_MAX` | Backend services | 5 | Connections per service instance; multiply by maximum instances when sizing Cloud SQL |
| `NODE_ENV` | Node runtime | Set by Next.js or Node deployment | Standard framework/runtime setting; it does not select the screening queue |
| `PORT` | Backend services | 8080 | HTTP health, API and worker endpoints |
| `GCP_PROJECT_ID`, `GCP_REGION` | Backend | Optional until Cloud Tasks is configured | Queue path; project ID can come from `GOOGLE_TASK_BASE64` |
| `GCP_TASKS_SCRAPE_QUEUE`, `GCP_TASKS_CLASSIFICATION_QUEUE` | Backend | Defaults to dedicated Prospect queues | Separate dispatch queues |
| `GCP_TASKS_SERVICE_ACCOUNT_EMAIL` | Backend | Required for Cloud Tasks | OIDC identity for task HTTP requests |
| `GCP_SCRAPE_WORKER_URL`, `GCP_CLASSIFICATION_WORKER_URL` | Backend | Required for Cloud Tasks | Publicly reachable HTTPS worker base URLs; both may be the same backend URL |
| `GCP_SCRAPE_OIDC_AUDIENCE`, `GCP_CLASSIFICATION_OIDC_AUDIENCE` | Backend | Required for Cloud Tasks | Set to the worker URL; `GCP_TASKS_OIDC_AUDIENCE` is a common fallback. Set QUEUE_MODE=cloud explicitly to use Cloud Tasks. |
| `GROQ_API_KEY`, `GEMINI_API_KEY`, `NVIDIA_API_KEY`, `OPENROUTER_API_KEY` | Classifier | Optional | Server-owned provider keys; absence yields heuristic mode unless BYOK configured |
| `GROQ_MODEL`, `GEMINI_MODEL`, `NVIDIA_MODEL`, `OPENROUTER_MODEL` | Classifier | Optional | Existing fallback planner model overrides |
| `DEFAULT_LLM_PROVIDER` | Next health/legacy | `auto` | Existing default provider display and legacy API behavior |
| `MAX_JOB_URLS` | API | 10000 | Maximum submitted URLs before deduplication |
| `MAX_RETRIES` | Workers, dispatcher | 3 | Per-stage application attempts before terminal failure; transient scrape responses preserve their final classified row |
| `REQUEST_TIMEOUT_MS` | Scrape worker | 6000 | Base website fetch timeout |
| `MAX_PAGES_PER_SITE` | Scraper | 8 | Crawl page budget, excluding alternate-host/transport retries |
| `TASK_LEASE_SECONDS` | Workers, dispatcher | 300 | Claim lease and Cloud Tasks request deadline basis |
| `DISPATCH_BATCH` | Dispatcher | 10 | Outbox rows claimed per polling tick |
| `SCRAPE_CONCURRENCY`, `AI_CONCURRENCY` | Local queue | 10 / 3 | Local work gates; Cloud Tasks queue and Cloud Run settings govern cloud concurrency |
| `AI_GLOBAL_RPM` | Classifier workers | 130 | Shared rolling limit for non-Gemini providers across workers. |
| `GEMINI_RPM` | Backend Gemini gateway | 15 | Positive integer, paced outbound requests per minute per backend process. |
| `GEMINI_REQUEST_CONCURRENCY` | Backend | 5 | Optional in-flight Gemini HTTP cap, separate from RPM. |



| `DOMAIN_CONCURRENCY`, `DOMAIN_PACE_MS` | Scrape worker | 1 / 2000 | Database-backed per-domain simultaneous claim limit and minimum claim spacing |
| `PROVIDER_RPM`, `PROVIDER_TPM` | Classifier | 30 / 30000 | Shared database minute budget per provider. Tokens are reserved from a character-based estimate; tune to actual provider limits. |
| `AI_DEADLINE_MS`, `AI_MAX_OUTPUT_TOKENS` | Classifier | 30000 / 2000 | Bounded fallback count and provider output cap; the deadline is checked before each call, not a hard cancellation timer |
| `PROVIDER_PRICES_JSON` | Classifier | Optional | Per-model USD/million input/output token prices used for estimated cost only when provider reports actual token counts; update from your billing contract |
| `AI_BATCH_SIZE` | Classifier | 5 | Maximum Gemini companies per request (up to 10), subject to prompt and response limits |
| `AI_BATCH_WINDOW_MS` | Classifier | 150 | Maximum wait for a peer scrape before sending a single-company Gemini request |
| `QUEUE_MODE`, `DISPATCH_ENABLED` | Backend | local / true | Choose delivery explicitly; disable dispatch only during deployment bootstrap |
| `TEST_DATABASE_URL` | Test runner only | Optional | Disposable PostgreSQL database whose name contains `test`; enables integration test |

The current UI keeps Sheets webhook URL/secret in its existing settings storage. Remote Sheets pushes send them only to the authenticated job backend and do not store the secret in PostgreSQL. Browser-owned BYOK values are encrypted before job persistence; they never enter Cloud Tasks payloads. Do not place provider keys or the backend secret in `NEXT_PUBLIC_*` variables.

`FRONTEND_URL`, browser-rendering budget variables, and a standalone `SITE_DEADLINE_MS` are intentionally absent because the current implementation does not use them. The optional browser worker and strict site-wide cancellation deadline remain open work.

## Durable Gemini configuration

Ordinary screening uses the root .env Gemini key and model, subject to inherited backend overrides. Set GEMINI_RPM to the desired positive integer (default 15). The same backend process paces individual, batch, authenticated diagnostic and delegated Next requests. Local capacity deferrals and cache hits do not consume a request. Google still applies its own quotas. Multiple backend replicas each enforce the configured RPM, so one instance should own a local quota. A distributed cap can use the existing PostgreSQL reservation infrastructure if deployment expands.

Explicit BYOK and model overrides remain encrypted per job. Keep JOB_CREDENTIAL_KEY available for those jobs. A Next .env.local Gemini key may be retained for rollback but does not override backend selection. Browser settings only send a key when intentionally supplied.

Use npm run doctor for configuration, ports and readiness. Use npm run gemini:test for one explicitly authorized live request through the running backend. Use npm run db:setup only against the intended development database. It uses DATABASE_URL unless the optional migration URL is set.
