param(
  [string]$Version = 'latest',
  [switch]$SkipPrerequisites,
  [switch]$NoSetup,
  [switch]$Rollback
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Repo = 'Tunglam0605/remote-workstation-mcp'
$LocalBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
$Base = Join-Path $LocalBase 'RemoteWorkstationMCP'
$VersionsDir = Join-Path $Base 'versions'
$BinDir = Join-Path $Base 'bin'
$ConfigDir = Join-Path $Base 'config'
$CurrentFile = Join-Path $Base 'current.txt'
$PreviousFile = Join-Path $Base 'previous.txt'
New-Item -ItemType Directory -Force -Path $Base, $VersionsDir, $BinDir, $ConfigDir | Out-Null

function Refresh-Path {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = @($machine, $user) -join ';'
}

function Test-ReleaseSlotMatchesPackage([string]$Slot, [string]$PackageDir) {
  if (-not (Test-Path -LiteralPath $Slot) -or -not (Test-Path -LiteralPath $PackageDir)) { return $false }
  $packageRoot = [IO.Path]::GetFullPath($PackageDir).TrimEnd('\')
  foreach ($sourceFile in Get-ChildItem -LiteralPath $PackageDir -File -Recurse -ErrorAction Stop) {
    $relative = $sourceFile.FullName.Substring($packageRoot.Length).TrimStart('\','/')
    $targetFile = Join-Path $Slot $relative
    if (-not (Test-Path -LiteralPath $targetFile -PathType Leaf)) { return $false }
    $targetInfo = Get-Item -LiteralPath $targetFile -ErrorAction Stop
    if ($targetInfo.Length -ne $sourceFile.Length) { return $false }
    $sourceHash = (Get-FileHash -LiteralPath $sourceFile.FullName -Algorithm SHA256).Hash
    $targetHash = (Get-FileHash -LiteralPath $targetFile -Algorithm SHA256).Hash
    if (-not [string]::Equals($sourceHash, $targetHash, [StringComparison]::OrdinalIgnoreCase)) { return $false }
  }
  return $true
}

function Test-SamePath([string]$Left, [string]$Right) {
  if (-not $Left -or -not $Right) { return $false }
  return [string]::Equals(
    [IO.Path]::GetFullPath($Left).TrimEnd('\'),
    [IO.Path]::GetFullPath($Right).TrimEnd('\'),
    [StringComparison]::OrdinalIgnoreCase
  )
}

function Assert-ManagedVersionSlot([string]$Root) {
  if ([string]::IsNullOrWhiteSpace($Root)) { throw 'Version slot path is empty.' }
  $item = Get-Item -LiteralPath $Root -ErrorAction Stop
  $versions = Get-Item -LiteralPath $VersionsDir -ErrorAction Stop
  if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      ($versions.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      -not (Test-SamePath $item.Parent.FullName $versions.FullName)) {
    throw "Runtime target is not a direct managed version slot: $Root"
  }
  $pkg = Get-Content -LiteralPath (Join-Path $item.FullName 'package.json') -Raw | ConvertFrom-Json
  if ($pkg.name -ne 'remote-workstation-mcp' -or
      [string]$pkg.version -notmatch '^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$' -or
      $item.Name -ne ('v' + [string]$pkg.version)) {
    throw "Runtime slot identity mismatch: $Root"
  }
  $node = Get-Command node.exe -ErrorAction Stop
  $actual = (& $node.Source (Join-Path $item.FullName 'dist\cli.js') --version 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $actual -ne [string]$pkg.version) { throw "Runtime slot CLI version mismatch: $Root" }
}

function Write-VersionPointer([string]$File, [string]$Value) {
  if (-not $Value) {
    if (Test-Path -LiteralPath $File) { Remove-Item -LiteralPath $File -Force }
    return
  }
  $nonce = [guid]::NewGuid().ToString('N')
  $tmp = "$File.$nonce.tmp"
  $backup = "$File.$nonce.bak"
  try {
    [IO.File]::WriteAllText($tmp, $Value + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $File) {
      [IO.File]::Replace($tmp, $File, $backup, $true)
    } else { [IO.File]::Move($tmp, $File) }
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
    if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force }
  }
}

# This transaction changes pointers and the stable launcher only.
# Managed runtime restart/health belongs to the existing lifecycle controller.
function Switch-VersionPointers([string]$Target) {
  Assert-ManagedVersionSlot $Target
  $lock = Join-Path $Base '.version-pointer-switch'
  New-Item -ItemType Directory -Path $lock -ErrorAction Stop | Out-Null
  $retain = $false
  try {
    $old = if (Test-Path -LiteralPath $CurrentFile) { (Get-Content -LiteralPath $CurrentFile -Raw).Trim() } else { '' }
    $prior = if (Test-Path -LiteralPath $PreviousFile) { (Get-Content -LiteralPath $PreviousFile -Raw).Trim() } else { '' }
    if ($old) { Assert-ManagedVersionSlot $old }
    if ($prior) { Assert-ManagedVersionSlot $prior }
    $journal = @{version=1; pid=$PID; old=$old; previous=$prior; next=$Target; startedAt=[DateTime]::UtcNow.ToString('o')}
    [IO.File]::WriteAllText((Join-Path $lock 'journal.json'), ($journal | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
    try {
      if ($old -and -not (Test-SamePath $old $Target)) { Write-VersionPointer $PreviousFile $old }
      Write-VersionPointer $CurrentFile $Target
      Write-StableLauncher $Target
    } catch {
      $failure = $_
      try {
        Write-VersionPointer $CurrentFile $old
        Write-VersionPointer $PreviousFile $prior
        if ($old) { Write-StableLauncher $old }
      } catch {
        $retain = $true
        throw "VERSION_POINTER_RECOVERY_UNVERIFIED: inspect $lock; $($_.Exception.Message)"
      }
      throw $failure
    }
  } finally {
    if (-not $retain) {
      $journalFile = Join-Path $lock 'journal.json'
      if (Test-Path -LiteralPath $journalFile) { Remove-Item -LiteralPath $journalFile -Force }
      Remove-Item -LiteralPath $lock -Force
    }
  }
}

function Resolve-CommandPath([string]$Command, [string]$WingetId, [string[]]$KnownPaths = @()) {
  $existing = Get-Command $Command -ErrorAction SilentlyContinue
  if ($existing) { return $existing.Source }
  foreach ($candidate in $KnownPaths) {
    if ($candidate -and (Test-Path $candidate)) { return $candidate }
  }
  if ($SkipPrerequisites) { throw "Required command '$Command' is missing." }
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if (-not $winget) {
    throw "Required command '$Command' is missing and winget is unavailable. Install $WingetId, then rerun this installer."
  }
  Write-Host "Installing prerequisite $WingetId..." -ForegroundColor Cyan
  & $winget.Source install --id $WingetId -e --accept-source-agreements --accept-package-agreements --silent
  if ($LASTEXITCODE -ne 0) { throw "winget failed to install $WingetId (exit $LASTEXITCODE)." }
  Refresh-Path
  $installed = Get-Command $Command -ErrorAction SilentlyContinue
  if ($installed) { return $installed.Source }
  foreach ($candidate in $KnownPaths) {
    if ($candidate -and (Test-Path $candidate)) { return $candidate }
  }
  throw "$WingetId was installed but '$Command' could not be located. Restart Windows and retry only if the installer cannot continue automatically."
}

function Write-StableLauncher([string]$CurrentRoot) {
  $launcher = Join-Path $BinDir 'rwmcp.ps1'
  $content = @'
param(
  [ValidateSet('Setup','Start','StartOpenAI','Boot','Stop','Restart','Status','AutostartOn','AutostartOff','Update','UpdateCheck','AutoUpdateOn','AutoUpdateOff','Rollback')]
  [string]$Action = 'Setup'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$Base = Split-Path -Parent $PSScriptRoot
$CurrentFile = Join-Path $Base 'current.txt'
$PreviousFile = Join-Path $Base 'previous.txt'
$Installer = Join-Path $Base 'bin\install-windows-release.ps1'
$Updater = Join-Path $Base 'bin\update-windows.ps1'
$env:RWMCP_POLICY = Join-Path $Base 'config\policy.yaml'
$env:RWMCP_HOSTS = Join-Path $Base 'config\hosts.yaml'

function Get-CurrentRoot {
  if (-not (Test-Path $CurrentFile)) { throw 'Remote Workstation MCP current runtime pointer is missing.' }
  $root = (Get-Content -Path $CurrentFile -Raw).Trim()
  if (-not (Test-Path $root)) { throw "Installed runtime does not exist: $root" }
  return $root
}

function Get-RootVersion([string]$Root) {
  try {
    $manifest = Get-Content -Path (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json
    return [string]$manifest.version
  } catch { return '' }
}

function Cleanup-VersionSlots {
  try {
    $versionsDir = Join-Path $Base 'versions'
    if (-not (Test-Path $versionsDir)) { return }
    $protected = @()
    foreach ($pointer in @($CurrentFile, $PreviousFile)) {
      if (-not (Test-Path $pointer)) { continue }
      $value = (Get-Content -Path $pointer -Raw).Trim()
      if ($value -and (Test-Path $value)) { $protected += [IO.Path]::GetFullPath($value) }
    }
    $extraKept = 0
    $dirs = @(Get-ChildItem -LiteralPath $versionsDir -Directory -ErrorAction SilentlyContinue | Sort-Object LastWriteTimeUtc -Descending)
    foreach ($dir in $dirs) {
      $full = [IO.Path]::GetFullPath($dir.FullName)
      $isProtected = $false
      foreach ($keep in $protected) {
        if ([string]::Equals($full, $keep, [StringComparison]::OrdinalIgnoreCase)) { $isProtected = $true; break }
      }
      if ($isProtected) { continue }
      # Keep one additional older slot besides current + previous for emergency
      # inspection while bounding long-term disk growth from automatic updates.
      if ($extraKept -lt 1) { $extraKept += 1; continue }
      Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction Stop
    }
  } catch {
    Write-Warning "Old version-slot cleanup was skipped: $($_.Exception.Message)"
  }
}

function Invoke-Runtime([string]$RuntimeAction, [string]$Mode = 'OpenAI', [string]$Root = '') {
  if (-not $Root) { $Root = Get-CurrentRoot }
  $script = Join-Path $Root 'scripts\runtime-control-windows.ps1'
  if ($RuntimeAction -in @('Start','Restart','RegisterStartup')) {
    & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $script -Action $RuntimeAction -Mode $Mode -Root $Root
  } else {
    & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $script -Action $RuntimeAction -Root $Root
  }
  if ($LASTEXITCODE -ne 0) { throw "Runtime action $RuntimeAction failed with exit code $LASTEXITCODE." }
}

function Invoke-Updater([string]$UpdateAction, [switch]$Quiet) {
  if (-not (Test-Path $Updater)) { return }
  $args = @('-NoLogo','-NoProfile','-ExecutionPolicy','Bypass','-File',$Updater,'-Action',$UpdateAction)
  if ($Quiet) { $args += '-Quiet' }
  & powershell.exe @args
  if ($LASTEXITCODE -ne 0) { throw "Updater action $UpdateAction failed with exit code $LASTEXITCODE." }
}

function Invoke-SafeBoot {
  $before = Get-CurrentRoot
  try {
    Invoke-Updater 'InstallAuto' -Quiet
  } catch {
    Write-Warning "Automatic update check failed; starting the installed version: $($_.Exception.Message)"
  }
  $candidate = Get-CurrentRoot
  try {
    Invoke-Runtime 'Start' 'OpenAI' $candidate
    Cleanup-VersionSlots
  } catch {
    if (-not [string]::Equals($candidate, $before, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path $PreviousFile)) {
      $failedVersion = Get-RootVersion $candidate
      if ($failedVersion -and (Test-Path $Updater)) {
        try { & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $Updater -Action MarkFailed -Version $failedVersion -Quiet | Out-Null } catch {}
      }
      Write-Warning "Updated runtime failed health/readiness checks. Rolling back to the previous slot."
      & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $Installer -Rollback -NoSetup
      if ($LASTEXITCODE -ne 0) { throw 'Automatic rollback failed.' }
      Invoke-Runtime 'Start' 'OpenAI' (Get-CurrentRoot)
      return
    }
    throw
  }
}

$Root = Get-CurrentRoot
switch ($Action) {
  'Setup' { & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\setup-web-windows.ps1') }
  'Start' { Invoke-Runtime 'Start' 'Local' $Root }
  'StartOpenAI' { Invoke-Runtime 'Start' 'OpenAI' $Root }
  'Boot' { Invoke-SafeBoot }
  'Stop' { Invoke-Runtime 'Stop' 'OpenAI' $Root }
  'Restart' {
    $safeRestart = Join-Path $Root 'scripts\safe-restart-windows.ps1'
    & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $safeRestart -Root $Root -Mode OpenAI
    if ($LASTEXITCODE -ne 0) { throw "Safe runtime restart failed with exit code $LASTEXITCODE." }
  }
  'Status' { Invoke-Runtime 'Status' 'OpenAI' $Root }
  'AutostartOn' { Invoke-Runtime 'RegisterStartup' 'OpenAI' $Root }
  'AutostartOff' { Invoke-Runtime 'UnregisterStartup' 'OpenAI' $Root }
  'UpdateCheck' { Invoke-Updater 'Check' }
  'AutoUpdateOn' { Invoke-Updater 'Enable' }
  'AutoUpdateOff' { Invoke-Updater 'Disable' }
  'Update' {
    $before = Get-CurrentRoot
    try { Invoke-Runtime 'Stop' 'OpenAI' $before } catch {}
    Invoke-Updater 'Install'
    $candidate = Get-CurrentRoot
    try {
      Invoke-Runtime 'Start' 'OpenAI' $candidate
      Cleanup-VersionSlots
    } catch {
      $failedVersion = Get-RootVersion $candidate
      if ($failedVersion -and (Test-Path $Updater)) {
        try { & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $Updater -Action MarkFailed -Version $failedVersion -Quiet | Out-Null } catch {}
      }
      if (Test-Path $PreviousFile) {
        & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $Installer -Rollback -NoSetup
        if ($LASTEXITCODE -eq 0) { Invoke-Runtime 'Start' 'OpenAI' (Get-CurrentRoot) }
      }
      throw
    }
  }
  'Rollback' {
    try { Invoke-Runtime 'Stop' 'OpenAI' $Root } catch {}
    & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $Installer -Rollback -NoSetup
    if ($LASTEXITCODE -ne 0) { throw 'Rollback failed.' }
    Invoke-Runtime 'Start' 'OpenAI' (Get-CurrentRoot)
  }
}
'@
  [IO.File]::WriteAllText($launcher, $content + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
  # Prefer the launcher shipped by the newly installed runtime slot. This prevents
  # an older installer from leaving an older stable launcher behind after upgrade.
  $launcherTemplate = Join-Path $CurrentRoot 'scripts\rwmcp-launcher-windows.ps1'
  if (Test-Path $launcherTemplate) { Copy-Item -Path $launcherTemplate -Destination $launcher -Force }
  Copy-Item -Path (Join-Path $CurrentRoot 'scripts\install-windows-release.ps1') -Destination (Join-Path $BinDir 'install-windows-release.ps1') -Force
  $updateScript = Join-Path $CurrentRoot 'scripts\update-windows.ps1'
  if (Test-Path $updateScript) { Copy-Item -Path $updateScript -Destination (Join-Path $BinDir 'update-windows.ps1') -Force }
}

function Install-TuiLauncher([string]$NodeExe) {
  $psLauncher = Join-Path $BinDir 'rwmcp-tui.ps1'
  $cmdLauncher = Join-Path $BinDir 'rwmcp-tui.cmd'
  $escapedNode = $NodeExe.Replace("'", "''")
  $content = @'
param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$TuiArgs
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$Base = Split-Path -Parent $PSScriptRoot
$CurrentFile = Join-Path $Base 'current.txt'
if (-not (Test-Path $CurrentFile)) { throw 'Remote Workstation MCP current runtime pointer is missing.' }
$Root = (Get-Content -Path $CurrentFile -Raw).Trim()
if (-not (Test-Path $Root)) { throw "Installed runtime does not exist: $Root" }
$NodeExe = '__NODE_EXE__'
$Tui = Join-Path $Root 'dist\tui-cli.js'
if (-not (Test-Path $Tui)) { throw "TUI entrypoint is missing: $Tui" }
& $NodeExe $Tui @TuiArgs
exit $LASTEXITCODE
'@.Replace('__NODE_EXE__', $escapedNode)
  [IO.File]::WriteAllText($psLauncher, $content + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
  $cmd = '@echo off' + [Environment]::NewLine + 'powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0rwmcp-tui.ps1" %*' + [Environment]::NewLine
  [IO.File]::WriteAllText($cmdLauncher, $cmd, (New-Object Text.ASCIIEncoding))

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $parts = @($userPath -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  if (-not ($parts -contains $BinDir)) {
    $newUserPath = if ([string]::IsNullOrWhiteSpace($userPath)) { $BinDir } else { "$userPath;$BinDir" }
    [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
  }
  if (-not (($env:Path -split ';') -contains $BinDir)) { $env:Path = "$env:Path;$BinDir" }
}
function Install-Shortcut {
  try {
    $programs = [Environment]::GetFolderPath('Programs')
    $shortcutPath = Join-Path $programs 'Remote Workstation MCP.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = 'powershell.exe'
    $launcher = Join-Path $BinDir 'rwmcp.ps1'
    $shortcut.Arguments = "-NoLogo -NoProfile -ExecutionPolicy Bypass -File `"$launcher`" -Action Setup"
    $shortcut.WorkingDirectory = $Base
    $shortcut.Description = 'Remote Workstation MCP Setup & Control Center'
    $shortcut.Save()
  } catch {
    Write-Host "Start Menu shortcut was not created: $($_.Exception.Message)" -ForegroundColor Yellow
  }
}

function Initialize-AutoUpdate {
  $updater = Join-Path $BinDir 'update-windows.ps1'
  $updateState = Join-Path $Base 'update.json'
  if (-not (Test-Path $updater)) { return }
  if (Test-Path $updateState) { return }
  try {
    & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $updater -Action Enable -Quiet
    if ($LASTEXITCODE -ne 0) { throw "Updater initialization failed with exit code $LASTEXITCODE." }
  } catch {
    Write-Host "Automatic stable updates could not be initialized: $($_.Exception.Message)" -ForegroundColor Yellow
  }
}

function Migrate-ExistingAutostart {
  $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  $runName = 'RemoteWorkstationMCP'
  try {
    $existing = Get-ItemProperty -Path $runKey -Name $runName -ErrorAction Stop
    if ([string]::IsNullOrWhiteSpace([string]$existing.$runName)) { return }
    $launcher = Join-Path $BinDir 'rwmcp.ps1'
    $command = "powershell.exe -NoLogo -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcher`" -Action Boot"
    New-Item -Path $runKey -Force | Out-Null
    New-ItemProperty -Path $runKey -Name $runName -Value $command -PropertyType String -Force | Out-Null
  } catch {
    # No existing registration means this is a first-time install. The setup
    # wizard will enable start-at-logon only after configuration succeeds.
  }
}

if ($Rollback) {
  if (-not (Test-Path $PreviousFile)) { throw 'No previous installed version is available for rollback.' }
  $previous = (Get-Content -Path $PreviousFile -Raw).Trim()
  if (-not (Test-Path $previous)) { throw "Previous runtime slot does not exist: $previous" }
  $current = if (Test-Path $CurrentFile) { (Get-Content -Path $CurrentFile -Raw).Trim() } else { '' }
  if (-not $current) { throw 'Current runtime pointer missing; inspect manually.' }
  Assert-ManagedVersionSlot $current
  $interlock = Join-Path $current 'scripts\work-session-interlock-windows.ps1'
  if (-not (Test-Path -LiteralPath $interlock -PathType Leaf)) { throw 'Runtime lifecycle interlock helper missing; inspect manually.' }
  . $interlock
  Assert-NoRwmcpActiveWorkSessionInterlocks -Operation 'version pointer rollback'
  Switch-VersionPointers $previous
  Write-Host "Rolled back current runtime to: $previous" -ForegroundColor Green
  exit 0
}

$programFilesRoot = $env:ProgramFiles
if ([string]::IsNullOrWhiteSpace($programFilesRoot)) {
  $programFilesRoot = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)
}
$programFilesX86Root = ${env:ProgramFiles(x86)}
if ([string]::IsNullOrWhiteSpace($programFilesX86Root)) {
  $programFilesX86Root = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)
}

$nodeKnown = @()
$npmKnown = @()
$gitKnown = @()
if (-not [string]::IsNullOrWhiteSpace($programFilesRoot)) {
  $nodeKnown += (Join-Path $programFilesRoot 'nodejs\node.exe')
  $npmKnown += (Join-Path $programFilesRoot 'nodejs\npm.cmd')
  $gitKnown += (Join-Path $programFilesRoot 'Git\cmd\git.exe')
}
if (-not [string]::IsNullOrWhiteSpace($programFilesX86Root)) {
  $gitKnown += (Join-Path $programFilesX86Root 'Git\cmd\git.exe')
}
if ($env:LOCALAPPDATA) { $gitKnown += (Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe') }
$NodeExe = Resolve-CommandPath 'node' 'OpenJS.NodeJS.LTS' $nodeKnown
$NpmExe = Resolve-CommandPath 'npm' 'OpenJS.NodeJS.LTS' $npmKnown
# Git is not required by the updater itself, but it backs the built-in Git MCP
# tools. Install it automatically on a new engineering workstation so the
# one-time setup yields the complete default capability set.
$GitExe = Resolve-CommandPath 'git' 'Git.Git' $gitKnown
$TarExe = (Get-Command tar.exe -ErrorAction SilentlyContinue).Source
if (-not $TarExe) { throw 'Windows tar.exe is required to extract the verified release package.' }

$nodeVersion = (& $NodeExe --version).TrimStart('v')
$nodeMajor = [int]($nodeVersion.Split('.')[0])
if ($nodeMajor -lt 22) {
  if ($SkipPrerequisites) { throw "Node.js 22+ is required. Found v$nodeVersion." }
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if (-not $winget) { throw "Node.js 22+ is required. Found v$nodeVersion and winget is unavailable for automatic upgrade." }
  Write-Host "Upgrading Node.js LTS (found v$nodeVersion)..." -ForegroundColor Cyan
  & $winget.Source upgrade --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements --silent
  if ($LASTEXITCODE -ne 0) {
    # Some winget states report no installed package to upgrade; install is safe/idempotent.
    & $winget.Source install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements --silent
    if ($LASTEXITCODE -ne 0) { throw "winget failed to upgrade Node.js LTS (exit $LASTEXITCODE)." }
  }
  Refresh-Path
  $NodeExe = Resolve-CommandPath 'node' 'OpenJS.NodeJS.LTS' $nodeKnown
  $NpmExe = Resolve-CommandPath 'npm' 'OpenJS.NodeJS.LTS' $npmKnown
  $nodeVersion = (& $NodeExe --version).TrimStart('v')
  $nodeMajor = [int]($nodeVersion.Split('.')[0])
  if ($nodeMajor -lt 22) { throw "Node.js upgrade completed but v$nodeVersion is still below required v22." }
}

$headers = @{ 'User-Agent' = 'remote-workstation-mcp-windows-installer' }
$releaseUri = if ($Version -eq 'latest') {
  "https://api.github.com/repos/$Repo/releases/latest"
} else {
  $tag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
  "https://api.github.com/repos/$Repo/releases/tags/$tag"
}
Write-Host "Resolving Remote Workstation MCP release ($Version)..." -ForegroundColor Cyan
$release = Invoke-RestMethod -Uri $releaseUri -Headers $headers -UseBasicParsing
$tagName = [string]$release.tag_name
$tagPattern = if ($Version -eq 'latest') { '^v\d+\.\d+\.\d+$' } else { '^v\d+\.\d+\.\d+(?:-dev\.\d+)?$' }
if ($tagName -notmatch $tagPattern) { throw "Unexpected release tag for '$Version': $tagName" }
$assetName = "remote-workstation-mcp-$tagName.tgz"
$packageAsset = @($release.assets | Where-Object { $_.name -eq $assetName }) | Select-Object -First 1
$sumAsset = @($release.assets | Where-Object { $_.name -eq 'SHA256SUMS.txt' }) | Select-Object -First 1
if (-not $packageAsset -or -not $sumAsset) { throw "Release $tagName is missing required package/checksum assets." }

$TempDir = Join-Path ([IO.Path]::GetTempPath()) ("rwmcp-install-" + [Guid]::NewGuid().ToString('N'))
$PackagePath = Join-Path $TempDir $assetName
$SumPath = Join-Path $TempDir 'SHA256SUMS.txt'
$StageDir = Join-Path $TempDir 'stage'
New-Item -ItemType Directory -Force -Path $TempDir, $StageDir | Out-Null

try {
  Write-Host "Downloading $assetName..."
  Invoke-WebRequest -Uri $packageAsset.browser_download_url -OutFile $PackagePath -Headers $headers -UseBasicParsing
  Invoke-WebRequest -Uri $sumAsset.browser_download_url -OutFile $SumPath -Headers $headers -UseBasicParsing
  $sumLine = Get-Content -Path $SumPath | Where-Object { $_ -match [regex]::Escape($assetName) } | Select-Object -First 1
  if (-not $sumLine -or $sumLine -notmatch '^([0-9a-fA-F]{64})\s+') { throw 'SHA256SUMS.txt does not contain a valid checksum for the release package.' }
  $expected = $Matches[1].ToLowerInvariant()
  $actual = (Get-FileHash -Path $PackagePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "Release package SHA-256 mismatch. Expected $expected but got $actual." }
  Write-Host "SHA-256 verified: $actual" -ForegroundColor Green

  & $TarExe -xzf $PackagePath -C $StageDir
  if ($LASTEXITCODE -ne 0) { throw "tar.exe failed to extract the release package (exit $LASTEXITCODE)." }
  $packageDir = Join-Path $StageDir 'package'
  if (-not (Test-Path (Join-Path $packageDir 'package.json'))) { throw 'Extracted release package is missing package.json.' }
  $manifest = Get-Content -Path (Join-Path $packageDir 'package.json') -Raw | ConvertFrom-Json
  if ("v$($manifest.version)" -ne $tagName) { throw "Release manifest version $($manifest.version) does not match $tagName." }

  $Slot = Join-Path $VersionsDir $tagName
  $currentRoot = if (Test-Path $CurrentFile) { (Get-Content -Path $CurrentFile -Raw).Trim() } else { '' }
  $slotIsCurrent = $currentRoot -and (Test-SamePath $currentRoot $Slot)

  if (Test-Path $Slot) {
    if ($slotIsCurrent) {
      if (-not (Test-ReleaseSlotMatchesPackage $Slot $packageDir)) {
        throw "Current runtime slot $Slot does not match the verified $tagName release package. Refusing in-place repair of an active slot; roll back or switch away from this slot, then reinstall."
      }
      Write-Host "Runtime slot already active and verified against the release package: $Slot" -ForegroundColor Yellow
    } else {
      # Never delete a retained version slot, especially the rollback target.
      if (-not (Test-ReleaseSlotMatchesPackage $Slot $packageDir)) {
        throw "Existing version slot $Slot differs from verified package; retain it and inspect explicitly."
      }
      Write-Host "Retained runtime slot matches verified package: $Slot" -ForegroundColor Yellow
    }
  }

  if (-not (Test-Path $Slot)) {
    Write-Host "Installing runtime slot $Slot..." -ForegroundColor Cyan
    Move-Item -Path $packageDir -Destination $Slot
    Push-Location $Slot
    try {
      if (Test-Path -LiteralPath 'npm-shrinkwrap.json' -PathType Leaf) {
        & $NpmExe ci --omit=dev --no-audit --no-fund --ignore-scripts
      } else {
        & $NpmExe install --omit=dev --no-audit --no-fund --ignore-scripts
      }
      if ($LASTEXITCODE -ne 0) { throw "npm install failed (exit $LASTEXITCODE)." }

    } finally { Pop-Location }
  }

  # Check the actual retained or new CLI before running any integration installer.
  $reportedVersion = (& $NodeExe (Join-Path $Slot 'dist\cli.js') --version 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $reportedVersion -ne [string]$manifest.version) {
    throw "Installed runtime version check failed; preserve slot for inspection: $reportedVersion"
  }

  # A release slot can already exist after an interrupted or partial install.
  # Always validate/repair the OpenAI tunnel-client before activating the slot;
  # the tunnel installer is idempotent and verifies the pinned binary checksum.
  $tunnelInstaller = Join-Path $Slot 'scripts\install-openai-tunnel-windows.ps1'
  if (-not (Test-Path $tunnelInstaller)) {
    throw "Runtime slot is missing the OpenAI tunnel-client installer: $tunnelInstaller"
  }
  & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $tunnelInstaller
  if ($LASTEXITCODE -ne 0) { throw 'OpenAI tunnel-client installation failed.' }

  # v0.36+ packages may include the owner-visible Existing Chrome Bridge. Stage
  # the extension/native host into stable per-user state before slot activation
  # so Chrome never depends on a version-slot or source-worktree path.
  $chromeBridgeInstaller = Join-Path $Slot 'scripts\install-chrome-bridge-windows.ps1'
  if (Test-Path $chromeBridgeInstaller) {
    & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $chromeBridgeInstaller -RepoRoot $Slot -NodePath $NodeExe
    if ($LASTEXITCODE -ne 0) { throw 'Chrome bridge staging failed.' }
  }

  $oldCurrent = if (Test-Path $CurrentFile) { (Get-Content -Path $CurrentFile -Raw).Trim() } else { '' }
  if ($oldCurrent) {
    Assert-ManagedVersionSlot $oldCurrent
    $interlock = Join-Path $oldCurrent 'scripts\work-session-interlock-windows.ps1'
    if (-not (Test-Path -LiteralPath $interlock -PathType Leaf)) { throw 'Runtime lifecycle interlock helper missing; inspect manually.' }
    . $interlock
    Assert-NoRwmcpActiveWorkSessionInterlocks -Operation 'version pointer install'
  }
  Switch-VersionPointers $Slot
  Install-TuiLauncher $NodeExe
  Install-Shortcut
  Initialize-AutoUpdate
  Migrate-ExistingAutostart

  $env:RWMCP_POLICY = Join-Path $ConfigDir 'policy.yaml'
  $env:RWMCP_HOSTS = Join-Path $ConfigDir 'hosts.yaml'

  Write-Host ''
  Write-Host "Remote Workstation MCP $tagName installed." -ForegroundColor Green
  Write-Host "Current runtime: $Slot"
  Write-Host "Control launcher: $(Join-Path $BinDir 'rwmcp.ps1')"
  if (Test-Path $PreviousFile) { Write-Host "Rollback slot: $((Get-Content $PreviousFile -Raw).Trim())" }

  if (-not $NoSetup) {
    Write-Host 'Opening the local Setup & Control Center...' -ForegroundColor Cyan
    & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File (Join-Path $BinDir 'rwmcp.ps1') -Action Setup
  }
} finally {
  Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
