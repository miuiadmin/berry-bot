<#
.SYNOPSIS
  Start (or run in the foreground from) Berry Bot Runtime on Windows using the
  immutable berry-shim (`2.2-W2-06`).

.DESCRIPTION
  Loads KEY=VALUE entries from `%LOCALAPPDATA%\Berry\runtime.env` (if present)
  into the process environment, then runs `berry-shim.exe run --root <root>`.
  Useful for the Startup folder or Task Scheduler when a Windows Service is
  not desired. The shim itself is the stable supervisor; OTA upgrades only
  touch the inactive slot.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File run-runtime.ps1
#>
[CmdletBinding()]
param(
    [string]$RuntimeRoot = $(if ($env:BERRY_RUNTIME_ROOT) { $env:BERRY_RUNTIME_ROOT } elseif ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Berry\runtime' } else { Join-Path $env:USERPROFILE '.berry\runtime' }),
    [string]$ShimBin = '',
    [string]$EnvFile = ''
)

$ErrorActionPreference = 'Stop'

if (-not $ShimBin) {
    $candidates = @(
        (Join-Path $PSScriptRoot 'berry-shim.exe'),
        (Join-Path $env:LOCALAPPDATA 'Berry\bin\berry-shim.exe')
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { $ShimBin = $candidate; break }
    }
}
if (-not $ShimBin) { $ShimBin = Join-Path $PSScriptRoot 'berry-shim.exe' }
if (-not (Test-Path -LiteralPath $ShimBin)) { throw "berry-shim.exe not found: $ShimBin" }

if (-not $EnvFile) {
    $EnvFile = Join-Path (Split-Path -Parent $RuntimeRoot) 'runtime.env'
}
if (Test-Path -LiteralPath $EnvFile) {
    foreach ($line in Get-Content -LiteralPath $EnvFile) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
        $idx = $trimmed.IndexOf('=')
        if ($idx -le 0) { continue }
        $key = $trimmed.Substring(0, $idx).Trim()
        $value = $trimmed.Substring($idx + 1).Trim()
        if ($key) { Set-Item -Path "Env:$key" -Value $value }
    }
}

& $ShimBin run --root $RuntimeRoot
exit $LASTEXITCODE
