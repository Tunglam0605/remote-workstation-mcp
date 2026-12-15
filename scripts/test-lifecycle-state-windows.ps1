$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$tempLocal = Join-Path ([IO.Path]::GetTempPath()) ("rwmcp-lifecycle-state-" + [Guid]::NewGuid().ToString('N'))
$savedLocal = $env:LOCALAPPDATA
$env:LOCALAPPDATA = $tempLocal
try {
  . (Join-Path $repoRoot 'scripts\windows-settings.ps1')
  . (Join-Path $repoRoot 'scripts\windows-lifecycle-state.ps1')
  $initial = Get-RwmcpLifecycleState
  if ([int64]$initial.epoch -ne 0 -or (Test-RwmcpLifecycleTransactionActive)) { throw 'Unexpected initial lifecycle state.' }

  $first = Begin-RwmcpLifecycleTransaction -Kind boot -LeaseSeconds 60 -Message 'test boot'
  if ([int64]$first.epoch -ne 1 -or -not (Test-RwmcpLifecycleTransactionActive)) { throw 'First lifecycle transaction did not become active.' }
  $completed = Complete-RwmcpLifecycleTransaction -Epoch ([int64]$first.epoch) -Outcome SUCCEEDED -Message 'done'
  if ([string]$completed.state -ne 'SUCCEEDED' -or (Test-RwmcpLifecycleTransactionActive)) { throw 'Completed lifecycle transaction remained active.' }

  $second = Begin-RwmcpLifecycleTransaction -Kind update -LeaseSeconds 60 -Message 'test update'
  if ([int64]$second.epoch -ne 2) { throw "Lifecycle epoch was not monotonic: $($second.epoch)" }
  Complete-RwmcpLifecycleTransaction -Epoch ([int64]$second.epoch) -Outcome SUCCEEDED | Out-Null

  $path = Get-RwmcpLifecycleStatePath
  $stale = [ordered]@{
    version=1; epoch=3; state='RUNNING'; kind='recovery'; ownerPid=2147483000;
    ownerStartedAt=[DateTimeOffset]::UtcNow.ToString('o'); leaseUntil=[DateTimeOffset]::UtcNow.AddMinutes(5).ToString('o');
    startedAt=[DateTimeOffset]::UtcNow.ToString('o'); updatedAt=[DateTimeOffset]::UtcNow.ToString('o'); message='stale'
  }
  [IO.File]::WriteAllText($path, ($stale | ConvertTo-Json) + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
  if (Test-RwmcpLifecycleTransactionActive) { throw 'Missing lifecycle owner PID was incorrectly treated as active.' }

  # A malformed or unknown journal is not evidence that lifecycle is idle.
  $valid = Get-Content -LiteralPath $path -Raw
  $cases = @(
    '{',
    '{"version":1}',
    ($valid.Replace('"RUNNING"', '"UNKNOWN"')),
    ($valid.Replace('"ownerPid":', '"missingOwnerPid":')),
    ($valid.Replace('"version":  1', '"version":  99'))
  )
  # Build invalid variants via JSON to avoid dependence on serializer spacing.
  $badVersion = $valid | ConvertFrom-Json
  $badVersion.version = 99
  $badEpoch = $valid | ConvertFrom-Json
  $badEpoch.epoch = -1
  $badLease = $valid | ConvertFrom-Json
  $badLease.leaseUntil = 'not-a-date'
  $badOwner = $valid | ConvertFrom-Json
  $badOwner.ownerPid = 0
  $cases += @(
    ($badVersion | ConvertTo-Json -Compress),
    ($badEpoch | ConvertTo-Json -Compress),
    ($badLease | ConvertTo-Json -Compress),
    ($badOwner | ConvertTo-Json -Compress)
  )
  foreach ($invalid in $cases) {
    if ($invalid -eq $valid) { continue }
    [IO.File]::WriteAllText($path, $invalid, (New-Object Text.UTF8Encoding($false)))
    $before = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    foreach ($operation in @(
      { Get-RwmcpLifecycleState | Out-Null },
      { Test-RwmcpLifecycleTransactionActive | Out-Null },
      { Begin-RwmcpLifecycleTransaction -Kind recovery | Out-Null },
      { Complete-RwmcpLifecycleTransaction -Epoch 3 | Out-Null }
    )) {
      $rejected = $false
      try { & $operation } catch {
        if ($_.Exception.Message -notmatch 'RWMCP_LIFECYCLE_STATE_INVALID') { throw }
        $rejected = $true
      }
      if (-not $rejected) { throw 'Invalid lifecycle state was accepted.' }
      if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $before) {
        throw 'Invalid lifecycle journal was overwritten.'
      }
    }
    $lock = Acquire-RwmcpLifecycleLock
    Release-RwmcpLifecycleLock $lock
  }
  [IO.File]::WriteAllText($path, $valid, (New-Object Text.UTF8Encoding($false)))
  $next = Begin-RwmcpLifecycleTransaction -Kind recovery -LeaseSeconds 60
  if ([int64]$next.epoch -ne 4) { throw 'Valid stale epoch not preserved.' }
  $before = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
  $invalidCandidate = Get-RwmcpLifecycleState
  $invalidCandidate.epoch = -1
  $rejected = $false
  try { Write-RwmcpLifecycleState $invalidCandidate | Out-Null } catch {
    if ($_.Exception.Message -notmatch 'RWMCP_LIFECYCLE_STATE_INVALID') { throw }
    $rejected = $true
  }
  if (-not $rejected -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $before) {
    throw 'Invalid replacement was not rejected before journal mutation.'
  }
  Complete-RwmcpLifecycleTransaction -Epoch 4 | Out-Null
  if ((Get-RwmcpLifecycleState).state -ne 'SUCCEEDED') { throw 'Valid replacement did not complete.' }
  if (@(Get-ChildItem -LiteralPath (Split-Path -Parent $path) | Where-Object { $_.Name.StartsWith('lifecycle-state.json.', [StringComparison]::OrdinalIgnoreCase) }).Count) {
    throw 'Successful replacement left temporary journal files.'
  }

  Write-Host 'Lifecycle state/epoch test passed.' -ForegroundColor Green
} finally {
  $env:LOCALAPPDATA = $savedLocal
  Remove-Item -LiteralPath $tempLocal -Recurse -Force -ErrorAction SilentlyContinue
}
