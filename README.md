# OrbitAgents

**Local-First Multi-Account Autonomous AI Agent & Quota Pool for VS Code and Antigravity IDE**

- **Website & Visual Setup Guide (GitHub Pages):** https://thehilichurl.github.io/OrbitAgents/
- **Direct Download (Windows x64 Portable `.exe`):** [OrbitAgents_v2.3.0.exe](https://github.com/TheHilichurl/OrbitAgents/releases/latest/download/OrbitAgents_v2.3.0.exe) (`SHA-256: EB2F7B59BC8211D679550F86FF95434372A881EA77F343059AFF094E66F1D8AA`)

![OrbitAgents Desktop Control Plane](docs/assets/desktop-app.png)

---

## Highlights (`v2.3.0`)

- **Single Portable `.exe` (`9.74 MB`, `WINDOWS_GUI`):** Embeds the Rust Local Daemon + egui Desktop UI, Unpacked Chrome Extension MV3, and VS Code Sidebar Extension — zero Python/Node runtime required for end users.
- **Hybrid Image + Offline OCR Screen Channel (`<read_screen>` & `<screenshot mode="image|ocr|both">`):** Supports lazy-spawned local OCR sidecar (`ocr/OrbitOCR.exe --serve`, `180s` idle auto-shutdown) with `mode="image|ocr|both"`, `lang`, `format="plain|blocks"` (physical click coordinates + bounding boxes), `find`, `window`, `region`, `scale`, and existing `image` inspection — skipping image attachments completely in `mode="ocr"` to run through the Zero-DOM Fast Lane with zero image tokens, while cleanly falling back to native PowerShell capture when no local OCR folder is present.
- **Zero-Black-Window Startup, 1-Click Tray Restore & Branded Win32 Notifications:** Defers initializing the borderless `eframe`/OpenGL window in `--background` mode until first opened (zero idle GPU RAM and zero frame-0 black window flashes), fixes single-click System Tray restore/focus with clean `WM_PAINT` wakeup, renders OrbitAgents' own large custom icon on Windows Toast notifications (`NIIF_USER | NIIF_LARGE_ICON`), persists VS Code review acceptances (`Keep All` / `✓` / `Undo` / `Commit` / `Apply staged`) across reopening chat history, fixes HTML `<head>` vs `<header>` syntax verification, hardens self-PID / `<run_script>` guards, and tightens concise direct-reply prompt contracts.
- **Zero-Stutter Desktop Performance & Native Antigravity Notifications:** Eliminated periodic screen FPS drops (cached already-hidden Win32 Chrome `HWND` state so `hide_sweep` skips redundant `SetWindowPos` & COM `ITaskbarList::DeleteTab` RPCs; passive background `PROBE_QUOTA` never churns Chrome tabs; Desktop `egui` pauses disk/GL polling when hidden in Tray; VS Code replaces `90ms` LSP polling with an event-driven `FileSystemWatcher` and drops GPU `backdrop-filter`). Added instant `<1ms` Win32 Tray Notifications + configurable system/chime sound across VS Code, MCP, and CLI (`Notify Done` / `Sound`).
- **Unified DAP Multi-Language Debugger, `<screenshot region/scale>` & Recommended MCP Presets:** Native stdio Debug Adapter Protocol (`<debug_start>`, `<debug_breakpoint>`, `<debug_step>`, `<debug_inspect>`, `<debug_eval>`, `<debug_stop>`) supporting Python (`debugpy`), Node/TS (`js-debug`), and Rust (`codelldb`/`lldb-dap`); cropped/scaled `<screenshot region="x,y,w,h" scale="0.5" />` ready to pair with external OCR; and 1-click **MCP Presets** (Playwright QA, GitHub, Memory Graph, Web Fetch) in Desktop UI without bloating prompt context.
- **v2.0.0 Direct Mode Continuity & Bridge Integrity:** Seamlessly carries recent conversation history + workspace map across Direct Interrupt, Undo to this point, Fork, and History reopening without blank "new chat" greetings; adds escape-proof `<![CDATA[...]]>` / Base64 CRUD payloads, `expected_mtime` external-edit conflict abort guards, automatic `redact_secrets()` filtering across HTTP/shell/background logs + persistent `agent-workspace/logs/tool_audit.jsonl`, Windows UI Automation (`<ui_tree>`) + window waiters, structured `<run_tests>`/`<lint_format>`/`<patch_preview>`, IDE `<open_editors>` + `<symbol_search>`, MCP `<mcp_health>`/`<mcp_reconnect>`, and automatic fallback when logical roles (`reviewer`, `researcher`, `architect`, `tester`) target the general Chrome pool.
- **Lean 2-Layer System Prompt & Lazy Tool Discovery (`<tool_help group="..." />`):** Cuts Turn-1 system prompt overhead by ~65% while auto-injecting contextual tool groups (`test`, `git`, `pc_gui`, `web`, `mcp`, `bg_proc`, `lsp`, `sub_agent`, `fs`) and exposing full schemas on demand via `<tool_help />`.
- **Code Skeleton Compression & Local Rust Auto-Scout:** Automatically compresses large (`85 KB – 600 KB`) non-minified source files into a compact `~16 KB` skeleton (imports, top config, function/class signatures + exact line ranges) for ultra-fast Turn-1 TTFT (while keeping `<= 80 KB` files verbatim), and pre-matches code remotes inside 90 MB–256 MB JSON dumps before Turn 1.
- **Same-Model Adaptive Effort Policy (Single vs Orchestrator Clean Separation):**
  - **Single Mode:** Strictly stays on the user's chosen model family (never crosses Neon ↔ Hydrogen); when **Adaptive Effort** is toggled ON, steps down effort (`High` → `Low`) on the **same model family** for fast post-edit verify/summary and mechanical discovery turns while preserving full `High` effort for code synthesis & self-heal.
  - **Orchestrator Mode:** Dedicated multi-model delegation layer (`Lead: 4 Neon` + parallel `Sub-Workers: 4 Hydrogen` with role-aware `coder`/`researcher`/`reviewer` effort routing).
- **Zero-Quota `[cid]` Conversation Reload Recovery & Stale Header Self-Healing:** If Gemini stalls during long thinking or drops a stream mid-response, `ZeroDomClient` automatically runs a 0-quota `GET /app/<cid>` reload to recover the already-completed answer before ever retrying, fast-fails dead 0-frame sockets at 35s with automatic stale header eviction, and upgrades follow-up turns back to Zero-DOM.
- **Sticky Session Context & Read-Only Natural Predictive Pre-Fetch:** Automatically remembers the active session's recent target files so rapid conversational follow-ups without repeating filenames (*"ủa thế nó có..."*, *"sửa lại 24 fps"*) keep instant Turn-0 file outlines & skeletons; never edits files locally behind the model's back — when the user naturally asks to fix errors/bugs or review recent edits, OrbitAgents stages live VS Code red LSP errors (`±12` lines) or `git diff --stat` into Turn 0 so the AI fixes issues in 1 shot.
- **120fps+ Turbo Text Streamer & Antigravity-Style UX in VS Code:** Delta-time normalized `requestAnimationFrame` (`Turbo 120fps+`, `Smooth 60fps`, `Instant`), inline visual image thumbnails (`54×54` composer previews + `74×74` chat thumbnails + click-to-zoom lightbox), Antigravity-style completion notifications (VS Code toast + Windows desktop balloon), tokenized natural-language file resolution (`"file janus"` → `JanusMonitorBot.lua`), dynamic theme/accent customization, and per-message **Undo to this point**.
- **Zero-DOM Turbo Fast Lane & Eco RAM (`default: ON`):** Direct authenticated Chrome MV3 `fetch()` fast lane with 100% Zero-Loss auto-fallback to hidden Native Tabs for binary/media uploads (`PDF/Images/Office/Video`) or unlearned model headers, plus genuine Google Chrome Eco-RAM flags (`~57%` lower RAM, strictly Zero-CDP).
- **Antigravity Execution Loop & Unified Quota Pool:** Fair LRU Round-Robin across 10% quota bands, unified quota tracking, built-in zero-dependency Luau/JSON/CSS/HTML syntax auto-verify & self-heal, Completion Audit & Discovery-to-Implementation guards, persistent Antigravity Playbooks, and `<batch_replace>` single-turn mass substitution.
- **73 Autonomous Local Tools (`67` Read/Exec/Test/Debug/Automation/Verify/MCP/Orchestration + `6` Scoped CRUD ops w/ `expected_mtime` & CDATA/Base64) + External MCP Client Hub:**
  - **Smart File, Search & Diff Engine:** `<read_file>` (line ranges, `byte_offset`, `symbol`, `tail_lines`, auto-Vision media attach), `<file_outline>`, `<file_info>`, `<list_dir>`, `<find_files>`, `<grep_search>` (up to 256 MB streaming), `<symbol_search>`, `<query_data>` (streaming JSON/CSV/multi-GB log queries), `<patch_preview>` (dry-run unified diff + ambiguity/encoding check), `<mkdir>`, `<copy_file>`, Hybrid local PDF/DOCX/XLSX/PPTX/RTF/EPUB Markdown extractor (`<50ms` with LRU cache & scanned-PDF Vision routing).
  - **Scoped CRUD + Auto-Backup + 1-Click Undo:** `<file_write>`, Tier-3 fuzzy self-healing `<file_patch>`, `<replace_lines>`, `<batch_replace>`, `<file_rename>`, `<file_delete>` with atomic locks, `expected_mtime` stale-edit guard, `.env`/`.git` protection, and automatic pre-write backups in `<workspace>/agent-workspace/backups/`.
  - **Test, Lint, Unified DAP Debugger & Background Daemons:** `<run_tests>` (auto Cargo/NPM/Vitest/Pytest structured counts), `<lint_format>`, `<syntax_check>`, `<audit_file>`, `<run_script>`, `<run_cmd>` (ANSI-stripped, Head+Tail compressed, secret-redacted), `<debug_start>`, `<debug_breakpoint>`, `<debug_step>`, `<debug_inspect>`, `<debug_eval>`, `<debug_stop>`, `<bg_start>`, `<bg_logs>`, `<bg_status>`, `<bg_wait>`, `<bg_stop>`, `<system_info>`, `<process_list>`.
  - **Windows PC Automation & Hybrid Desktop Vision (Zero-CDP):** `<read_screen>` / `<screenshot>` (`mode="image|ocr|both"`, `lang`, `format="plain|blocks"`, `find`, window/region crop & scale, plus optional local OCR sidecar discovery), `<desktop_windows>`, `<ui_tree>` (Windows UI Automation element bounding/click centers), `<gui_wait_for>`, `<open_app>`, `<gui_action>` (self-protection blocking IDE/OrbitAgents kill/close), `<clipboard_get>`, `<clipboard_set>`.
  - **Git, Live IDE Context & Network:** `<git_status>`, `<git_diff>`, `<git_log>`, `<git_blame>`, `<git_branches>`, `<git_search_commits>`, `<git_checkout_paths>`, `<open_editors>`, `<get_diagnostics>`, `<lsp_definition>`, `<lsp_references>`, `<web_search>`, `<web_fetch>`, `<http_request>` (SSRF metadata block + secret redaction).
  - **External MCP Client Hub:** `<mcp_list>`, `<mcp_call>`, `<mcp_read_resource>`, `<mcp_health>`, `<mcp_reconnect>` supporting standard `mcpServers` JSON in `C:\OrbitAgents\config\mcp_servers.json` or `<workspace>\.orbitmcp.json`.
  - **Orchestration, Memory & Playbooks:** `<spawn_worker>`, `<pool_status>`, `<update_plan>`, `<ask_user>`, `<write_artifact>`, `<rollback_last>`, `<save_memory>`, `<read_playbooks>`, `<save_playbook>`, `<tool_help>`.
- **Authoritative Dual-Bar Real Quota Reader (`5h Current` + `Weekly Limit` from `gemini.google.com/usage`) & Multi-Provider Profile Setup:** Reads real 5h `Current usage` and `Weekly limit` separately (converting Google's `% used` → exact `% remaining` with explicit `5h: 95% left (5% used)` & `Wk: 97% left (3% used)` dual progress bars, exact EN/VI reset timestamps, and `PRO`/`ULTRA` badges). Clicking **Setup** opens 1 unified Chrome window with **Gemini + Claude + DeepSeek** tabs so you can freely sign in to all accounts at once.
- **Extensible Multi-Provider Foundation:** Gemini first-class today with typed `ProviderAdapter` & `PROVIDER_REGISTRY` hooks ready for Claude Pro and DeepSeek.

![OrbitAgents in VS Code](docs/assets/vscode-chat.png)

---

## Quick Start (End Users)

1. Download **[OrbitAgents_v2.3.0.exe](https://github.com/TheHilichurl/OrbitAgents/releases/latest/download/OrbitAgents_v2.3.0.exe)** on Windows 10/11 (x64) with Google Chrome installed.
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

# 1. Run Rust unit tests (43 tests)
Push-Location daemon; cargo test --lib; Pop-Location

# 2. Build & test Extension MV3 (52 tests) + compile single portable dist\OrbitAgents_v2.3.0.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_single_exe.ps1
```

> `scripts\build_single_exe.ps1` automatically runs `npm ci` inside `extension/` on a fresh clone, typechecks & tests the MV3 extension (`52` tests), verifies VS Code extension + inline webview syntax, compiles the release GUI binary (`PE Subsystem = 2`), embeds the icon & both extensions, and outputs `dist\OrbitAgents_v2.3.0.exe`.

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
