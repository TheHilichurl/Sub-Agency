param(
    [ValidateSet("All", "1", "2", "3", "4", "5")]
    [string]$Test = "All",
    [string]$ExtensionId = "",
    [int]$TargetPid = 0,
    [switch]$DisableAssetDiet,
    [string]$JobId = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$Exe = Join-Path $RepoRoot "daemon\target\release\blindbox-broker.exe"
$DebugExe = Join-Path $RepoRoot "daemon\target\debug\blindbox-broker.exe"

if (-not (Test-Path $Exe)) {
    if (Test-Path $DebugExe) {
        $Exe = $DebugExe
    } else {
        Write-Error "blindbox-broker.exe not found. Run: Set-Location daemon; cargo build --release"
        exit 1
    }
}

$env:BLINDBOX_WORKSPACE = $RepoRoot

function Write-Section($title) {
    Write-Output ""
    Write-Output "===================================================================="
    Write-Output $title
    Write-Output "===================================================================="
}

function Run-Test1 {
    Write-Section "TEST 1 (LIVE): Registry & Native Messaging Host 4-byte LE Framing"
    Write-Output "[1A] Checking HKCU NativeMessagingHosts Registry & Manifests..."
    & $Exe doctor registry
    if ($LASTEXITCODE -ne 0) { Write-Warning "doctor registry exited with $LASTEXITCODE" }

    Write-Output ""
    Write-Output "[1B] Running live 4-byte LE framing probe against real blindbox-broker.exe..."
    & $Exe doctor framing
    if ($LASTEXITCODE -ne 0) { Write-Warning "doctor framing exited with $LASTEXITCODE" }
}

function Run-Test2 {
    Write-Section "TEST 2 (MANUAL + LOG CHECK): Extension Handshake (REGISTER_SLOT + HEARTBEAT)"
    Write-Output "Manual steps required on real Chrome/Edge:"
    Write-Output "  1. Open chrome://extensions -> Enable Developer Mode -> Load unpacked: $RepoRoot\extension"
    Write-Output "  2. Copy the Extension ID and run:"
    if ($ExtensionId) {
        Write-Output "     `"$Exe`" install-native-host $ExtensionId --register"
    } else {
        Write-Output "     `"$Exe`" install-native-host <YOUR_EXTENSION_ID> --register"
    }
    Write-Output "  3. Start daemon in another terminal: `"$Exe`" daemon --no-tray"
    Write-Output "  4. Reload the extension in Chrome; wait ~12 seconds for REGISTER_SLOT + HEARTBEAT."
    Write-Output ""
    Write-Output "[2A] Checking .blindbox/logs/daemon.jsonl for real extension handshakes..."
    & $Exe doctor check-logs --workspace $RepoRoot
}

function Run-Test3 {
    Write-Section "TEST 3 (LIVE): Win32 IVirtualDesktopManager Cross-Process Probe"
    $probePid = $TargetPid
    if ($probePid -eq 0) {
        $proc = Get-Process chrome, msedge -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowHandle -ne 0 } |
            Select-Object -First 1
        if ($proc) {
            $probePid = $proc.Id
            Write-Output "Detected live browser window: $($proc.Name) PID=$probePid Title=`"$($proc.MainWindowTitle)`""
        } else {
            Write-Output "No visible Chrome/Edge window found; probing any visible host window..."
        }
    }

    if ($probePid -gt 0) {
        & $Exe doctor virtual-desktop --pid $probePid
    } else {
        & $Exe doctor virtual-desktop
    }
}

function Run-Test4 {
    Write-Section "TEST 4 (MANUAL + SHA-256 VERIFY): Gemini Web DOM & 3-Signal Extraction Probe"
    $rulesPath = Join-Path $RepoRoot "extension\rules\asset_diet.json"
    $backupPath = "$rulesPath.bak"

    if ($DisableAssetDiet) {
        Copy-Item $rulesPath $backupPath -Force
        Set-Content -Path $rulesPath -Value "[]" -Encoding UTF8
        Write-Output "Temporarily cleared extension/rules/asset_diet.json (backup at asset_diet.json.bak)."
        Write-Output "Reload the unpacked extension in chrome://extensions before testing Gemini Web."
    }

    Write-Output "Manual steps for live Gemini Web verification:"
    Write-Output "  1. Open https://gemini.google.com/app in the configured Chrome profile."
    Write-Output "  2. Dispatch 1 real job via MCP or inspect DevTools Console for DOM selector hits."
    Write-Output "  3. After completion, re-run with -JobId <job_id> to verify output/artifact.md SHA-256."

    if ($JobId) {
        $art = Join-Path $RepoRoot ".blindbox\jobs\$JobId\output\artifact.md"
        $man = Join-Path $RepoRoot ".blindbox\jobs\$JobId\manifest.json"
        if ((Test-Path $art) -and (Test-Path $man)) {
            $hash = (Get-FileHash -Path $art -Algorithm SHA256).Hash.ToLowerInvariant()
            $envJson = Get-Content $man -Raw | ConvertFrom-Json
            Write-Output "Artifact path : $art"
            Write-Output "Computed SHA256: $hash"
            Write-Output "Manifest SHA256: $($envJson.checksum_sha256)"
            if ($hash -eq $envJson.checksum_sha256) {
                Write-Output "SHA-256 MATCH: OK"
            } else {
                Write-Warning "SHA-256 MISMATCH!"
            }
        } else {
            Write-Warning "Job output or manifest not found for JobId=$JobId"
        }
    }

    if ($DisableAssetDiet -and (Test-Path $backupPath)) {
        Write-Output "To restore asset_diet.json after manual probe, run:"
        Write-Output "  Move-Item `"$backupPath`" `"$rulesPath`" -Force"
    }
}

function Run-Test5 {
    Write-Section "TEST 5 (LIVE): Real MCP stdio Lifecycle & Abrupt-Disconnect Lock-Leak Probe"
    & $Exe doctor mcp-probe
    if ($LASTEXITCODE -ne 0) { Write-Warning "doctor mcp-probe exited with $LASTEXITCODE" }
}

switch ($Test) {
    "1" { Run-Test1 }
    "2" { Run-Test2 }
    "3" { Run-Test3 }
    "4" { Run-Test4 }
    "5" { Run-Test5 }
    "All" {
        Run-Test1
        Run-Test2
        Run-Test3
        Run-Test4
        Run-Test5
    }
}
