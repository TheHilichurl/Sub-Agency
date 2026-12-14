$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ExtDir = Join-Path $RepoRoot "extension"
$DaemonDir = Join-Path $RepoRoot "daemon"
$DistDir = Join-Path $RepoRoot "dist"
$OutExe = Join-Path $DistDir "BlindboxBridge.exe"

Write-Output "[1/3] Typechecking, building, and testing Extension MV3..."
Push-Location $ExtDir
try {
    npm run typecheck
    if ($LASTEXITCODE -ne 0) { throw "npm run typecheck failed" }
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
    npm test
    if ($LASTEXITCODE -ne 0) { throw "npm test failed" }
} finally {
    Pop-Location
}

Write-Output "[2/3] Building single consolidated release binary BlindboxBridge.exe..."
Push-Location $DaemonDir
try {
    cargo build --release --bin BlindboxBridge
    if ($LASTEXITCODE -ne 0) { throw "cargo build --release --bin BlindboxBridge failed" }
} finally {
    Pop-Location
}

New-Item -ItemType Directory -Path $DistDir -Force | Out-Null
$BuiltExe = Join-Path $DaemonDir "target\release\BlindboxBridge.exe"
Copy-Item $BuiltExe $OutExe -Force

# Verify PE Subsystem == 2 (WINDOWS_GUI)
$bytes = [System.IO.File]::ReadAllBytes($OutExe)
$peOffset = [System.BitConverter]::ToInt32($bytes, 0x3C)
$subsystemOffset = $peOffset + 24 + 68
$subsystem = [System.BitConverter]::ToUInt16($bytes, $subsystemOffset)
if ($subsystem -ne 2) {
    Write-Error "PE Subsystem is $subsystem (expected 2 = WINDOWS_GUI)"
    exit 1
}

$info = Get-Item $OutExe
Write-Output "[3/3] Single executable ready:"
Write-Output ("  Path      : " + $info.FullName)
Write-Output ("  Size      : " + $info.Length + " bytes (" + [math]::Round($info.Length / 1MB, 2) + " MB)")
Write-Output ("  Subsystem : " + $subsystem + " (WINDOWS_GUI)")
