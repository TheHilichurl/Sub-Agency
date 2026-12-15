# Blindbox Broker — Execution Checkpoints

| Phase | Scope | Status | Commit |
| :--- | :--- | :--- | :--- |
| Phase 0 | Repo Bootstrap & Config Scaffolding | COMPLETED | b7dd767 |
| Phase 1 | Core Daemon, Config, File Lock & MCP Server | COMPLETED | b7dd767 |
| Phase 2 | Native Messaging Host & Extension MV3 Skeleton | COMPLETED | 8c75efb |
| Phase 3 | Content Script DOM Adapter, Framing & Completion Detector | COMPLETED | 7addb1e |
| Phase 4 | Virtual Desktop, Hibernation, Recycling & Circuit Breaker | COMPLETED | 907c76f |
| Phase 5 | DriveSyncBridge, TTL GC & Windows System Tray | COMPLETED | 46dc4f1 |
| Phase 6 | Hardening, Named Pipe Shims, Dashboard & Portable Bundle | COMPLETED | 88f7416 |
| Phase 7 | Single Self-Configuring Executable | COMPLETED | c20d5bd |
| Phase 8 | Chrome-Only, Guided Add Profile & Live Quota Meter | COMPLETED | 6c3293e |
| Phase 9 | Native Desktop UI (3/7 × 6/4), Fair Round-Robin, Model Picker & Auto Quota Refresh | COMPLETED | phase-9 |
| Phase 10 | Visible Launch Fix, Auto-MCP Sub-Agents (`spawn_agents`), Standby Shim & Single-App `C:\` First-Run Auto-Setup | COMPLETED | 4d897e1 |
| Phase 11 | Frameless Purple Onyx UI, Gemini 4 Model+Effort Picker, Safe 10s Usage Polling, Highest-Usage Round-Robin, Hidden `agent-workspace/`, & Auto-Close Onboarding | COMPLETED | phase-11 |

## Phase 11 Verification Summary
- `extension`: `npm run typecheck; npm run build; npm test` — **20/20 tests passed** (bao gồm chọn model 2 bước `4 Neon` + `Thinking level High`, bảo toàn `/**` + backtick trong `<pre><code>` & HTML fenced code).
- `daemon`: `cargo test` — **30/30 tests passed** (6 unit + 24 integration, gồm `round_robin_prioritizes_highest_remaining_usage_first`, hidden `agent-workspace` check, `4 Neon (High)` broadcast).
- `scripts/build_single_exe.ps1`: built strictly 1 file `dist/Sub-Agents_Bridge.exe` (`6368256 bytes` / `6.07 MB`, `WINDOWS_GUI = 2`).
- Live Windows 11 probe: Always-On `--mcp-shim` auto-start trả về `app_active=True` dù chưa mở GUI; mở exe khi `--background` đang chạy hiển thị cửa sổ frameless Purple Onyx (`BG_TO_FRAMELESS_GUI_VISIBLE=True`).
