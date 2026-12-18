# OrbitAgents

> **Language / Ngôn ngữ:** **English** · [Tiếng Việt](README.vi.md)

**Local-First Multi-Account Autonomous AI Agent & Quota Pool for VS Code and Antigravity IDE**

- **Website & Visual Setup Guide (GitHub Pages):** https://thehilichurl.github.io/Sub-Agency/
- **Direct Download (Windows x64 Portable `.exe`):** [OrbitAgents_v2.5.0.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v2.5.0.exe) (`9.96 MB` · `SHA-256: DF4D2BBED301F4820D05F98B3ECD8A0844A3A5AC36F90D7469C51ACEA8B26A01`)
- **Full Bundle (`App + Prebuilt OrbitOCR` via Git Clone):** `git clone https://github.com/TheHilichurl/Sub-Agency.git` — includes `dist/OrbitAgents_v2.5.0.exe` and unpacked `OCR/` (`OrbitOCR 1.0.0` + ONNX models), auto-synced on first launch!

![OrbitAgents Desktop Control Plane](docs/assets/desktop-app.png)

---

## What's New in `v2.5.0`

- **Multi-Provider Live Discovery & Rich Model → Effort Picker:**
  - Automatically scans logged-in tabs across **Google Gemini**, **Anthropic Claude** (`Sonnet 4` / `Opus 4` / `Haiku`), and **DeepSeek Chat** (`V3` / `R1 DeepThink`), grouping them inside a crisp provider-grouped VS Code popover with dedicated icons, live Thinking Effort scraping (`Minimal`/`Low`/`Med`/`High`/`XHigh`/`Max`), and hidden Effort controls for toggle-only models like DeepSeek/Auto/Haiku.
  - Implements **Model-first, Effort-second** selection with sticky per-model effort memory (`model_efforts` in `system.toml` + VS Code `globalState`), preserving effort preferences seamlessly across Gemini tier renames (`Hydrogen` ↔ `Helium` under `gemini:fast`).
- **`[OrbitWorker]` Window Isolation, Built-In `setup-guide.html` & Zero Empty Responses:**
  - Embeds an interactive Chrome Setup Guide (`setup-guide.html` with 1-click Extension path copy) opened alongside `chrome://extensions`, Gemini, Claude, and DeepSeek; isolates hidden/idle sweeps strictly to `[OrbitWorker]` Chrome windows so Setup Chrome and personal browsing tabs stay completely untouched; recognizes connected slots immediately as `Ready (Connected)`.
  - Fixed `"Completed."` empty-reply fallback via absolute `output_ref`/`summary_ref` + `output_text` delivery in MCP and sibling/plain-text DOM rescue, while boosting streaming responsiveness with incremental Markdown block splitting and polled UI memoization.

---

## Core Architecture & Features (`v2.0.0` – `v2.5.0`)

- **Single Portable `.exe` (`9.96 MB`, `WINDOWS_GUI`):** Embeds the Rust Local Daemon + egui Desktop UI, Unpacked Chrome Extension MV3 (strictly Zero-CDP via Chrome Native Messaging), and VS Code Sidebar Extension — zero Python or Node runtime required for end users.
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

1. **Standalone Download:** Download **[OrbitAgents_v2.5.0.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v2.5.0.exe)** — **or** clone the repo (`git clone https://github.com/TheHilichurl/Sub-Agency.git`) to get both `dist\OrbitAgents_v2.5.0.exe` and the ready-to-use local `OCR\` runtime (`OrbitOCR 1.0.0` + PP-OCRv6 / ZaloRec models).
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

# 1. Run all Rust unit & integration tests (48 unit + 27 integration = 75 tests)
cargo test --manifest-path daemon\Cargo.toml

# 2. Verify VS Code Webview DOM suite (10 assertions)
node scripts\test_webview_dom.mjs

# 3. Typecheck, bundle & test Extension MV3 (58 tests) + compile dist\OrbitAgents_v2.5.0.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_single_exe.ps1
```

> `scripts\build_single_exe.ps1` automatically runs `npm ci` inside `extension/` on a fresh clone, typechecks & tests the MV3 extension (`58` tests), verifies VS Code extension + inline webview syntax, compiles the release GUI binary (`WINDOWS_GUI`), embeds icons + both extensions, and outputs `dist\OrbitAgents_v2.5.0.exe`.

---

## Project Structure

```text
Sub-Agency/
├── dist/                 # Ready-to-run portable executable (OrbitAgents_v2.5.0.exe)
├── OCR/                  # Unpacked OrbitOCR 1.0.0 sidecar (OrbitOCR.exe, ONNX Runtime DLLs, PP-OCRv6/ZaloRec models, C++ source & docs)
├── daemon/               # Rust Local Daemon, Broker, MCP Server/Client Hub, CRUD Engine & Native egui UI
├── extension/            # TypeScript Chrome Extension MV3 (Zero-CDP Isolated Content Script + Zero-DOM Service Worker)
├── vscode-extension/     # VS Code Sidebar & Multi-Window Chat Panel Extension (120fps+ Turbo Streamer)
├── config/               # Generic template configs & setup-guide.html (system.toml, slots.toml, selectors.json, native_host_manifest.json)
├── scripts/              # Single-exe build, VS Code webview DOM verifier & packaging scripts
├── docs/                 # GitHub Pages showcase & visual user guide (docs/index.html)
├── README.md             # English documentation
└── README.vi.md          # Vietnamese documentation (Tài liệu Tiếng Việt)
```
