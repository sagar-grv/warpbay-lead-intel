param(
  [Parameter(Mandatory=$true)][string]$ProjectId,
  [Parameter(Mandatory=$true)][string]$Region,
  [string]$ScrapeQueue = "warpbay-prospect-scrape",
  [string]$ClassificationQueue = "warpbay-prospect-classify"
)
$ErrorActionPreference = "Stop"
& gcloud.cmd tasks queues create $ScrapeQueue --project=$ProjectId --location=$Region --max-dispatches-per-second=5 --max-concurrent-dispatches=20 --max-attempts=100 --min-backoff=10s --max-backoff=300s --max-doublings=5 --max-retry-duration=86400s
if ($LASTEXITCODE -ne 0) { throw "Scrape queue creation failed; check whether it already exists before updating it." }
& gcloud.cmd tasks queues create $ClassificationQueue --project=$ProjectId --location=$Region --max-dispatches-per-second=3 --max-concurrent-dispatches=10 --max-attempts=100 --min-backoff=10s --max-backoff=300s --max-doublings=5 --max-retry-duration=86400s
if ($LASTEXITCODE -ne 0) { throw "Classification queue creation failed; check whether it already exists before updating it." }
