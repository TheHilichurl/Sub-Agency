$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ExtDir = Join-Path $RepoRoot "extension"
$DaemonDir = Join-Path $RepoRoot "daemon"
$DistDir = Join-Path $RepoRoot "dist"

# Single source of truth for version: read from extension/manifest.json & verify Cargo.toml matches
$ManifestJson = Get-Content (Join-Path $ExtDir "manifest.json") -Raw | ConvertFrom-Json
$AppVersion = [string]$ManifestJson.version
if ([string]::IsNullOrWhiteSpace($AppVersion)) {
    throw "extension/manifest.json is missing version"
}
$CargoToml = Get-Content (Join-Path $DaemonDir "Cargo.toml") -Raw
if ($CargoToml -notmatch '(?m)^version\s*=\s*"([^"]+)"') {
    throw "daemon/Cargo.toml is missing package version"
}
$CargoVersion = $Matches[1]
if ($CargoVersion -ne $AppVersion) {
    throw "Version mismatch: extension/manifest.json=$AppVersion vs daemon/Cargo.toml=$CargoVersion"
}

$OutName = "OrbitAgents_v$AppVersion.exe"
$OutExe = Join-Path $DistDir $OutName

Write-Output "[1/4] Typechecking, building, and testing Extension MV3 (v$AppVersion)..."
Push-Location $ExtDir
try {
    if (-not (Test-Path (Join-Path $ExtDir "node_modules"))) {
        Write-Output "  Installing extension dependencies (npm ci)..."
        npm ci
        if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
    }
    npm run typecheck
    if ($LASTEXITCODE -ne 0) { throw "npm run typecheck failed" }
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
    npm test
    if ($LASTEXITCODE -ne 0) { throw "npm test failed" }
} finally {
    Pop-Location
}

Write-Output "  Verifying VS Code extension & inline webview script syntax..."
node --check (Join-Path $RepoRoot "vscode-extension\extension.js")
if ($LASTEXITCODE -ne 0) { throw "vscode-extension/extension.js syntax check failed" }
node (Join-Path $RepoRoot "scripts\verify_vscode_webview.mjs") (Join-Path $RepoRoot "vscode-extension\extension.js")
if ($LASTEXITCODE -ne 0) { throw "VS Code webview inline script syntax check failed" }

Write-Output "[2/4] Building single consolidated release binary $OutName..."
Push-Location $DaemonDir
try {
    cargo build --release --bin OrbitAgents
    if ($LASTEXITCODE -ne 0) { throw "cargo build --release --bin OrbitAgents failed" }
} finally {
    Pop-Location
}

Write-Output "[3/4] Cleaning dist/ so only $OutName exists..."
New-Item -ItemType Directory -Path $DistDir -Force | Out-Null
Get-CimInstance Win32_Process -Filter "Name LIKE 'OrbitAgents%.exe' OR Name='Sub-Agents_Bridge.exe'" -ErrorAction SilentlyContinue |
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

# Also sync to saved InstallRoot (HKCU\Software\SubAgentsBridge\InstallRoot), C:\OrbitAgents, or C:\SubAgentsBridge if installed!
$CandidateRoots = @()
try {
    $regRoot = (Get-ItemProperty -Path "HKCU:\Software\SubAgentsBridge" -Name "InstallRoot" -ErrorAction Stop).InstallRoot
    if (-not [string]::IsNullOrWhiteSpace($regRoot)) { $CandidateRoots += $regRoot }
} catch {}
$CandidateRoots += @("C:\OrbitAgents", "C:\SubAgentsBridge")
$InstalledRoot = $CandidateRoots | Select-Object -Unique | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($InstalledRoot) {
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
        Set-Content -Path (Join-Path $InstalledRoot "version.txt") -Value $AppVersion -NoNewline
    } catch {
        Write-Warning "Could not sync to ${InstalledExe}: $_"
    }
}

# Also sync VS Code sidebar extension if installed
$VsCodeExtDir = Join-Path $RepoRoot "vscode-extension"
$VsCodeInstallDir = Join-Path $env:USERPROFILE ".vscode\extensions\orbitagents.orbitagents-sidebar-0.1.0"
if ((Test-Path $VsCodeExtDir) -and (Test-Path $VsCodeInstallDir)) {
    Copy-Item (Join-Path $VsCodeExtDir "extension.js") (Join-Path $VsCodeInstallDir "extension.js") -Force
    Copy-Item (Join-Path $VsCodeExtDir "package.json") (Join-Path $VsCodeInstallDir "package.json") -Force
}

# Verify dist/ contains strictly 1 file
$distItems = Get-ChildItem -Path $DistDir -Force
if ($distItems.Count -ne 1 -or $distItems[0].Name -ne $OutName) {
    Write-Error "dist/ must contain strictly $OutName"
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
Write-Output ("  Version   : v" + $AppVersion)
Write-Output ("  Path      : " + $info.FullName)
Write-Output ("  Size      : " + $info.Length + " bytes (" + [math]::Round($info.Length / 1MB, 2) + " MB)")
Write-Output ("  Subsystem : " + $subsystem + " (WINDOWS_GUI)")
