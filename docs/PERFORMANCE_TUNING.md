# Screening throughput tuning and validation

## Bottlenecks found

- Read only Neon samples on 2026-12-30 found 129 persisted, non-error/non-blocked decisions in the prior 15 minutes (8.6/minute), 584 ready classification-pending outbox entries, 46 ready queued classification entries and 148 ready classification retries. Three scrape tasks were processing at the queue sample. Recent scrape attempts averaged 17.6 seconds with a 33.2 second p95; 75 of 139 finished attempts had an error outcome. A later error grouping found timeouts to be the largest category. Classification attempts averaged 5.9 seconds with a 12.3 second p95. These samples precede deployment of the changes below and use moving time windows.
- Recent Gemini usage rows named `gemini-flash-lite-latest` (29 rows at a subsequent sample). A Gemini 429 cooldown was active while the current budget window had used only one request, indicating that raising application limits alone cannot resolve the active API constraint. The project's paid quota and key still need verification.
- Recent successful Gemini usage averaged about 7,135 input tokens/request. At that mix, 100 requests/minute would require about 713,500 input TPM; with 20% headroom the verified project limit would need to be at least about 892,000 input TPM. Prompt mix and batch size can change that figure. Confirm RPM, input TPM and daily limits for the actual key/project/model in Google AI Studio.
- The requested application TPM setting is now 100,000. At the observed token mix it permits roughly 14 requests/minute before the TPM budget binds, even if the verified RPM is much higher. This is a limit, not a measured post-deployment throughput result.
- `EXPLAIN ANALYZE` on eligible outbox lookup used `task_outbox_claim_idx` and fetched 10 rows in about 0.04 ms. That narrow lookup did not justify a new index or a connection-pool increase. No schema migration was made.
- The local worker defaulted to 3 scraping slots and 1 classification slot. The bounded runner already replenished completed slots, so no grouped scheduler rewrite was needed.
- The global AI budget defaulted to 15 requests/minute and Gemini had a 15 RPM cap. That historical cap and its quota verification gate were removed in Phase 3.
- A Cloud Tasks enqueue failure started local work inside the dispatcher. Cloud mode now leaves the outbox item pending for retry and never starts an implicit local executor.
- The local worker now adjusts its scrape ceiling between 3 and `SCRAPE_CONCURRENCY` when PostgreSQL pool waiters persist. Classification has independent slots. Per-domain pacing remains in the database claim transaction.
- Expired-lease scanning ran on every one-second dispatch tick. It now runs every 30 seconds; leases remain 300 seconds by default.
- Gemini 429/503 batch failures formerly reset the retry base. They now use bounded attempts, exponential backoff with jitter, and the batch `Retry-After` value. Only shared budget waits retain capacity-wait behavior.

## Configuration before production use

1. Confirm the **API project**, **API key**, and exact **Gemini model** selected by each job. A job's encrypted `geminiModel` and `geminiApiKey` override server `GEMINI_MODEL` and `GEMINI_API_KEY`. The current server fallback model is `gemini-flash-lite-latest`. A consumer subscription alone does not verify API quota.
2. Configure the Gemini key and supported model. Start with five simultaneous requests per process and monitor provider 429 and 503 responses.
   The provider request gate handles concurrent Gemini calls. Provider responses schedule durable retries.
3. Start with `AI_BATCH_SIZE=5`, `AI_BATCH_WINDOW_MS=150`, `SCRAPE_CONCURRENCY=10`, `AI_CONCURRENCY=3`, `DB_POOL_MAX=5`, `DOMAIN_CONCURRENCY=1`, and `DOMAIN_PACE_MS=2000`. Change one limit at a time after a sustained run. Batch sizes up to 10 are accepted, subject to the prompt cap and response validation.
4. Use `QUEUE_MODE=local` for one local backend, or `QUEUE_MODE=cloud` with both HTTPS callback URLs, OIDC audience, task service account, project and queues. Do not run the old local backend against the same active production workload during Cloud migration.

## Cloud Tasks settings

`deploy/create-queues.ps1` creates new queues at 5 dispatches/s and 20 concurrent scrape tasks, and 2 dispatches/s and 8 concurrent classification tasks. For **existing** queues, apply these updates in the same project and region:

```powershell
gcloud.cmd tasks queues update warpbay-prospect-scrape --project=PROJECT_ID --location=REGION --max-dispatches-per-second=5 --max-concurrent-dispatches=20
gcloud.cmd tasks queues update warpbay-prospect-classify --project=PROJECT_ID --location=REGION --max-dispatches-per-second=2 --max-concurrent-dispatches=8
```

The deployment script configures one Cloud Run instance with 2 vCPU, 2 GiB, and 32 concurrent requests. Its initial revision has `DISPATCH_ENABLED=false`; once the service URL is known, it sets `QUEUE_MODE=cloud`, the worker URLs and OIDC audience, then enables dispatch. This avoids a temporary local executor during bootstrap. Apply the script only during a planned deployment; no production service was restarted during this code change.

## Validation

`GET /internal/performance` requires `x-internal-api-secret` and `x-owner-id`. It reports current-window scrape, AI classification and **persisted completion** rates separately, active workers, Gemini request rate/concurrency, batch sizes, token usage, 429/503 counts, backlog and wait, PostgreSQL pool/transaction timings, and per-process Gemini concurrency. The one-minute structured `performance_window` log remains available. The endpoint's window resets each minute, so record several consecutive windows for sustained throughput.

Offline fixture benchmark (HTML parsing and heuristic classification only): 100/500/1,000 items completed with zero errors and zero golden-output mismatches. This does **not** measure HTTP, Gemini, PostgreSQL or final pipeline throughput. Repeated golden-fixture batch prompt estimates were 13,698 / 20,057 / 24,390 characters for 5 / 8 / 10 items; all fit the 32,000-character worker cap. Live model latency and malformed-response rate were not measured.

To establish the 50–100 completed/minute target, run authorized 100, 500 and 1,000 company jobs against the deployed worker after configuring paid quota. For each, record at least 10–15 sustained minutes of `/internal/performance`, job terminal counts, provider usage, 429/503 rates, p95 scrape/classification time and Cloud Run CPU/memory. Compare representative output rows with the golden baseline and existing reviewed decisions. Do not infer completed throughput from scrape-only or offline fixture rates.
