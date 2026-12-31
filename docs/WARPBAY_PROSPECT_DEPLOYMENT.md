# WarpBay Prospect: architecture and deployment

Current runtime and deployment instructions are in `docs/DEPLOYMENT.md`. This architecture report records the earlier multi-service design; runtime modes and its batch-size estimates below are historical.

## What the application does

WarpBay Prospect accepts company website URLs, crawls each website to the selected depth, extracts contacts, locations, event evidence, and organizer signals, then ranks the company as a B2B event organizer or another type of business. The directory, row detail drawer, editing, exports, filters, and Sheets integration retain their existing displayed fields. The backend stores final lead rows in Neon PostgreSQL. Intermediate scraped page content is removed after a successful classification.

```mermaid
flowchart LR
  Browser --> Next[Next.js on Vercel]
  Next -->|account session| Neon[(Neon PostgreSQL)]
  Next -->|private backend proxy| API[Cloud Run API]
  API --> Neon
  Neon --> Outbox[Transactional task outbox]
  Outbox --> Dispatcher[Cloud Run dispatcher]
  Dispatcher --> Tasks[Cloud Tasks scrape and classify queues]
  Tasks --> Scraper[Scrape worker]
  Tasks --> Classifier[Classify worker]
  Scraper --> Neon
  Classifier -->|bounded Gemini batch| Gemini[Gemini API]
  Classifier --> Neon
```

The dashboard requires a valid account session in all environments. Without `DATABASE_URL`, the login page shows a configuration error rather than opening the old anonymous dashboard. The durable workflow is used when `DATABASE_URL`, `API_BASE_URL`, and `BACKEND_API_SECRET` are configured on Next.js.

## Database schema and migration

The numbered migrations in `db/migrations` are applied by `npm run db:migrate`. The runner takes a PostgreSQL advisory lock, applies each file in a transaction, and verifies checksums of previously applied files. Use a **direct** Neon connection for `MIGRATION_DATABASE_URL` and a **pooled** connection for `DATABASE_URL` at runtime. The migration runner prefers the direct URL when supplied.

| Migration | Purpose |
| --- | --- |
| `001_initial.sql` | Jobs, URL tasks, attempts, final results, evidence, outbox, provider usage and cache, indexes and constraints |
| `002_ai_request_budget.sql` | Shared rolling AI request reservations |
| `003_prospect_accounts.sql` | Accounts, sessions, authentication rate windows, and a foreign key from new jobs to users |
| `004_legacy_import.sql` | Per-account unique legacy job IDs for retry-safe browser history import |
| `005_registration_challenges.sql` | One-time, five-minute registration challenges |
| `006_operational_retention.sql` | Indexes for bounded cleanup of temporary processing data |
| `007_submission_usage.sql` | Daily submission ledger for activity counts after permanent job deletion |
| `008_classification_cache_ownership.sql` | Ties cached company content to a URL task so it is removed when that task is deleted |

New jobs are owned by `prospect_users.id`. Backend reads and mutations use the authenticated owner's ID passed by the Next.js server; browser-supplied user IDs are ignored. The foreign key on `jobs.owner_id` is `NOT VALID` so an existing PostgreSQL deployment can retain old anonymous jobs while their ownership is resolved. It still applies to new rows. After all old rows are assigned or removed, validate it with `ALTER TABLE jobs VALIDATE CONSTRAINT jobs_owner_user_fk;`. Row Level Security is not enabled; authorization is enforced in the server queries and ownership is tested against a second account. A separate database role with RLS would be a further defense if the deployment needs it. The dispatcher prunes expired sessions, challenges, caches and budgets, and deletes terminal outbox and attempt logs older than 30 days in bounded batches; it retains final lead rows and job history.

Prior local history lives in each browser's IndexedDB or localStorage, so it cannot be read by a server migration. Sign in with the intended account and choose **Import local history**. It sends 50 displayed lead rows per chunk, deduplicates by normalized URL, and leaves the browser copy intact. Repeating the import does not duplicate a job or lead. It imports final displayed records; it does not resume incomplete local scraping tasks. Deleting a lead removes its URL task and cascading result, attempts, evidence, outbox records, and cached classification. Task-specific provider usage rows are removed in the same transaction. Deleting a job or clearing all data removes the owned jobs and their cascading records. Domain pacing records are removed when no remaining task uses that domain. The daily submission ledger retains only per-user URL activity counts; it contains no scraped company content and does not limit submissions. Downloads read stored results from the authenticated backend and do not delete data.

## Authentication and registration

Accounts use user IDs, Argon2id password hashes, seven-day opaque sessions with HttpOnly cookies, same-origin checks, and PostgreSQL-backed login and registration rate windows. The server verifies the session before rendering the dashboard: visitors without a valid session go to `/login`, and signed-in visitors to `/login` go directly to `/`. Signing out revokes the database session and clears the cookie. The registration key is held only in `REGISTRATION_SECRET` on the server. Registration first obtains a one-time nonce, and the browser sends an HMAC proof computed from the entered key and nonce. The raw key is not included in request bodies or frontend source. Configure HTTPS in production so the password and proof are protected in transit.

