<#
.SYNOPSIS
  Seed Berry Bot Runtime A/B slots on Windows and optionally install the
  `BerryBotRuntime` Windows service supervised by the immutable `berry-shim.exe`
  (`2.2-W2-06`).

.DESCRIPTION
  - Seeds slot-a under `%LOCALAPPDATA%\Berry\runtime` (or -RuntimeRoot).
  - Handles a running/locked `.exe` by stopping the service first and, if
    slot-a's executable is still locked, renaming the old file aside
    (`*.old-<stamp>`) before re-seeding (`Seed-SlotA`).
  - With -RegisterService: creates/updates the service via sc.exe, writes
    restart-on-failure policy and, when runtime.env exists, loads its KEY=VALUE
    lines into the service registry `Environment` value.
  - With -UnregisterService: stops and deletes the service.

.PARAMETER RuntimeRoot
  Runtime A/B root. Default: $env:BERRY_RUNTIME_ROOT, else
  $env:BERRY_RUNTIME_STATE_DIR\runtime, else %LOCALAPPDATA%\Berry\runtime.

.PARAMETER BotBin
  Path to berry-bot.exe to seed into slot-a (default: beside this script).

.PARAMETER ShimBin
  Path to berry-shim.exe (default: beside this script).

.PARAMETER EnvFile
  Optional runtime.env file (KEY=VALUE per line) to copy into the service's
  Environment registry value. Default: <parent of runtime>\runtime.env.
#>
[CmdletBinding()]
param(
    [string]$RuntimeRoot = $(if ($env:BERRY_RUNTIME_ROOT) { $env:BERRY_RUNTIME_ROOT } elseif ($env:BERRY_RUNTIME_STATE_DIR) { Join-Path $env:BERRY_RUNTIME_STATE_DIR 'runtime' } elseif ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Berry\runtime' } else { Join-Path $env:USERPROFILE '.berry\runtime' }),
    [string]$BotBin = '',
    [string]$ShimBin = '',
    [string]$ServiceName = 'BerryBotRuntime',
    [string]$DisplayName = 'Berry Bot Runtime',
    [string]$EnvFile = '',
    [switch]$RegisterService,
    [switch]$UnregisterService
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$Message) {
    Write-Host "==> $Message"
}

function Stop-BerryServiceIfRunning {
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($null -ne $svc -and $svc.Status -ne 'Stopped') {
        Write-Step "Stopping service $ServiceName"
        Stop-Service -Name $ServiceName -Force -ErrorAction Stop
        $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
    }
}

function Seed-SlotA {
    param([string]$Shim, [string]$Bot, [string]$Root)
    & $Shim install $Bot --root $Root | Out-Host
    if ($LASTEXITCODE -eq 0) { return }
    # A lingering slot-a berry-bot.exe can still be mapped even after the
    # service stops. Windows allows renaming a running executable even though
    # it cannot be overwritten; move it aside and seed slot-a again.
    $slotBin = Join-Path $Root 'slots\slot-a\berry-bot.exe'
    if (-not (Test-Path -LiteralPath $slotBin)) {
        throw "berry-shim install failed (exit $LASTEXITCODE)"
    }
    $stamp = Get-Date -Format 'yyyyMMddHHmmss'
    $aside = "$slotBin.old-$stamp"
    Move-Item -LiteralPath $slotBin -Destination $aside -Force
    Write-Host "    locked slot-a executable renamed aside: $aside"
    & $Shim install $Bot --root $Root | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "berry-shim install failed (exit $LASTEXITCODE)" }
}

function Read-EnvFileLines {
    param([string]$Path)
    $entries = New-Object System.Collections.Generic.List[string]
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $entries }
    foreach ($line in Get-Content -LiteralPath $Path) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
        $idx = $trimmed.IndexOf('=')
        if ($idx -le 0) { continue }
        $key = $trimmed.Substring(0, $idx).Trim()
        $value = $trimmed.Substring($idx + 1).Trim()
        if ($key) { $entries.Add("$key=$value") }
    }
    return $entries
}

if (-not $BotBin) {
    $BotBin = Join-Path $PSScriptRoot 'berry-bot.exe'
}
if (-not $ShimBin) {
    $ShimBin = Join-Path $PSScriptRoot 'berry-shim.exe'
}
if (-not $EnvFile) {
    $EnvFile = Join-Path (Split-Path -Parent $RuntimeRoot) 'runtime.env'
}

if ($UnregisterService) {
    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
        Stop-BerryServiceIfRunning
        Write-Step "Deleting service $ServiceName"
        & sc.exe delete $ServiceName | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "sc.exe delete $ServiceName failed (exit $LASTEXITCODE)" }
    } else {
        Write-Host "service $ServiceName is not installed"
    }
    exit 0
}

if (-not (Test-Path -LiteralPath $BotBin)) { throw "berry-bot binary not found: $BotBin" }
if (-not (Test-Path -LiteralPath $ShimBin)) { throw "berry-shim binary not found: $ShimBin" }

Stop-BerryServiceIfRunning

# Seed slot-a using the immutable shim itself (creates slots/slot-a/berry-bot.exe,
# berry.exe alias, manifest.json, current pointer and slot-state.json).
if (-not (Test-Path -LiteralPath $RuntimeRoot)) {
    New-Item -ItemType Directory -Path $RuntimeRoot -Force | Out-Null
}
Seed-SlotA -Shim $ShimBin -Bot $BotBin -Root $RuntimeRoot
Write-Step "seeded slot-a at $RuntimeRoot"

if ($RegisterService) {
    $existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($null -ne $existing) {
        Write-Step "Re-registering existing service $ServiceName"
        & sc.exe delete $ServiceName | Out-Host
        Start-Sleep -Milliseconds 500
    }
    $binPath = "\"$ShimBin\" run --root \"$RuntimeRoot\""
    Write-Step "Creating service $ServiceName"
    & sc.exe create $ServiceName binPath= $binPath start= auto DisplayName= $DisplayName | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "sc.exe create $ServiceName failed (exit $LASTEXITCODE)" }
    # Auto-restart on failure: 3s, 3s, 3s, reset daily.
    & sc.exe failure $ServiceName reset= 86400 actions= restart/3000/restart/3000/restart/3000 | Out-Host

    $envLines = @(Read-EnvFileLines -Path $EnvFile)
    if ($envLines.Count -gt 0) {
        $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$ServiceName"
        New-ItemProperty -Path $key -Name 'Environment' -PropertyType MultiString -Value ($envLines.ToArray()) -Force | Out-Null
        Write-Step "loaded $($envLines.Count) environment entries from $EnvFile into service registry"
    } else {
        Write-Host "    no runtime.env found at $EnvFile; service will run without extra environment entries"
    }

    Write-Step "Starting service $ServiceName"
    Start-Service -Name $ServiceName
    (Get-Service -Name $ServiceName).WaitForStatus('Running', [TimeSpan]::FromSeconds(20))
    Write-Host "✔ $ServiceName is running; runtime root: $RuntimeRoot"
} else {
    Write-Host "✔ slot-a seeded at $RuntimeRoot (pass -RegisterService to install the Windows service)"
}
