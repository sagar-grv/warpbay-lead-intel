param(
  [Parameter(Mandatory=$true)][string]$ProjectId,
  [Parameter(Mandatory=$true)][string]$Region,
  [Parameter(Mandatory=$true)][string]$ImageUri,
  [Parameter(Mandatory=$true)][string]$DatabaseUrlSecret,
  [Parameter(Mandatory=$true)][string]$ApiServiceAccount,
  [Parameter(Mandatory=$true)][string]$TasksServiceAccount,
  [int]$AiGlobalRpm = 130,
  [ValidateRange(1,20)][int]$GeminiRequestConcurrency = 5,
  [ValidateSet("Conservative","Balanced")][string]$Profile = "Conservative",
  [ValidateRange(0,120000)][int]$SiteHardTimeoutMs = 0,
  [ValidateRange(0,50000)][int]$ClassificationBacklogHigh = 0,
  [string]$ScrapeQueue = "warpbay-prospect-scrape",
  [string]$ClassificationQueue = "warpbay-prospect-classify",
  [string]$BackendApiSecret = "warpbay-backend-api-secret",
  [string]$CredentialKeySecret = "warpbay-job-credential-key"
)
$ErrorActionPreference = "Stop"
function Invoke-Gcloud([string[]]$Arguments) {
  & gcloud.cmd @Arguments
  if ($LASTEXITCODE -ne 0) { throw "gcloud failed with exit code $LASTEXITCODE" }
}

# One always-on backend serves the private API, dispatches queued work, and
# handles Cloud Tasks callbacks. Dispatch is disabled until its public task URL is configured.
$service = "warpbay-prospect-api"
$concurrency = if ($Profile -eq "Balanced") { 40 } else { 32 }
$maxInstances = if ($Profile -eq "Balanced") { 2 } else { 1 }
$dbSecret = "DATABASE_URL=${DatabaseUrlSecret}:latest,BACKEND_API_SECRET=${BackendApiSecret}:latest,JOB_CREDENTIAL_KEY=${CredentialKeySecret}:latest"
$baseEnv = "QUEUE_MODE=local,DISPATCH_ENABLED=false,GCP_PROJECT_ID=$ProjectId,GCP_REGION=$Region,GCP_TASKS_SCRAPE_QUEUE=$ScrapeQueue,GCP_TASKS_CLASSIFICATION_QUEUE=$ClassificationQueue,GCP_TASKS_SERVICE_ACCOUNT_EMAIL=$TasksServiceAccount"

Invoke-Gcloud @("tasks", "queues", "describe", $ScrapeQueue, "--project=$ProjectId", "--location=$Region")
Invoke-Gcloud @("tasks", "queues", "describe", $ClassificationQueue, "--project=$ProjectId", "--location=$Region")
Invoke-Gcloud @("projects", "add-iam-policy-binding", $ProjectId, "--member=serviceAccount:$ApiServiceAccount", "--role=roles/cloudtasks.enqueuer")
Invoke-Gcloud @("iam", "service-accounts", "add-iam-policy-binding", $TasksServiceAccount, "--project=$ProjectId", "--member=serviceAccount:$ApiServiceAccount", "--role=roles/iam.serviceAccountUser")

Invoke-Gcloud @("run", "deploy", $service, "--project=$ProjectId", "--region=$Region", "--image=$ImageUri", "--allow-unauthenticated", "--service-account=$ApiServiceAccount", "--cpu=2", "--memory=2Gi", "--concurrency=$concurrency", "--max-instances=$maxInstances", "--min-instances=1", "--no-cpu-throttling", "--timeout=300", "--update-env-vars=$baseEnv", "--update-secrets=$dbSecret")
$serviceUrl = (& gcloud.cmd run services describe $service --project=$ProjectId --region=$Region --format='value(status.url)').Trim()
if ($LASTEXITCODE -ne 0 -or -not $serviceUrl) { throw "Could not read backend URL" }

# The API endpoint still requires BACKEND_API_SECRET; task callbacks require a
# Google-signed OIDC token for this exact service URL and service account.
$workerEnv = "QUEUE_MODE=cloud,DISPATCH_ENABLED=true,GCP_SCRAPE_WORKER_URL=$serviceUrl,GCP_CLASSIFICATION_WORKER_URL=$serviceUrl,GCP_TASKS_OIDC_AUDIENCE=$serviceUrl,AI_GLOBAL_RPM=$AiGlobalRpm,GEMINI_REQUEST_CONCURRENCY=$GeminiRequestConcurrency,SITE_HARD_TIMEOUT_MS=$SiteHardTimeoutMs,CLASSIFICATION_BACKLOG_HIGH=$ClassificationBacklogHigh"
Invoke-Gcloud @("run", "services", "update", $service, "--project=$ProjectId", "--region=$Region", "--update-env-vars=$workerEnv")

Write-Output "API_BASE_URL=$serviceUrl"
Write-Output "Cloud Tasks will dispatch to $serviceUrl/internal/scrape and $serviceUrl/internal/classify"
