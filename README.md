# OrbitAgents

> **Language / Ngôn ngữ:** **English** · [Tiếng Việt](README.vi.md)

**Local-First Multi-Account Autonomous AI Agent & Quota Pool for VS Code and Antigravity IDE**

- **Website & Visual Setup Guide (GitHub Pages):** https://thehilichurl.github.io/Sub-Agency/
- **Direct Download (Windows x64 Portable `.exe`):** [OrbitAgents_v3.4.1.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v3.4.1.exe) (`10.39 MB` · `SHA-256: 53EF72773063264863CFCD5239B0FBDCDFD0FE2F0B49FA3E12E7C885BFD2DB27`)
- **Full Bundle (`App + Prebuilt OrbitOCR` via Git Clone):** `git clone https://github.com/TheHilichurl/Sub-Agency.git` — includes `dist/OrbitAgents_v3.4.1.exe` and unpacked `OCR/` (`OrbitOCR 1.0.0` + ONNX models), auto-synced on first launch!

![OrbitAgents Desktop Control Plane](docs/assets/desktop-app.png)

---

## What's New in `v3.4.1`

- **Durable Stateless Conversation Continuity Across Reloads & Restarts (`VS Code` + `Local Daemon`):**
  - Fixed the dead-code disk-hydration ordering in `Broker::dispatch_blindbox_specs` so persisted `<session_key>.context.json` history always loads BEFORE `.or_default()`, added non-destructive `release_session_pin` (`preserve_context: true`) on panel close/reload/New Chat/Stop so only explicit `Undo` wipes disk context, fixed `vscode-extension/extension.js` `handleUserPrompt` to carry `[STATELESS CONVERSATION HISTORY]` across ALL turns without duplicate injection, pruned heavy `[REPO SYMBOL MAP]` on casual chat follow-ups (`"chào bạn bạn xem được lịch sử chat chưa"`), and deduplicated live Claude models (`Sonnet 5.5` / `Haiku 5.5`) while stripping cross-family alias leakage.
- **Flexible Per-Task Accessible Model, Provider & Effort Control (`User` / `Antigravity MCP` / `Lead Orchestrator`):**
  - Added full `provider`, `model` / `model_override`, and `effort` selection across `spawn_agents`, `dispatch_blindbox`, and `<spawn_worker>`, removed the `cap_subworker_model` ceiling so any authenticated unlocked model (`Helium`, `Neon`, `Carbon`, `Claude Sonnet 5.5/Opus/Haiku`, `DeepSeek R1/V3`) can be targeted per task over `manual_slot_models` and `smart_effort_routing`, and enforced live pool validation (`resolve_and_validate_task_model`) rejecting locked models or unauthenticated providers with unlocked alternatives.

## What's New in `v3.4.0`

- **Strict Same-Provider Routing & Zero-Hijack Follow-Ups (`Gemini` vs `Claude` vs `DeepSeek`):**
  - Enforced canonical target URL routing (`gemini.google.com/app`, `claude.ai/new`, `chat.deepseek.com/`) across `WAKE_TAB`, `DISPATCH_JOB`, `auto_launch`, and `FOLLOWUP_PROMPT`, gated `canZeroDomFollowup` strictly to Gemini so DeepSeek/Claude Turn 2+ is never hijacked into Gemini `ZeroDomClient`, and automatically breaks `is_continuation` when switching provider, model, or effort inside a session while carrying rolling conversation history cleanly.
- **Locked Single-Model Effort (`Helium High` / `Heli Cao`) & Zero-Poll Personal Chrome Isolation:**
  - Disabled `smart_effort_routing` by default (`false`) and restricted it strictly to Orchestrator mode (`meta.is_orchestrator`) so user-chosen Single Model effort (`Helium (High)`) never silently downgrades on short Q&A (`"chào"`). Added `\bheli\b` truncated Vietnamese UI support, isolated `findGeminiTabId()` / `ensureGeminiTabSynced()` + `broadcast_selected_model` so idle/personal Chrome windows (`Hav Alk`) are never mutated, and skipped 10–15 KB workspace scans on pure chat greetings.
