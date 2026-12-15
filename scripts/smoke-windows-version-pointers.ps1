param([Parameter(Mandatory=$true)][string]$BaselineSlot,[Parameter(Mandatory=$true)][string]$CandidateSlot)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$installer=Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\install-windows-release.ps1'
$root=Join-Path ([IO.Path]::GetTempPath()) ('rwmcp-pointer-smoke-'+[guid]::NewGuid().ToString('N'))
$originalLocal=$env:LOCALAPPDATA
$originalApp=$env:APPDATA
$base=Join-Path $root 'Local\RemoteWorkstationMCP'
$versions=Join-Path $base 'versions'
$current=Join-Path $base 'current.txt'
$previous=Join-Path $base 'previous.txt'
$node=(Get-Command node.exe -ErrorAction Stop).Source
function Assert-Value($actual,$expected,$label){
  if ($actual -ne $expected) { throw "Failed $label" }
}
function Read-Pointer($file){ (Get-Content -LiteralPath $file -Raw).Trim() }
function Stage-Slot($source){
  $pkg=Get-Content -LiteralPath (Join-Path $source 'package.json') -Raw|ConvertFrom-Json
  if($pkg.name -ne 'remote-workstation-mcp' -or [string]$pkg.version -notmatch '^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$'){throw 'Invalid slot identity'}
  $dest=Join-Path $versions ('v'+$pkg.version)
  New-Item -ItemType Directory -Path $dest|Out-Null
  foreach($file in @('package.json','dist','node_modules','assets','scripts','plugins')){
    Copy-Item -LiteralPath (Join-Path $source $file) -Destination $dest -Recurse -Force
  }
  $actual=(& $node (Join-Path $dest 'dist\cli.js') --version|Out-String).Trim()
  if($LASTEXITCODE -ne 0){throw 'CLI failed'}
  Assert-Value $actual ([string]$pkg.version) 'slot CLI version'
  return $dest
}
function Invoke-Rollback([bool]$expectSuccess){
  # The installer rollback path is pointer/launcher-only; never invoke Start or Setup.
  $log=Join-Path $root ([guid]::NewGuid().ToString('N')+'.log')
  $err=$log+'.err'
  $proc=Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList @('-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',('"'+$installer+'"'),'-Rollback','-NoSetup') -NoNewWindow -Wait -PassThru -RedirectStandardOutput $log -RedirectStandardError $err
  $code=$proc.ExitCode
  if(($code -eq 0) -ne $expectSuccess){throw "Unexpected rollback exit $code : $(Get-Content -LiteralPath $err -Raw)"}
}
New-Item -ItemType Directory -Path $versions -Force|Out-Null
try{
  $env:LOCALAPPDATA=Join-Path $root 'Local'
  $env:APPDATA=Join-Path $root 'Roaming'
  $old=Stage-Slot $BaselineSlot
  $new=Stage-Slot $CandidateSlot
  Assert-Value ($old -eq $new) $false 'distinct slots'
  Set-Content -LiteralPath $current -Value $new
  Invoke-Rollback $false
  Assert-Value (Read-Pointer $current) $new 'missing previous'
  Set-Content -LiteralPath $previous -Value $old
  Invoke-Rollback $true
  Assert-Value (Read-Pointer $current) $old 'rollback'
  Assert-Value (Read-Pointer $previous) $new 'previous preserved'
  Invoke-Rollback $true
  Assert-Value (Read-Pointer $current) $new 'reverse rollback'
  Assert-Value (Read-Pointer $previous) $old 'reverse previous'
  $runtime=Join-Path $base 'runtime'
  New-Item -ItemType Directory -Path $runtime -Force|Out-Null
  $interlock=Join-Path $runtime 'work-session-interlocks.json'
  @{version=1;records=@(@{pid=$PID;label='disposable-smoke'})}|ConvertTo-Json -Depth 4|Set-Content -LiteralPath $interlock
  Invoke-Rollback $false
  Assert-Value (Read-Pointer $current) $new 'active interlock'
  Remove-Item -LiteralPath $interlock
  $lock=Join-Path $base '.version-pointer-switch'
  New-Item -ItemType Directory -Path $lock|Out-Null
  Invoke-Rollback $false
  Assert-Value (Read-Pointer $current) $new 'existing transaction lock'
  Remove-Item -LiteralPath $lock
  Set-Content -LiteralPath $previous -Value $BaselineSlot
  Invoke-Rollback $false
  Assert-Value (Read-Pointer $current) $new 'out of slot path'
  Set-Content -LiteralPath $previous -Value $old
  Assert-Value (Test-Path -LiteralPath (Join-Path $base 'bin\rwmcp.ps1')) $true 'stable launcher'
  [pscustomobject]@{ok=$true;pointerRollback=$true;reverseRollback=$true;missingPreviousRejected=$true;activeInterlockRejected=$true;transactionLockRejected=$true;outsideSlotRejected=$true;realCliVersion=$true;liveServiceTouched=$false}|ConvertTo-Json -Compress
}finally{
  $env:LOCALAPPDATA=$originalLocal
  $env:APPDATA=$originalApp
  Remove-Item -LiteralPath $root -Recurse -Force
}
