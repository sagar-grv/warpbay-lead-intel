param(
  [Parameter(Mandatory=$true)][string]$ProjectId,
  [string]$Region = "asia-south1",
  [ValidateSet("DryRun","Apply","Rollback")][string]$Mode = "DryRun",
  [string]$Snapshot = "warpbay-queues-before.json"
)
$ErrorActionPreference = "Stop"
$candidates = @(
  @{ Name = "warpbay-prospect-scrape"; Rate = 5; Concurrent = 20 },
  @{ Name = "warpbay-prospect-classify"; Rate = 3; Concurrent = 10 }
)
function Call-Gcloud([string[]]$Arguments) {
  $result = & gcloud.cmd @Arguments
  if ($LASTEXITCODE -ne 0) { throw "gcloud queue operation failed." }
  return $result
}
function Read-Queue([string]$Name) {
  $q = (Call-Gcloud @("tasks","queues","describe",$Name,"--project=$ProjectId","--location=$Region","--format=json")) | Out-String | ConvertFrom-Json
  return [ordered]@{
    Name = $Name
    Rate = $q.rateLimits.maxDispatchesPerSecond
    Concurrent = $q.rateLimits.maxConcurrentDispatches
    MinBackoff = $q.retryConfig.minBackoff
    MaxBackoff = $q.retryConfig.maxBackoff
    Doublings = $q.retryConfig.maxDoublings
  }
}
$before = @($candidates | ForEach-Object { Read-Queue $_.Name })
if ($Mode -eq "Rollback") {
  $saved = Get-Content -LiteralPath $Snapshot -Raw | ConvertFrom-Json
  if ($saved.ProjectId -cne $ProjectId -or $saved.Region -cne $Region) { throw "Snapshot project or region mismatch." }
  $desired = @($saved.Queues)
  $expected = @($candidates | ForEach-Object { $_.Name } | Sort-Object)
  $actual = @($desired | ForEach-Object { $_.Name } | Sort-Object)
  if ($actual.Count -ne $expected.Count -or (Compare-Object $actual $expected)) { throw "Snapshot queues mismatch." }
} else {
  $desired = @($candidates | ForEach-Object {
    [ordered]@{ Name = $_.Name; Rate = $_.Rate; Concurrent = $_.Concurrent; MinBackoff = "10s"; MaxBackoff = "300s"; Doublings = 5 }
  })
}
foreach ($target in $desired) {
  if ($target.Rate -le 0 -or $target.Concurrent -lt 1 -or
      $target.MinBackoff -notmatch '^\d+(\.\d+)?s$' -or $target.MaxBackoff -notmatch '^\d+(\.\d+)?s$' -or
      $null -eq $target.Doublings -or $target.Doublings -lt 0) { throw "Invalid queue settings." }
}
[ordered]@{ ProjectId = $ProjectId; Region = $Region; Mode = $Mode; Current = $before; Proposed = $desired } | ConvertTo-Json -Depth 5
if ($Mode -eq "DryRun") { return }
if ($Mode -eq "Apply") {
  $snapshotJson = [ordered]@{ ProjectId = $ProjectId; Region = $Region; Queues = $before } | ConvertTo-Json -Depth 5
  if (Test-Path -LiteralPath $Snapshot) {
    $existing = Get-Content -LiteralPath $Snapshot -Raw | ConvertFrom-Json
    if ($existing.ProjectId -cne $ProjectId -or $existing.Region -cne $Region) { throw "Existing snapshot project or region mismatch." }
  } else {
    New-Item -ItemType File -Path $Snapshot -Value $snapshotJson -ErrorAction Stop | Out-Null
  }
}
foreach ($target in $desired) {
  $current = $before | Where-Object { $_.Name -eq $target.Name }
  if ($current.Rate -eq $target.Rate -and $current.Concurrent -eq $target.Concurrent -and
      $current.MinBackoff -eq $target.MinBackoff -and $current.MaxBackoff -eq $target.MaxBackoff -and
      $current.Doublings -eq $target.Doublings) { continue }
  $rate = ([double]$target.Rate).ToString([Globalization.CultureInfo]::InvariantCulture)
  Call-Gcloud @("tasks","queues","update",$target.Name,"--project=$ProjectId","--location=$Region",
    "--max-dispatches-per-second=$rate","--max-concurrent-dispatches=$($target.Concurrent)",
    "--min-backoff=$($target.MinBackoff)","--max-backoff=$($target.MaxBackoff)","--max-doublings=$($target.Doublings)")
}
