# BlindboxBridge (`blindbox-broker`)

Actor-based Local Broker and Pass-by-Reference (Blindbox) Multi-Agent Orchestrator packaged as a **single self-configuring Windows executable (`BlindboxBridge.exe`)**.

## 1-Step Usage (Zero Manual Setup)
1. Double-click `BlindboxBridge.exe` (built via `scripts/build_single_exe.ps1` into `dist/BlindboxBridge.exe`).
   - Runs silently in the Windows System Tray (`WINDOWS_GUI`, no console window).
   - Auto-extracts the embedded MV3 Extension and config templates into `%LOCALAPPDATA%\BlindboxBridge\`.
   - Self-heals HKCU Chrome & Edge Native Messaging Registry pointing directly to `BlindboxBridge.exe`.
   - Auto-discovers Chrome/Edge profiles into `config\slots.toml` and auto-patches `mcp_config.json` (creating a `.bak` backup) with `"command": "<BlindboxBridge.exe>"`, `"args": ["--mcp-shim"]`.
2. Open **Control Dashboard** from the Tray icon to enable worker slots and click **1-Click Open Extensions** once per profile to load `%LOCALAPPDATA%\BlindboxBridge\extension` (pinned Extension ID: `bbedopggmiinphanmhaojfgjkchhpjbn`).

## Multi-Call Modes of `BlindboxBridge.exe`
- **Default (no args):** Starts Core Bridge + System Tray + Named Pipe IPC + Local Control Dashboard (or opens Dashboard if already running).
- **`--mcp-shim`:** Thin JSON-RPC 2.0 `stdio` relay for Antigravity IDE (forwards per-session `workspace_root` to the Core Bridge and auto-starts it if offline).
- **`chrome-extension://...` / `--native-host`:** Chrome/Edge Native Messaging 4-byte LE relay to `\\.\pipe\blindbox_bridge_native`.
- **`--status` / `--uninstall`:** Prints JSON status or cleanly removes HKCU Registry keys, Antigravity MCP entry, and stops the running bridge.

## Build & Verify from Source
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build_single_exe.ps1
Set-Location daemon; cargo test
```
