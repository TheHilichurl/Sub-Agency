param(
    [string]$OutputDir = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputDir) {
    $OutputDir = Join-Path $RepoRoot "dist\BlindboxBridge"
}

$ReleaseDir = Join-Path $RepoRoot "daemon\target\release"
$ExtDir = Join-Path $RepoRoot "extension"
$ConfigDir = Join-Path $RepoRoot "config"

foreach ($bin in @("BlindboxBridge.exe", "blindbox-mcp-shim.exe", "blindbox-native-host.exe")) {
    $p = Join-Path $ReleaseDir $bin
    if (-not (Test-Path $p)) {
        Write-Error "Missing release binary: $p. Run: Set-Location daemon; cargo build --release --bins"
        exit 1
    }
}
if (-not (Test-Path (Join-Path $ExtDir "dist\background.js"))) {
    Write-Error "Missing compiled extension dist/. Run: Set-Location extension; npm run build"
    exit 1
}

# Verify BlindboxBridge.exe PE Subsystem == 2 (WINDOWS_GUI)
$bridgePath = Join-Path $ReleaseDir "BlindboxBridge.exe"
$bytes = [System.IO.File]::ReadAllBytes($bridgePath)
$peOffset = [System.BitConverter]::ToInt32($bytes, 0x3C)
$subsystemOffset = $peOffset + 24 + 68
$subsystem = [System.BitConverter]::ToUInt16($bytes, $subsystemOffset)
if ($subsystem -ne 2) {
    Write-Error "BlindboxBridge.exe PE Subsystem is $subsystem (expected 2 = WINDOWS_GUI)!"
    exit 1
}
Write-Output "Verified BlindboxBridge.exe PE Subsystem = $subsystem (WINDOWS_GUI)"

if (Test-Path $OutputDir) {
    Remove-Item -Path $OutputDir -Recurse -Force
}
New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $OutputDir "config") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $OutputDir "extension\dist") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $OutputDir "extension\rules") -Force | Out-Null

# 1. Copy 3 standalone binaries
foreach ($bin in @("BlindboxBridge.exe", "blindbox-mcp-shim.exe", "blindbox-native-host.exe")) {
    Copy-Item (Join-Path $ReleaseDir $bin) (Join-Path $OutputDir $bin) -Force
}

# 2. Copy prebuilt Extension MV3 (no node_modules, no src)
Copy-Item (Join-Path $ExtDir "manifest.json") (Join-Path $OutputDir "extension\manifest.json") -Force
Copy-Item (Join-Path $ExtDir "selectors.json") (Join-Path $OutputDir "extension\selectors.json") -Force
Copy-Item (Join-Path $ExtDir "rules\asset_diet.json") (Join-Path $OutputDir "extension\rules\asset_diet.json") -Force
Copy-Item (Join-Path $ExtDir "dist\background.js") (Join-Path $OutputDir "extension\dist\background.js") -Force
Copy-Item (Join-Path $ExtDir "dist\content.js") (Join-Path $OutputDir "extension\dist\content.js") -Force

# 3. Copy default config
Copy-Item (Join-Path $ConfigDir "system.toml") (Join-Path $OutputDir "config\system.toml") -Force
Copy-Item (Join-Path $ConfigDir "slots.toml") (Join-Path $OutputDir "config\slots.toml") -Force
Copy-Item (Join-Path $ConfigDir "selectors.json") (Join-Path $OutputDir "config\selectors.json") -Force

# 4. Generate install.ps1
$installPs1 = @'
param(
    [switch]$NoRegistry
)

$ErrorActionPreference = "Stop"
$BundleRoot = $PSScriptRoot
$ExtId = "bbedopggmiinphanmhaojfgjkchhpjbn"
$NativeHostExe = Join-Path $BundleRoot "blindbox-native-host.exe"
$McpShimExe = Join-Path $BundleRoot "blindbox-mcp-shim.exe"
$ManifestPath = Join-Path $BundleRoot "config\native_host_manifest.json"
$SnippetPath = Join-Path $BundleRoot "antigravity_mcp_snippet.json"

if (-not (Test-Path $NativeHostExe)) {
    Write-Error "Missing $NativeHostExe"
    exit 1
}

