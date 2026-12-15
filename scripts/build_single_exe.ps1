$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ExtDir = Join-Path $RepoRoot "extension"
$DaemonDir = Join-Path $RepoRoot "daemon"
$DistDir = Join-Path $RepoRoot "dist"
$OutExe = Join-Path $DistDir "Sub-Agents_Bridge.exe"

Write-Output "[1/4] Typechecking, building, and testing Extension MV3..."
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

Write-Output "[2/4] Building single consolidated release binary Sub-Agents_Bridge.exe..."
Push-Location $DaemonDir
try {
    cargo build --release --bin Sub-Agents_Bridge
    if ($LASTEXITCODE -ne 0) { throw "cargo build --release --bin Sub-Agents_Bridge failed" }
} finally {
    Pop-Location
}

Write-Output "[3/4] Cleaning dist/ so only Sub-Agents_Bridge.exe exists..."
New-Item -ItemType Directory -Path $DistDir -Force | Out-Null
Get-CimInstance Win32_Process -Filter "Name='Sub-Agents_Bridge.exe'" -ErrorAction SilentlyContinue |
    Where-Object {
        $_.ExecutablePath -and
        $_.ExecutablePath.StartsWith($DistDir, [System.StringComparison]::OrdinalIgnoreCase) -and
        $_.CommandLine -notlike "*--mcp-shim*"
    } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 300
foreach ($item in (Get-ChildItem -Path $DistDir -Force)) {
    try {
        Remove-Item -Path $item.FullName -Recurse -Force -ErrorAction Stop
    } catch {
        # If locked by an active --mcp-shim or Chrome native host, rename out of dist/ into TEMP
        $stale = Join-Path $env:TEMP ("Sub-Agents_Bridge.stale." + [guid]::NewGuid().ToString("N") + ".exe")
        Move-Item -Path $item.FullName -Destination $stale -Force
    }
}

$BuiltExe = Join-Path $DaemonDir "target\release\Sub-Agents_Bridge.exe"
Copy-Item $BuiltExe $OutExe -Force

# Verify dist/ contains strictly 1 file
$distItems = Get-ChildItem -Path $DistDir -Force
if ($distItems.Count -ne 1 -or $distItems[0].Name -ne "Sub-Agents_Bridge.exe") {
    Write-Error "dist/ must contain strictly Sub-Agents_Bridge.exe"
    exit 1
}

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
Write-Output "[4/4] Single executable ready:"
Write-Output ("  Path      : " + $info.FullName)
Write-Output ("  Size      : " + $info.Length + " bytes (" + [math]::Round($info.Length / 1MB, 2) + " MB)")
Write-Output ("  Subsystem : " + $subsystem + " (WINDOWS_GUI)")
