$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ExtDir = Join-Path $RepoRoot "extension"
$DaemonDir = Join-Path $RepoRoot "daemon"
$DistDir = Join-Path $RepoRoot "dist"
$OutExe = Join-Path $DistDir "OrbitAgents.exe"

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

Write-Output "[2/4] Building single consolidated release binary OrbitAgents.exe..."
Push-Location $DaemonDir
try {
    cargo build --release --bin OrbitAgents
    if ($LASTEXITCODE -ne 0) { throw "cargo build --release --bin OrbitAgents failed" }
} finally {
    Pop-Location
}

Write-Output "[3/4] Cleaning dist/ so only OrbitAgents.exe exists..."
New-Item -ItemType Directory -Path $DistDir -Force | Out-Null
Get-CimInstance Win32_Process -Filter "Name='OrbitAgents.exe' OR Name='Sub-Agents_Bridge.exe'" -ErrorAction SilentlyContinue |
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
        $stale = Join-Path $env:TEMP ("OrbitAgents.stale." + [guid]::NewGuid().ToString("N") + ".exe")
        Move-Item -Path $item.FullName -Destination $stale -Force
    }
}

$BuiltExe = Join-Path $DaemonDir "target\release\OrbitAgents.exe"
Copy-Item $BuiltExe $OutExe -Force

# Also sync to C:\SubAgentsBridge\OrbitAgents.exe if installed there so Restart/Startup always runs the latest build!
$InstalledRoot = "C:\SubAgentsBridge"
if (Test-Path $InstalledRoot) {
    $InstalledExe = Join-Path $InstalledRoot "OrbitAgents.exe"
    try {
        if (Test-Path $InstalledExe) {
            try {
                Remove-Item -Path $InstalledExe -Force -ErrorAction Stop
            } catch {
                $staleInst = Join-Path $env:TEMP ("OrbitAgents.inst.stale." + [guid]::NewGuid().ToString("N") + ".exe")
                Move-Item -Path $InstalledExe -Destination $staleInst -Force
            }
        }
        Copy-Item $BuiltExe $InstalledExe -Force
    } catch {
        Write-Warning "Could not sync to ${InstalledExe}: $_"
    }
}

# Verify dist/ contains strictly 1 file
$distItems = Get-ChildItem -Path $DistDir -Force
if ($distItems.Count -ne 1 -or $distItems[0].Name -ne "OrbitAgents.exe") {
    Write-Error "dist/ must contain strictly OrbitAgents.exe"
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