Set `REGISTRATION_SECRET` to a random string of at least 32 characters. There is no public self-service registration without this key. Rotate it if it has been shared beyond the intended administrators; rotating it affects new registration, not existing account sessions.

## Background processing and AI

The API validates and deduplicates URL input and inserts URL tasks and outbox rows in bounded multi-row transactions. Daily and monthly URL submission counts are informational and have no admission cap. A successful result from the same owner, same provider, at least the requested depth, and updated within 24 hours can be reused without another scrape. Scrape workers use the existing SSRF protections, domain pacing, page-depth rules, retries, and checkpoint storage.

The classification worker can claim up to `AI_BATCH_SIZE` scraped companies from the same job for one Gemini request (default 5, hard maximum 10). Each request and response includes stable task UUIDs. Missing, duplicate, unknown, and malformed IDs are rejected; successful rows still commit together. Invalid rows retry individually on the next attempt. A failed whole batch falls back to the existing single-company path for the first task while peers are retried, except 429 and 503 responses, which receive bounded retries. The final row still passes the existing claim verification and score finalization logic. Gemini runs through the per-process request gate with automatic provider-driven retries.

The two supplied reference PDFs guide the business distinction: an organizer invites exhibitors, visitors, delegates, or sponsors to its own dated events; an event service provider sells management, pavilions, registration, travel, or execution to event owners. Words such as "conference" and "exhibition" alone are insufficient. The classifier now recognizes owner-facing service proposals while preserving evidence for hybrid firms with their own event registration. `rxevents.co.in` appears in the relevant list, but the inspected live site presented service-provider evidence; its label is unresolved and it is excluded from the measured set.

For 10,000 URLs/day and a batch size of 3, the upper bound is about 3,334 Gemini requests if every site reaches AI and no request fails. At 10 requests/minute, that is a theoretical minimum of about 5 hours 34 minutes of AI request slots. Heuristic exits and recent-result reuse reduce requests; malformed batches and retries increase them. Scraping still uses one task per website, and the outbox currently creates a classification task per website even when a worker claims peers into one AI request. Plan for roughly 20,000 Cloud Tasks per 10,000 previously unseen websites. These are workload formulas, not measured throughput or provider charges. Actual cost requires measured page count, model input/output tokens, Cloud Run runtime, and the current provider price sheet.

## Environment variables

Copy `.env.example` into the environment management system; do not commit actual values. Do not replace the existing `.env.local` automatically. `NEXT_PUBLIC_*` must never contain database, task, AI, or registration secrets.

| Variable | Placement | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | Next.js and all backend services | Neon pooled runtime URL |
| `MIGRATION_DATABASE_URL` | Migration command only | Neon direct URL |
| `REGISTRATION_SECRET` | Next.js only | Random private registration key, 32+ characters |
| `API_BASE_URL` | Next.js only | HTTPS URL of the private backend API proxy target |
| `BACKEND_API_SECRET` | Next.js and API service | Shared random 32+ character server-to-server secret |
| `JOB_CREDENTIAL_KEY` | API and classify service | Base64 encoding of 32 random bytes for encrypted BYOK settings |
| `GEMINI_API_KEY` | Classify service; Next.js only if using legacy analysis | Gemini key, never public |
| `GEMINI_MODEL` | Classify service | Configurable model; verify availability for your account |
| `GCP_PROJECT_ID` | Dispatcher | GCP project ID, or derive it from `GOOGLE_TASK_BASE64` |
| `GOOGLE_TASK_BASE64` | Dispatcher if not using workload identity | Base64 service-account JSON; optional with Cloud Run ADC |
| `GCP_REGION` | Dispatcher | `asia-south1` |
| `GCP_TASKS_SCRAPE_QUEUE` | Dispatcher | `warpbay-prospect-scrape` |
| `GCP_TASKS_CLASSIFICATION_QUEUE` | Dispatcher | `warpbay-prospect-classify` |
| `GCP_TASKS_SERVICE_ACCOUNT_EMAIL` | Dispatcher and workers | `63238821306-compute@developer.gserviceaccount.com` unless changed by administrator |
| `GCP_SCRAPE_WORKER_URL`, `GCP_CLASSIFICATION_WORKER_URL` | Dispatcher | HTTPS worker base URLs |
| `GCP_SCRAPE_OIDC_AUDIENCE`, `GCP_CLASSIFICATION_OIDC_AUDIENCE` | Dispatcher and respective workers | Usually each worker base URL |
| `AI_BATCH_SIZE` | Classify service | Start with 5 and measure response validity and tokens |
| Gemini request concurrency | Classification process | Defaults to five simultaneous provider calls. |

The Next.js activity view obtains daily and monthly submitted URL counts from the backend's `/jobs` response once connected. It does not show or enforce daily or monthly quotas. `WARPBAY_REVIEWER_PASSCODE` is optional legacy key gating; if enabled, account login does not replace that additional gate.