- **Zero-Tab Multi-Provider Auth Probes, Clean Catalog Isolation & Preserved Real Usage:**
  - Added cookie-authenticated background Service Worker auth probes for Claude (`/api/organizations` + `/usage`) and DeepSeek (`/api/v0/users/current`) plus Gemini `SNlM0e` check so all 3 providers report `CONNECTED` vs `LOGGED_OUT` accurately even with zero open tabs (`provider_accounts` persisted in `quota_state.json`). Eliminated cross-provider model pollution (`Neon` in `DeepSeek` tab) across Extension + Rust catalog merging, stopped `dom_clean`/`zero_dom_probe`/job completion from overwriting real `5h` + `Weekly` usage percentages, set default passive refresh to `300s`, and added `5 MB` rotation (`bridge.jsonl.1` / `daemon.jsonl.1`).
- **Verified Execution Provenance Badge, Clean Claude/DeepSeek DOM & Lean VS Code Storage:**
  - Stripped `"Claude responded:"` screen-reader preambles, `hh:mm AM/PM` timestamps, and DeepSeek `.ds-think-content` blocks; cleared legacy `workspaceState` blobs after disk history persistence (fixing VS Code's `1.3 MB` state warning); and rendered persistent per-turn Verified Model Badges (`✦ Gemini · Helium (High) · ⚡ Zero-DOM · Profile`) beside `Worked for Xs`.

---

## Core Architecture & Features (`v2.0.0` – `v3.4.1`)

- **Single Portable `.exe` (`10.39 MB`, `WINDOWS_GUI`):** Embeds the Rust Local Daemon + egui Desktop UI, Unpacked Chrome Extension MV3 (strictly Zero-CDP via Chrome Native Messaging), and VS Code Sidebar Extension — zero Python or Node runtime required for end users.
- **Zero-DOM Turbo Fast Lane & Eco Chrome Hosting (`default: ON`):** Executes text turns over authenticated `fetch()` with ~0 MB renderer RAM, 0-quota `GET /app/<cid>` conversation reload recovery on stream drops, seamless fallback to hidden Native Chrome Tabs (`1280×720`) for PDF/image/office/video uploads, and single-process multi-profile Eco Chrome flags.
- **Hybrid Image + Offline OCR Screen Channel (`<read_screen>` / `<screenshot mode="image|ocr|both">`):** Integrates optional local OCR sidecar (`ocr/OrbitOCR.exe --serve`, `180s` idle auto-shutdown) with `plain` or `blocks` bounding-box output, `lang`, `window`, `region`, and `scale` options (skipping image uploads in `mode="ocr"` so turns stay on Zero-DOM), falling back cleanly to native PowerShell capture when no OCR sidecar is installed.
- **Lazy Tray GUI, Zero-Stutter FPS & Branded Notifications:** Defers borderless OpenGL `eframe` window creation in `--background` mode until opened from System Tray (0 frame-0 black window flashes), caches already-hidden Win32 Chrome `HWND` state, pauses idle GL/LSP polling, triggers native Win32 toast notifications + sound chime on completion, and persists VS Code `Keep All` / `✓` / `Undo` / `Commit` / `Apply staged` review controls across history reloads.
- **73 Local Autonomous Tools (`67` Read/Search/Test/Debug/Git/PC/MCP + `6` Scoped CRUD ops w/ `expected_mtime` & `<![CDATA[...]]>`/Base64 payloads) & External MCP Client Hub:**
  - **Code & Large Data:** `<read_file>` (line ranges, byte offsets, symbols, Vision attach), `<file_outline>`, `<grep_search>` (streaming up to 256 MB), `<symbol_search>`, `<query_data>`, `<patch_preview>`, Hybrid PDF/DOCX/XLSX/PPTX/RTF/EPUB extractor, plus `~16 KB` skeleton compression for 85 KB–600 KB files.
  - **Scoped CRUD & Auto-Verify:** Atomic `<file_write>`, `<file_patch>`, `<replace_lines>`, `<batch_replace>`, `<file_rename>`, `<file_delete>` inside `write_files` glob boundaries with automatic backups in `<workspace>/agent-workspace/backups/`, Luau/JSON/CSS/HTML `<syntax_check>`, `<run_tests>`, `<lint_format>`, secret redaction, and `agent-workspace/logs/tool_audit.jsonl`.
  - **Unified DAP Debugger & PC Automation:** `<debug_start|breakpoint|step|inspect|eval|stop>` (`debugpy`, `js-debug`, `codelldb`/`lldb-dap`), `<bg_start|logs|status|wait|stop>`, `<desktop_windows>`, Windows UI Automation `<ui_tree>`, `<gui_wait_for>`, `<open_app>`, `<gui_action>` (with IDE/OrbitAgents self-PID protection), Git tools, IDE `<open_editors>`/`<get_diagnostics>`/`<lsp_*>`, and external MCP client (`<mcp_list|call|read_resource|health|reconnect>`).
- **Authoritative Dual-Bar Quota Pool & Unified Setup:** Scrapes both 5h `Current usage` and `Weekly limit` directly from `gemini.google.com/usage` (EN/VI), routes jobs via 10%-band LRU Round-Robin + optional same-model **Adaptive Effort** (`High` → `Low`), and opens **Gemini + Claude + DeepSeek** tabs in one **Setup** Chrome window for easy sign-in.

![OrbitAgents in VS Code](docs/assets/vscode-chat.png)

---

## Quick Start (End Users)

1. **Standalone Download:** Download **[OrbitAgents_v3.4.1.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v3.4.1.exe)** — **or** clone the repo (`git clone https://github.com/TheHilichurl/Sub-Agency.git`) to get both `dist\OrbitAgents_v3.4.1.exe` and the ready-to-use local `OCR\` runtime (`OrbitOCR 1.0.0` + PP-OCRv6 / ZaloRec models).
2. Double-click to run and select your data folder (default `C:\OrbitAgents`). OrbitAgents automatically extracts the Chrome MV3 extension, registers Chrome Native Messaging, installs the VS Code extension, patches Antigravity MCP config, and mirrors sibling `OCR\` runtime files into `<data_dir>\ocr\` when present.
3. Click **`+ Add Profile`** (or **`Setup`**) to connect your Chrome accounts, enable **Master Switch: ON**, and open **OrbitAgents** in VS Code (`Ctrl+Alt+O`) or restart **Antigravity IDE**.

Full illustrated guide: **https://thehilichurl.github.io/Sub-Agency/**

---

## Build & Test From Source

### Prerequisites
- **Windows 10/11 (x64)** with **PowerShell 5.1+**
- **Rust toolchain** (`rustup` / `cargo`, GNU `windres` or MSVC)
- **Node.js 20+**

### Run Tests & Build Single `.exe`

```powershell
git clone https://github.com/TheHilichurl/Sub-Agency.git
cd Sub-Agency

# 1. Run all Rust unit & integration tests (51 unit + 34 integration = 85 tests)
cargo test --manifest-path daemon\Cargo.toml

# 2. Verify VS Code Webview DOM suite (14 assertions)
node scripts\test_webview_dom.mjs

# 3. Typecheck, bundle & test Extension MV3 (67 tests) + compile dist\OrbitAgents_v3.4.1.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_single_exe.ps1
```

> `scripts\build_single_exe.ps1` automatically runs `npm ci` inside `extension/` on a fresh clone, typechecks & tests the MV3 extension (`67` tests), verifies VS Code extension + inline webview syntax, compiles the release GUI binary (`WINDOWS_GUI`), embeds icons + both extensions, and outputs `dist\OrbitAgents_v3.4.1.exe`.

---

## Project Structure

```text
Sub-Agency/
├── dist/                 # Ready-to-run portable executable (OrbitAgents_v3.4.1.exe)
├── OCR/                  # Unpacked OrbitOCR 1.0.0 sidecar (OrbitOCR.exe, ONNX Runtime DLLs, PP-OCRv6/ZaloRec models, C++ source & docs)
├── daemon/               # Rust Local Daemon, Broker, MCP Server/Client Hub, CRUD Engine & Native egui UI
├── extension/            # TypeScript Chrome Extension MV3 (Zero-CDP Isolated Content Script + Zero-DOM Service Worker)
├── vscode-extension/     # VS Code Sidebar & Multi-Window Chat Panel Extension (120fps+ Turbo Streamer)
├── config/               # Generic template configs, providers.toml & setup-guide.html
├── scripts/              # Single-exe build, VS Code webview DOM verifier & packaging scripts
├── docs/                 # GitHub Pages showcase & visual user guide (docs/index.html)
├── README.md             # English documentation
└── README.vi.md          # Vietnamese documentation (Tài liệu Tiếng Việt)
```
