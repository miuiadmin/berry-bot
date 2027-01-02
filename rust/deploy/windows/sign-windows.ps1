<#
.SYNOPSIS
  Sign a Windows Berry binary with Authenticode using a stable certificate, or
  skip cleanly when no certificate is configured (`2.2-W2-06`).

.DESCRIPTION
  Runtime policy `BERRY_WINDOWS_AUTHENTICODE`:
    off      - skip verification
    warn     - default: verify and log, install even if unsigned/invalid
    require  - fail closed unless Get-AuthenticodeSignature reports Valid

  Signing requires signtool.exe (Windows SDK) and a code-signing certificate
  either installed in the CurrentUser/My store (match by -CertThumbprint) or
  provided as a PFX (-PfxPath/-PfxPassword). Without -CertThumbprint (and
  BERRY_WINDOWS_SIGN_CERT_THUMBPRINT) the script skips signing with exit 0 so
  local/dev releases keep working.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File sign-windows.ps1 -Binary berry-bot.exe `
    -CertThumbprint $env:BERRY_WINDOWS_SIGN_CERT_THUMBPRINT
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Binary,
    [string]$CertThumbprint = $env:BERRY_WINDOWS_SIGN_CERT_THUMBPRINT,
    [string]$PfxPath = '',
    [string]$PfxPassword = $env:BERRY_WINDOWS_SIGN_PFX_PASSWORD,
    [string]$TimestampUrl = 'http://timestamp.digicert.com',
    [switch]$SkipSign,
    [switch]$RemoveSignature
)

$ErrorActionPreference = 'Stop'

function Find-SignTool {
    $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $kits = @(
        "${env:ProgramFiles(x86)}\Windows Kits\10\bin",
        "$env:ProgramFiles\Windows Kits\10\bin"
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
    foreach ($root in $kits) {
        $found = Get-ChildItem -LiteralPath $root -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match '\\x64\\' } |
            Sort-Object FullName -Descending |
            Select-Object -First 1
        if ($found) { return $found.FullName }
    }
    return $null
}

if (-not (Test-Path -LiteralPath $Binary)) { throw "binary not found: $Binary" }

if ($RemoveSignature) {
    $signtool = Find-SignTool
    if ($signtool) {
        & $signtool remove /s $Binary | Out-Host
    } else {
        Set-AuthenticodeSignature -FilePath $Binary -Signature $null | Out-Null
    }
    Write-Host "signature removed: $Binary"
    exit 0
}

if ($SkipSign -or ((-not $CertThumbprint) -and (-not $PfxPath))) {
    Write-Host "sign-windows: skipping Authenticode signing for $Binary (no certificate configured; pass -CertThumbprint or -PfxPath, or set BERRY_WINDOWS_SIGN_CERT_THUMBPRINT)"
    exit 0
}

$signtool = Find-SignTool
if (-not $signtool) { throw "signtool.exe not found (install Windows SDK or add signtool.exe to PATH)" }

$signArgs = @('sign', '/fd', 'SHA256')
if ($PfxPath) {
    if (-not (Test-Path -LiteralPath $PfxPath)) { throw "PFX not found: $PfxPath" }
    $signArgs += @('/f', $PfxPath)
    if ($PfxPassword) { $signArgs += @('/p', $PfxPassword) }
} else {
    $signArgs += @('/sha1', $CertThumbprint.Trim())
}
if ($TimestampUrl) { $signArgs += @('/tr', $TimestampUrl, '/td', 'SHA256') }
$signArgs += $Binary

Write-Host "sign-windows: running $signtool $($signArgs -join ' ')"
& $signtool @signArgs | Out-Host
if ($LASTEXITCODE -ne 0) { throw "signtool sign failed (exit $LASTEXITCODE) for $Binary" }

$verify = Get-AuthenticodeSignature -LiteralPath $Binary
if ($verify.Status -ne 'Valid') {
    throw "Authenticode verification failed for $Binary (status: $($verify.Status))"
}
Write-Host "signed: $Binary"
Write-Host "  status:  $($verify.Status)"
Write-Host "  subject: $($verify.SignerCertificate.Subject)"
