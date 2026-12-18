# OrbitAgents

**Local-First Multi-Account Autonomous AI Agent & Quota Pool for VS Code and Antigravity IDE**

- **Website & Visual Setup Guide (GitHub Pages):** https://thehilichurl.github.io/OrbitAgents/
- **Direct Download (Windows x64 Portable `.exe`):** [OrbitAgents_v1.4.3.exe](https://github.com/TheHilichurl/OrbitAgents/releases/latest/download/OrbitAgents_v1.4.3.exe)

![OrbitAgents Desktop Control Plane](docs/assets/desktop-app.png)

---

## Highlights (`v1.4.3`)

- **Single Portable `.exe` (`9.34 MB`, `WINDOWS_GUI`):** Embeds the Rust Local Daemon + egui Desktop UI, Unpacked Chrome Extension MV3, and VS Code Sidebar Extension — zero Python/Node runtime required for end users.
- **Lean 2-Layer System Prompt & Lazy Tool Discovery (`<tool_help group="..." />`):** Cuts Turn-1 system prompt overhead by ~65% while auto-injecting contextual tool groups (`git`, `pc_gui`, `web`, `mcp`, `bg_proc`, `lsp`, `sub_agent`, `fs`) and exposing full schemas on demand via `<tool_help />`.
- **Code Skeleton Compression & Local Rust Auto-Scout:** Automatically compresses large (`85 KB – 600 KB`) non-minified source files into a compact `~16 KB` skeleton (imports, top config, function/class signatures + exact line ranges) for ultra-fast Turn-1 TTFT (while keeping `<= 80 KB` files verbatim), and pre-matches code remotes inside 90 MB–256 MB JSON dumps before Turn 1.
- **Same-Model Adaptive Effort Policy (Single vs Orchestrator Clean Separation):**
  - **Single Mode:** Strictly stays on the user's chosen model family (never crosses Neon ↔ Hydrogen); when **Adaptive Effort** is toggled ON, steps down effort (`High` → `Low`) on the **same model family** for fast post-edit verify/summary and mechanical discovery turns while preserving full `High` effort for code synthesis & self-heal.
  - **Orchestrator Mode:** Dedicated multi-model delegation layer (`Lead: 4 Neon` + parallel `Sub-Workers: 4 Hydrogen` with role-aware `coder`/`researcher`/`reviewer` effort routing).
- **Zero-Quota `[cid]` Conversation Reload Recovery & Stale Header Self-Healing:** If Gemini stalls during long thinking or drops a stream mid-response, `ZeroDomClient` automatically runs a 0-quota `GET /app/<cid>` reload to recover the already-completed answer before ever retrying, fast-fails dead 0-frame sockets at 35s with automatic stale header eviction, and upgrades follow-up turns back to Zero-DOM.
- **Sticky Session Context & Read-Only Natural Predictive Pre-Fetch:** Automatically remembers the active session's recent target files so rapid conversational follow-ups without repeating filenames (*"ủa thế nó có..."*, *"sửa lại 24 fps"*) keep instant Turn-0 file outlines & skeletons; never edits files locally behind the model's back — when the user naturally asks to fix errors/bugs or review recent edits, OrbitAgents stages live VS Code red LSP errors (`±12` lines) or `git diff --stat` into Turn 0 so the AI fixes issues in 1 shot.
- **120fps+ Turbo Text Streamer & Antigravity-Style UX in VS Code:** Delta-time normalized `requestAnimationFrame` (`Turbo 120fps+`, `Smooth 60fps`, `Instant`), inline visual image thumbnails (`54×54` composer previews + `74×74` chat thumbnails + click-to-zoom lightbox), Antigravity-style completion notifications (VS Code toast + Windows desktop balloon), tokenized natural-language file resolution (`"file janus"` → `JanusMonitorBot.lua`), dynamic theme/accent customization, and per-message **Undo to this point**.
- **Zero-DOM Turbo Fast Lane & Eco RAM (`default: ON`):** Direct authenticated Chrome MV3 `fetch()` fast lane with 100% Zero-Loss auto-fallback to hidden Native Tabs for binary/media uploads (`PDF/Images/Office/Video`) or unlearned model headers, plus genuine Google Chrome Eco-RAM flags (`~57%` lower RAM, strictly Zero-CDP).
- **Antigravity Execution Loop & Unified Quota Pool:** Fair LRU Round-Robin across 10% quota bands, unified quota tracking, built-in zero-dependency Luau/JSON/CSS/HTML syntax auto-verify & self-heal, Completion Audit & Discovery-to-Implementation guards, persistent Antigravity Playbooks, and `<batch_replace>` single-turn mass substitution.
- **53 Autonomous Local Tools (`47` Read/Exec/Automation/Verify/MCP/Orchestration + `6` Scoped CRUD) + External MCP Client Hub:**
  - **Smart File & Data Engine:** `<read_file>` (line ranges, `byte_offset`, `symbol`, `tail_lines`, auto-Vision media attach), `<file_outline>`, `<file_info>`, `<list_dir>`, `<find_files>`, `<grep_search>` (up to 256 MB streaming), `<query_data>` (streaming JSON/CSV/multi-GB log queries), `<mkdir>`, `<copy_file>`, Hybrid local PDF/DOCX/XLSX/PPTX/RTF/EPUB Markdown extractor (`<50ms` with LRU cache & scanned-PDF Vision routing).
  - **Scoped CRUD + Auto-Backup + 1-Click Undo:** `<file_write>`, Tier-3 fuzzy self-healing `<file_patch>`, `<replace_lines>`, `<batch_replace>`, `<file_rename>`, `<file_delete>` with atomic locks, `.env`/`.git` protection, and automatic pre-write backups in `<workspace>/agent-workspace/backups/`.
  - **Verify, Shell & Background Daemons:** `<syntax_check>`, `<audit_file>`, `<run_script>`, `<run_cmd>` (ANSI-stripped, Head+Tail compressed), `<bg_start>`, `<bg_logs>`, `<bg_stop>`, `<system_info>`, `<process_list>`.
  - **Windows PC Automation & Desktop Vision (Zero-CDP):** `<screenshot>`, `<desktop_windows>`, `<open_app>`, `<gui_action>`, `<clipboard_get>`, `<clipboard_set>`.
  - **Git, Live IDE Diagnostics & Network:** `<git_status>`, `<git_diff>`, `<git_log>`, `<git_blame>`, `<get_diagnostics>`, `<lsp_definition>`, `<lsp_references>`, `<web_search>`, `<web_fetch>`, `<http_request>`.
  - **External MCP Client Hub:** `<mcp_list>`, `<mcp_call>`, `<mcp_read_resource>` supporting standard `mcpServers` JSON in `C:\OrbitAgents\config\mcp_servers.json` or `<workspace>\.orbitmcp.json`.
  - **Orchestration, Memory & Playbooks:** `<spawn_worker>`, `<pool_status>`, `<update_plan>`, `<ask_user>`, `<write_artifact>`, `<rollback_last>`, `<save_memory>`, `<read_playbooks>`, `<save_playbook>`, `<tool_help>`.
- **Authoritative Dual-Bar Real Quota Reader (`5h Current` + `Weekly Limit` from `gemini.google.com/usage`) & Multi-Provider Profile Setup:** Reads real 5h `Current usage` and `Weekly limit` separately (converting Google's `% used` → exact `% remaining` with explicit `5h: 95% left (5% used)` & `Wk: 97% left (3% used)` dual progress bars, exact EN/VI reset timestamps, and `PRO`/`ULTRA` badges). Clicking **Setup** opens 1 unified Chrome window with **Gemini + Claude + DeepSeek** tabs so you can freely sign in to all accounts at once.
- **Extensible Multi-Provider Foundation:** Gemini first-class today with typed `ProviderAdapter` & `PROVIDER_REGISTRY` hooks ready for Claude Pro and DeepSeek.

![OrbitAgents in VS Code](docs/assets/vscode-chat.png)

---

## Quick Start (End Users)

1. Download **[OrbitAgents_v1.4.3.exe](https://github.com/TheHilichurl/OrbitAgents/releases/latest/download/OrbitAgents_v1.4.3.exe)** on Windows 10/11 (x64) with Google Chrome installed.
2. Double-click to run → pick your data folder (default `C:\OrbitAgents`). OrbitAgents automatically installs the MV3 extension, Chrome Native Messaging registry entry, VS Code extension, and Antigravity MCP config.
3. Click **`+ Add Profile`** (or **`Setup`**) to connect your Chrome accounts, enable **Master Switch: ON**, and open **OrbitAgents** in VS Code (`Ctrl+Alt+O`) or restart **Antigravity IDE**.

Full illustrated guide: **https://thehilichurl.github.io/OrbitAgents/**

---

## Build From Source (Fresh Machine Portability)

### Prerequisites
- **Windows 10/11 (x64)** with **PowerShell 5.1+**
- **Rust toolchain** (`rustup` / `cargo`, GNU `windres` or MSVC)
- **Node.js 20+**

### Clone, Test & Build Single `.exe`

```powershell
git clone https://github.com/TheHilichurl/OrbitAgents.git
cd OrbitAgents

# 1. Run Rust unit tests (38 tests)
Push-Location daemon; cargo test --lib; Pop-Location

# 2. Build & test Extension MV3 (51 tests) + compile single portable dist\OrbitAgents_v1.4.3.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_single_exe.ps1
```

> `scripts\build_single_exe.ps1` automatically runs `npm ci` inside `extension/` on a fresh clone, typechecks & tests the MV3 extension (`51` tests), verifies VS Code extension + inline webview syntax, compiles the release GUI binary (`PE Subsystem = 2`), embeds the icon & both extensions, and outputs `dist\OrbitAgents_v1.4.3.exe`.

---

## Project Structure

```text
OrbitAgents/
├── daemon/               # Rust Local Daemon, Broker, MCP Server/Client Hub, CRUD Engine & Native egui UI
├── extension/            # TypeScript Chrome Extension MV3 (Zero-CDP Isolated Content Script + Zero-DOM Service Worker)
├── vscode-extension/     # VS Code Sidebar & Multi-Window Chat Panel Extension (120fps+ Turbo Streamer)
├── config/               # Generic template configs (system.toml, slots.toml, selectors.json)
├── scripts/              # Single-exe build, webview syntax verifier & packaging scripts
└── docs/                 # GitHub Pages showcase & visual user guide (docs/index.html)
```