$manifestObj = @{
    name = "com.blindbox.broker"
    description = "Blindbox Bridge Native Messaging Host"
    path = $NativeHostExe
    type = "stdio"
    allowed_origins = @("chrome-extension://$ExtId/")
}
$manifestJson = $manifestObj | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($ManifestPath, $manifestJson, [System.Text.UTF8Encoding]::new($false))

if (-not $NoRegistry) {
    foreach ($regPath in @(
        "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.blindbox.broker",
        "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.blindbox.broker"
    )) {
        if (-not (Test-Path $regPath)) {
            New-Item -Path $regPath -Force | Out-Null
        }
        Set-ItemProperty -Path $regPath -Name "(Default)" -Value $ManifestPath
    }
    Write-Output "Registered HKCU NativeMessagingHosts for Chrome & Edge -> $ManifestPath"
} else {
    Write-Output "Skipped HKCU Registry modification (-NoRegistry)"
}

$snippetObj = @{
    mcpServers = @{
        "blindbox-broker" = @{
            command = $McpShimExe
            args = @()
            env = @{
                BLINDBOX_BRIDGE_ROOT = $BundleRoot
            }
        }
    }
}
$snippetJson = $snippetObj | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($SnippetPath, $snippetJson, [System.Text.UTF8Encoding]::new($false))

Write-Output "Generated: $ManifestPath"
Write-Output "Generated: $SnippetPath"
'@
[System.IO.File]::WriteAllText((Join-Path $OutputDir "install.ps1"), $installPs1, [System.Text.UTF8Encoding]::new($false))

# 5. Generate uninstall.ps1
$uninstallPs1 = @'
$ErrorActionPreference = "SilentlyContinue"
foreach ($proc in @("BlindboxBridge", "blindbox-mcp-shim", "blindbox-native-host")) {
    Get-Process -Name $proc -ErrorAction SilentlyContinue | Stop-Process -Force
}
foreach ($regPath in @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.blindbox.broker",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.blindbox.broker"
)) {
    if (Test-Path $regPath) {
        Remove-Item -Path $regPath -Recurse -Force
    }
}
Write-Output "Stopped BlindboxBridge processes and removed HKCU NativeMessagingHosts keys."
'@
[System.IO.File]::WriteAllText((Join-Path $OutputDir "uninstall.ps1"), $uninstallPs1, [System.Text.UTF8Encoding]::new($false))

# 6. Generate README_DEPLOY.md
$readmeDeploy = @'
# BlindboxBridge — Portable Windows Deployment (3 Steps)

No Rust, Node.js, or Python installation required.

## Step 1: Register Native Messaging Host & Generate MCP Config
Run in PowerShell inside this folder:
```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```
This registers Chrome/Edge HKCU Native Messaging pointing to `blindbox-native-host.exe` and generates `antigravity_mcp_snippet.json`.

## Step 2: Load Unpacked Extension & Discover Browser Profiles
1. Open `chrome://extensions` (or `edge://extensions`), enable **Developer Mode**, click **Load unpacked**, and select the `extension\` folder here.
   - Pinned Extension ID is always `bbedopggmiinphanmhaojfgjkchhpjbn`.
2. Double-click `BlindboxBridge.exe` (runs silently in System Tray with zero console window).
3. Right-click the Tray icon -> **Open Control Dashboard** to auto-discover Chrome/Edge profiles (`Default`, `Profile 1`, ...) and assign `role` / `proxy_url` into `config\slots.toml`.

## Step 3: Connect Antigravity IDE
Paste the contents of `antigravity_mcp_snippet.json` into your Antigravity MCP configuration.
`blindbox-mcp-shim.exe` automatically starts `BlindboxBridge.exe` in the background if it is not already running.

## Uninstall
```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```
'@
[System.IO.File]::WriteAllText((Join-Path $OutputDir "README_DEPLOY.md"), $readmeDeploy, [System.Text.UTF8Encoding]::new($false))

Write-Output "Packaged portable release bundle at: $OutputDir"
Get-ChildItem -Path $OutputDir -Recurse -File | Select-Object FullName, Length | Format-Table -AutoSize