The directory keeps its pagination footer inside the viewport while the table scrolls independently. TanStack Query deduplicates and briefly caches identical job, status, and result-page reads; changes invalidate affected query keys. Session validity remains server-checked rather than depending on a browser cache.

## Local run

1. Install Node dependencies: `npm ci`.
2. Create a Neon development branch and obtain a pooled and direct connection URL. The official [Neon agent setup guide](https://neon.com/prompts/agent-setup.md) was followed. Test migrations on the branch first.
3. Configure the required values in your local environment. Generate `JOB_CREDENTIAL_KEY` with 32 random bytes encoded as base64. Set `PORT=8080` for the backend and `API_BASE_URL=http://localhost:8080` for Next.js. The backend starts its dispatcher automatically.
4. Run `npm run db:migrate` using the direct migration URL.
5. In one terminal run `npm run backend:start`; in another run `npm run dev`. The default Next.js URL is `http://localhost:3000`.
6. Register using the configured registration key, create a small screening job, then check the directory, filters, exports, logout, and login.

## Cloud Tasks and Cloud Run

Create the two dedicated queues with `deploy/create-queues.ps1 -ProjectId <project> -Region asia-south1`. The script limits scraping to two dispatches per second and 10 simultaneous tasks, and classification to one dispatch per second and three simultaneous tasks. The worker also applies the shared AI RPM cap. Queue retry policy is bounded with backoff; application attempts have a separate `MAX_RETRIES` limit and idempotent task leases. The task service account requires `roles/run.invoker` on both worker services. The dispatcher service account needs Cloud Tasks enqueue permissions and permission to attach the OIDC service account.

Store the pooled Neon URL and application secrets in Google Secret Manager before using `deploy/deploy-services.ps1`. The script now accepts `-DatabaseUrlSecret <secret-name>` and deploys `warpbay-prospect-api`, `warpbay-prospect-scrape-worker`, `warpbay-prospect-classify-worker`, and `warpbay-prospect-dispatcher`. It no longer requires Cloud SQL. Configure the other required service-account and image parameters shown by the script. Run database migrations separately with the direct URL before deploying application revisions. Set `API_BASE_URL` on Vercel to the deployed API URL and configure the matching `BACKEND_API_SECRET`.

The current dispatcher deployment keeps one Cloud Run instance warm to poll the transactional outbox each second. This has an ongoing compute cost. A scheduled dispatcher is a future option if latency and cost measurements justify it. The provided queue scripts and worker OIDC path have not been exercised against a live GCP project because project credentials and permissions were not supplied.

## Verification and remaining external checks

- The production Next.js build, TypeScript check, lint error gate, and local test suite passed. Three database tests are skipped in `npm test` without `TEST_DATABASE_URL`; they passed against a disposable Neon test database on the isolated development branch. The lint configuration still reports non-fatal warnings in older modules.
- A browser smoke test on the development branch completed account creation, login, two-site scraping, heuristic classification, persisted directory results, full-job search, sign-out, and sign-in. The directory's Next button retained the same viewport X coordinate while the wide table scrolled 1000 pixels horizontally; a 390-pixel viewport showed no document-wide overflow.
- A follow-up browser test on the disposable Neon test database checked unauthenticated redirection, automatic dashboard entry for an existing session, logout and API denial, 125-row pagination at 390 px and 1440 px widths, a viewport-fixed pagination footer during table scrolling, single-lead deletion, and clear-all deletion. The backend returned 124 results after the single deletion and zero jobs after clear-all. The disposable account was removed afterward. The dedicated database integration tests also verified owner-scoped deletion, cascading cached content and provider usage records, and unchanged quota usage after deletion.
- A live heuristic evaluation on 16 labelled site URLs yielded 15 assessable responses and one timeout (`eventage.in`): 12 true positives, 3 true negatives, 0 false positives, and 0 false negatives at the score-50 relevance threshold. This small, selected set is not a production accuracy estimate. The Gemini batch contract was tested with a mocked response, but no live Gemini request was possible without an API key.
- A 10,000-company/day production load test has not been run. Queue throughput, Gemini token use, Neon compute/storage, and Vercel limits must be measured with real credentials and a representative dataset before claiming capacity.
- The last successful `npm audit --omit=dev` reported 12 production dependency advisories (10 high, 2 moderate), including findings in the installed Next.js, Cheerio, Zod, and PostCSS dependency trees. The suggested fixes involve major-version changes or an unsuitable Cheerio downgrade. These require compatibility review and remediation before calling the deployment production ready. A final audit rerun was blocked by an npm registry endpoint error; no clean audit result is claimed.
- No production Neon branch schema, Cloud Tasks queues, Cloud Run service, or Vercel deployment was changed. The Neon development branch used for validation is `prospect-upgrade-dev` and expires on 2027-01-06. Apply migrations to the intended production branch only after reviewing the deployment configuration and data migration plan.
