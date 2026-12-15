Set-StrictMode -Version Latest

if (-not (Get-Command Get-RwmcpUserConfigDir -ErrorAction SilentlyContinue)) {
  . (Join-Path $PSScriptRoot 'windows-settings.ps1')
}

function Get-RwmcpLifecycleStatePath {
  return Join-Path (Get-RwmcpUserConfigDir) 'runtime\lifecycle-state.json'
}


function Get-RwmcpLifecycleLockPath {
  return Join-Path (Get-RwmcpUserConfigDir) 'runtime\lifecycle-state.lock'
}

function Acquire-RwmcpLifecycleLock {
  $path = Get-RwmcpLifecycleLockPath
  $dir = Split-Path -Parent $path
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $deadline = [DateTimeOffset]::UtcNow.AddSeconds(15)
  while ([DateTimeOffset]::UtcNow -lt $deadline) {
    try { return [IO.File]::Open($path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
    catch [IO.IOException] { Start-Sleep -Milliseconds 100 }
  }
  throw "Timed out waiting for lifecycle state lock: $path"
}

function Release-RwmcpLifecycleLock($Handle) {
  if ($null -ne $Handle) { try { $Handle.Dispose() } catch {} }
}

function New-RwmcpDefaultLifecycleState {
  return [pscustomobject]@{
    version = 1
    epoch = 0
    state = 'IDLE'
    kind = 'none'
    ownerPid = $null
    ownerStartedAt = $null
    leaseUntil = $null
    startedAt = $null
    updatedAt = [DateTimeOffset]::UtcNow.ToString('o')
    message = 'not-configured'
  }
}

# A corrupt journal is not proof that lifecycle is idle.
function Assert-RwmcpLifecycleState($State) {
  $required = @('version','epoch','state','kind','ownerPid','ownerStartedAt','leaseUntil','startedAt','updatedAt','message')
  if ($null -eq $State -or $State -isnot [pscustomobject]) {
    throw 'RWMCP_LIFECYCLE_STATE_INVALID: expected an object.'
  }
  foreach ($name in $required) {
    if ($State.PSObject.Properties.Name -cnotcontains $name) {
      throw "RWMCP_LIFECYCLE_STATE_INVALID: missing $name."
    }
  }
  if (($State.version -isnot [int] -and $State.version -isnot [long]) -or $State.version -ne 1 -or
      ($State.epoch -isnot [int] -and $State.epoch -isnot [long]) -or $State.epoch -lt 0 -or
      $State.state -cnotin @('IDLE','RUNNING','SUCCEEDED','FAILED','CANCELLED') -or
      $State.kind -cnotin @('none','boot','start','restart','update','rollback','recovery') -or
      $State.message -isnot [string]) {
    throw 'RWMCP_LIFECYCLE_STATE_INVALID: invalid version, epoch, state, kind or message.'
  }
  if ($State.state -ceq 'IDLE') {
    if ($State.epoch -ne 0 -or $State.kind -cne 'none' -or $null -ne $State.startedAt) {
      throw 'RWMCP_LIFECYCLE_STATE_INVALID: inconsistent idle state.'
    }
  } elseif ($State.epoch -lt 1 -or $State.kind -ceq 'none') {
    throw 'RWMCP_LIFECYCLE_STATE_INVALID: missing transaction identity.'
  }
  $dates = @('updatedAt')
  if ($State.state -cne 'IDLE') { $dates += 'startedAt' }
  if ($State.state -ceq 'RUNNING') {
    if (($State.ownerPid -isnot [int] -and $State.ownerPid -isnot [long]) -or
        $State.ownerPid -lt 1 -or $State.ownerPid -gt [int]::MaxValue) {
      throw 'RWMCP_LIFECYCLE_STATE_INVALID: invalid owner PID.'
    }
    $dates += @('ownerStartedAt','leaseUntil')
  } elseif ($null -ne $State.ownerPid -or $null -ne $State.ownerStartedAt -or $null -ne $State.leaseUntil) {
    throw 'RWMCP_LIFECYCLE_STATE_INVALID: unexpected owner outside a running transaction.'
  }
  foreach ($name in $dates) {
    $value = $State.$name
    try {
      if ($value -isnot [string] -and $value -isnot [datetime] -and $value -isnot [DateTimeOffset]) {
        throw 'invalid timestamp type'
      }
      if ([string]::IsNullOrWhiteSpace([string]$value)) { throw 'empty timestamp' }
      [void][DateTimeOffset]::Parse([string]$value)
    } catch {
      throw "RWMCP_LIFECYCLE_STATE_INVALID: invalid $name timestamp."
    }
  }
}

function Get-RwmcpLifecycleState {
  $path = Get-RwmcpLifecycleStatePath
  try {
    if (-not (Test-Path -LiteralPath $path -ErrorAction Stop)) { return New-RwmcpDefaultLifecycleState }
    $state = Get-Content -LiteralPath $path -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    Assert-RwmcpLifecycleState $state
    return $state
  } catch {
    # Keep the original bytes for owner-directed recovery; never reset the epoch.
    throw "RWMCP_LIFECYCLE_STATE_INVALID: unable to read or validate lifecycle journal at $path."
  }
}

function Write-RwmcpLifecycleState($State) {
  Assert-RwmcpLifecycleState $State
  $path = Get-RwmcpLifecycleStatePath
  $dir = Split-Path -Parent $path
  New-Item -ItemType Directory -Force -Path $dir -ErrorAction Stop | Out-Null
  $tmp = "$path.$([guid]::NewGuid().ToString('N')).tmp"
  $backup = "$tmp.bak"
  $json = $State | ConvertTo-Json -Depth 6 -ErrorAction Stop
  try {
    [IO.File]::WriteAllText($tmp, $json + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $path -ErrorAction Stop) {
      # Use a unique backup; retain it if replacement throws.
      [IO.File]::Replace($tmp, $path, $backup, $true)
      Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
    } else {
      [IO.File]::Move($tmp, $path)
    }
    return Get-RwmcpLifecycleState
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
}

function Test-RwmcpLifecycleOwnerAlive($State) {
  if (-not $State -or [string]$State.state -ne 'RUNNING') { return $false }
  if ($null -eq $State.ownerPid -or -not $State.ownerStartedAt) { return $false }
  if ($State.leaseUntil) {
    try {
      if ([DateTimeOffset]::Parse([string]$State.leaseUntil) -le [DateTimeOffset]::UtcNow) { return $false }
    } catch { return $false }
  }
  try {
    $process = Get-Process -Id ([int]$State.ownerPid) -ErrorAction Stop
    $expected = [DateTimeOffset]::Parse([string]$State.ownerStartedAt).UtcDateTime
    return [Math]::Abs(($process.StartTime.ToUniversalTime() - $expected).TotalSeconds) -le 10
  } catch {
    return $false
  }
}

function Test-RwmcpLifecycleTransactionActive {
  $state = Get-RwmcpLifecycleState
  return Test-RwmcpLifecycleOwnerAlive $state
}

function Begin-RwmcpLifecycleTransaction {
  param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('boot','start','restart','update','rollback','recovery')]
    [string]$Kind,
    [ValidateRange(30,3600)][int]$LeaseSeconds = 900,
    [int]$OwnerPid = $PID,
    [string]$Message = ''
  )

  $lock = Acquire-RwmcpLifecycleLock
  try {
    $current = Get-RwmcpLifecycleState
    $active = Test-RwmcpLifecycleOwnerAlive $current
    if ($active) { return $current }

    try { $owner = Get-Process -Id $OwnerPid -ErrorAction Stop }
    catch { throw "Lifecycle owner PID $OwnerPid does not exist." }
    $now = [DateTimeOffset]::UtcNow
    $state = [ordered]@{
      version = 1
      epoch = ([int64]$current.epoch) + 1
      state = 'RUNNING'
      kind = $Kind
      ownerPid = $OwnerPid
      ownerStartedAt = ([DateTimeOffset]$owner.StartTime.ToUniversalTime()).ToString('o')
      leaseUntil = $now.AddSeconds($LeaseSeconds).ToString('o')
      startedAt = $now.ToString('o')
      updatedAt = $now.ToString('o')
      message = if ($Message) { $Message } else { "$Kind lifecycle transaction started" }
    }
    return Write-RwmcpLifecycleState ([pscustomobject]$state)
  } finally {
    Release-RwmcpLifecycleLock $lock
  }
}

function Complete-RwmcpLifecycleTransaction {
  param(
    [Parameter(Mandatory = $true)][int64]$Epoch,
    [ValidateSet('SUCCEEDED','FAILED','CANCELLED')][string]$Outcome = 'SUCCEEDED',
    [string]$Message = ''
  )
  $lock = Acquire-RwmcpLifecycleLock
  try {
    $current = Get-RwmcpLifecycleState
    if ([int64]$current.epoch -ne $Epoch) { return $current }
    if ([string]$current.state -ne 'RUNNING') { return $current }
    $state = [ordered]@{
      version = 1
      epoch = [int64]$current.epoch
      state = $Outcome
      kind = [string]$current.kind
      ownerPid = $null
      ownerStartedAt = $null
      leaseUntil = $null
      startedAt = $current.startedAt
      updatedAt = [DateTimeOffset]::UtcNow.ToString('o')
      message = if ($Message) { $Message } else { "$($current.kind) lifecycle transaction $($Outcome.ToLowerInvariant())" }
    }
    return Write-RwmcpLifecycleState ([pscustomobject]$state)
  } finally {
    Release-RwmcpLifecycleLock $lock
  }
}
