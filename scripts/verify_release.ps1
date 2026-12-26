param(
    [switch]$SkipLiveE2E
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

Write-Host "=== [Tier 1a] Chrome MV3 Extension Typecheck, Build & Tests ===" -ForegroundColor Cyan
Push-Location "extension"
if (-not (Test-Path "node_modules")) {
    npm ci
    if ($LASTEXITCODE -ne 0) { Pop-Location; exit $LASTEXITCODE }
}
npm run typecheck
if ($LASTEXITCODE -ne 0) { Pop-Location; exit $LASTEXITCODE }
npm run build
if ($LASTEXITCODE -ne 0) { Pop-Location; exit $LASTEXITCODE }
npm test
if ($LASTEXITCODE -ne 0) { Pop-Location; exit $LASTEXITCODE }
Pop-Location

Write-Host "=== [Tier 1b] Rust Daemon Unit Tests ===" -ForegroundColor Cyan
Push-Location "daemon"
cargo test --lib
if ($LASTEXITCODE -ne 0) { Pop-Location; exit $LASTEXITCODE }
Pop-Location

Write-Host "=== [Tier 2] VS Code Webview Headless DOM Regression Suite ===" -ForegroundColor Cyan
node scripts\test_webview_dom.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "=== [Build] Release Binary OrbitAgents.exe ===" -ForegroundColor Cyan
Push-Location "daemon"
cargo build --release --bin OrbitAgents
if ($LASTEXITCODE -ne 0) { Pop-Location; exit $LASTEXITCODE }
Pop-Location

$Ver = (Select-String -Path "daemon\Cargo.toml" -Pattern '^version\s*=\s*"([^"]+)"' | Select-Object -First 1).Matches.Groups[1].Value
$ExeSrc = Join-Path $Root "daemon\target\release\OrbitAgents.exe"
$DistExe = Join-Path $Root "dist\OrbitAgents_v$Ver.exe"
New-Item -ItemType Directory -Force -Path (Join-Path $Root "dist") | Out-Null
Copy-Item -Force $ExeSrc $DistExe

# Verify PE Subsystem = 2 (WINDOWS_GUI)
$Bytes = [System.IO.File]::ReadAllBytes($DistExe)
$PeOff = [BitConverter]::ToInt32($Bytes, 0x3C)
$Subsys = [BitConverter]::ToUInt16($Bytes, $PeOff + 24 + 68)
if ($Subsys -ne 2) {
    throw "PE Subsystem check failed: expected 2 (WINDOWS_GUI), got $Subsys"
}
$Sha = (Get-FileHash $DistExe -Algorithm SHA256).Hash
$SizeMB = [math]::Round((Get-Item $DistExe).Length / 1MB, 2)
Write-Host "Built $DistExe ($SizeMB MB, PE Subsystem=$Subsys, SHA256=$Sha)" -ForegroundColor Green

if (-not $SkipLiveE2E) {
    Write-Host "=== [Tier 3] Live Chrome E2E & Benchmark Suite ===" -ForegroundColor Cyan
    node scripts\e2e_orbit_suite.mjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Host "=== ALL VERIFICATION GATES PASSED for v$Ver ===" -ForegroundColor Green
