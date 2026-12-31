# WarpBay Prospect deployment

The backend starts its private job API and PostgreSQL-backed dispatcher. `QUEUE_MODE=local` runs bounded workers in the backend process. `QUEUE_MODE=cloud` requires both HTTPS worker URLs, OIDC audiences, task service account and project credentials; incomplete configuration stops startup. Cloud enqueue failures stay in the outbox for retry. Set `DISPATCH_ENABLED=false` only during initial Cloud Run bootstrap. The backend reports delivery mode at `/healthz`.

## Local development with Neon

1. Install Node.js 24 and run `npm ci`.
2. Put `DATABASE_URL`, `BACKEND_API_SECRET` (at least 32 characters), and `JOB_CREDENTIAL_KEY` (base64 encoding of 32 random bytes) in the backend `.env`. Keep secrets out of Git. The key encrypts provider credentials submitted in Settings for background jobs.
3. Put `DATABASE_URL`, `API_BASE_URL=http://localhost:8080`, and the same `BACKEND_API_SECRET` in the Next.js `.env.local`. Set the account/session and registration secrets listed in `docs/ENVIRONMENT.md`.
4. Set `QUEUE_MODE=local`. Run `npm run db:setup` against the intended database when setup is required. Run `npm run dev` to start both services. Use `npm run backend:start` and `npm run frontend:dev` only when working in separate terminals.
5. Check `http://localhost:8080/readyz` and `/healthz`. With no public worker URLs, `/healthz` reports `local_worker`; screening still runs when the browser tab is closed.

Provider keys entered in the signed-in Settings page are sent to the backend with each new job and stored encrypted for that job. Settings keep those keys in memory for the current session. Existing server-side provider keys remain optional fallbacks for previously created jobs. Choose the actual Gemini or Groq model in Settings; do not put a provider key in a `NEXT_PUBLIC_*` variable.

## Google Cloud Tasks

Create the `warpbay-prospect-scrape` and `warpbay-prospect-classify` queues in `asia-south1` with `deploy/create-queues.ps1`, or use queues already created there. A queue by itself does not enable Cloud Tasks. The backend must also have a publicly reachable HTTPS URL for `/internal/scrape` and `/internal/classify`, a matching OIDC audience, a task service account email, and GCP project credentials. Task endpoints verify Google-signed OIDC tokens; the private job API still requires `BACKEND_API_SECRET` and an owner ID from the Next.js server.

`deploy/deploy-services.ps1` deploys one always-on Cloud Run backend with dispatch disabled during URL discovery, then sets `QUEUE_MODE=cloud` and enables dispatch with the OIDC callback URL. Gemini uses a process-local GEMINI_RPM limit, defaulting to 15. This setting is separate from provider quotas. The script accepts a per-process concurrency setting and the Conservative or Balanced profile. It checks both queues and grants Cloud Tasks enqueue and task service-account attachment permissions. It requires the Neon database URL, backend API secret and job credential key in Secret Manager. The service uses one warm instance so the in-process dispatcher continues polling. The script is not run by local development.

Set `API_BASE_URL` on the Next.js host to the deployed backend URL and use the same `BACKEND_API_SECRET`. Check `/healthz` for `cloud_tasks`, submit a small authorized job, and verify it advances in the lead directory. Cloud Tasks can disappear from the queue quickly after successful delivery; completed results and backend logs are the durable evidence of work.

`GET /internal/performance` requires the private API secret and owner UUID. It reports worker slots, provider usage and queue and pool pressure. Gemini uses its API key and model with process-local paced capacity. Use the explicit setup command for the intended database before starting the backend. Keep the current queue mode and worker settings during the classification rollout.

Run `npm test`, `npx tsc --noEmit`, and `npm run lint` after changes. Database integration tests require a separate disposable `TEST_DATABASE_URL`; the ordinary suite skips them otherwise.
