# blindbox-broker

Actor-based Local Broker and Pass-by-Reference (Blindbox) Multi-Agent Orchestrator connecting Antigravity IDE (MCP `stdio`) with multi-profile Chromium Worker Slots via an Unpacked Manifest V3 Extension (`ISOLATED` world + Chrome Native Messaging).

## Architecture Highlights
- **Local-First & Zero Direct Codebase Mutation:** Workers receive immutable snapshots in `.blindbox/jobs/<job_id>/context/` and write outputs only to `.blindbox/jobs/<job_id>/output/`. Antigravity IDE acts as the sole Gatekeeper.
- **Zero-CDP / Native Browser Integrity:** No Playwright, Puppeteer, Selenium, or `--remote-debugging-port`. All browser interaction happens inside the MV3 extension over 4-byte little-endian Chrome Native Messaging.
- **Shared-Process & Anti-Throttling:** Multiple `--profile-directory` windows share one Chromium `--user-data-dir` process at `1280x720`, isolated onto a secondary Windows Virtual Desktop via COM `IVirtualDesktopManager`.
- **Atomic File Ownership Locks:** Lexicographically ordered all-or-nothing `read_only` / `write_intent` locks prevent deadlocks and race conditions.
- **Pluggable Storage & Resilience:** Switch live between `local_direct` and `drive_sync_bridge` (with exclusive OS file-handle + stability barriers), plus lazy tab scaling, idle hibernation, stateless tab recycling, Circuit Breaker (`QUARANTINED` + auto re-queue), TTL GC, and Windows System Tray controls.

## Build
### 1. Local Daemon (Rust)
```powershell
Set-Location daemon
cargo test
cargo build --release
```
Binary output: `daemon/target/release/blindbox-broker.exe`.

### 2. Unpacked Extension MV3 (TypeScript)
```powershell
Set-Location extension
npm install
npm run typecheck
npm run build
npm test
```
Load `extension/` as an unpacked extension in Chrome/Edge (`chrome://extensions` -> Developer Mode -> Load unpacked) and note the generated Extension ID.

## Register Native Messaging Host (Windows)
```powershell
.\daemon\target\release\blindbox-broker.exe install-native-host <EXTENSION_ID> --register
```
This writes `config/native_host_manifest.json` and registers `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.blindbox.broker` (and Edge).

## Configuration
- `config/system.toml`: Master Switch, `architect_mode` (`ide_led` | `web_led`), `storage_mode` (`local_direct` | `drive_sync_bridge`), timeouts, jitter, `idle_ttl_sec`, `heap_recycle_threshold_mb`, `blindbox_ttl_hours`, and `virtual_desktop_index`.
- `config/slots.toml`: Maps `slot_id`, `profile_directory`, `role`, optional `proxy_url`, `priority`, and `target_url`.

## Antigravity IDE MCP Setup
Run `blindbox-broker.exe mcp` (set `BLINDBOX_WORKSPACE` to your target project root) as a `stdio` MCP server exposing:
`list_capabilities`, `dispatch_blindbox`, `await_blindbox`, `read_summary`, `release_lock`, and `cancel_job`.
