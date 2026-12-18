# OrbitAgents

> **Language / Ngôn ngữ:** **English** · [Tiếng Việt](README.vi.md)

**Local-First Multi-Account Autonomous AI Agent & Quota Pool for VS Code and Antigravity IDE**

- **Website & Visual Setup Guide (GitHub Pages):** https://thehilichurl.github.io/Sub-Agency/
- **Direct Download (Windows x64 Portable `.exe`):** [OrbitAgents_v3.2.1.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v3.2.1.exe) (`10.23 MB` · `SHA-256: E29DF9035EDC2A55F3ED98E30D7E9D3723640DD3D9F88EDABCC8CAAA7A3CB0B9`)
- **Full Bundle (`App + Prebuilt OrbitOCR` via Git Clone):** `git clone https://github.com/TheHilichurl/Sub-Agency.git` — includes `dist/OrbitAgents_v3.2.1.exe` and unpacked `OCR/` (`OrbitOCR 1.0.0` + ONNX models), auto-synced on first launch!

![OrbitAgents Desktop Control Plane](docs/assets/desktop-app.png)

---

## What's New in `v3.2.1`

- **Critical Fix — Cross-Provider `SET_MODEL` Downgrade Stopped:**
  - Found via `bridge.jsonl` that selecting `DeepSeek V3` broadcast `SET_MODEL` to Gemini-only tabs, causing Gemini to fail lookup and downgrade `Neon Cao → Tự động (Auto)`. Added strict provider guards in both `broadcast_selected_model` and `domAdapter.ts:selectModelDetailed` (`provider_mismatch_skip`) plus canonical Claude slug deduplication (`Sonnet 5.5` instead of stale `claude:sonnet-4`).
- **2-Column Vertical Account Cards in OrbitAgents Desktop App:**
  - Rebuilt `CHROME ACCOUNTS` as a **2-column grid of uniform vertical account cards** (2 cards per row) with cleanly stacked **Google Gemini**, **Anthropic Claude**, and **DeepSeek Chat** status slots (`% còn lại` / `Vẫn dùng được` / `Hết chạy được` / `Chưa gắn`), zero horizontal misalignment, and zero compiler warnings.
- **Cleaner VS Code Model Picker:**
  - Switched `#modelPop` to full-width single-column breathable model cards, compact non-truncating tab badges (`90%` / `Sẵn sàng` / `Hết lượt`), and tab-scoped Effort / `DeepThink` + `Search` controls.

---

## Core Architecture & Features (`v2.0.0` – `v3.2.1`)

- **Single Portable `.exe` (`10.23 MB`, `WINDOWS_GUI`):** Embeds the Rust Local Daemon + egui Desktop UI, Unpacked Chrome Extension MV3 (strictly Zero-CDP via Chrome Native Messaging), and VS Code Sidebar Extension — zero Python or Node runtime required for end users.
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

1. **Standalone Download:** Download **[OrbitAgents_v3.2.1.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v3.2.1.exe)** — **or** clone the repo (`git clone https://github.com/TheHilichurl/Sub-Agency.git`) to get both `dist\OrbitAgents_v3.2.1.exe` and the ready-to-use local `OCR\` runtime (`OrbitOCR 1.0.0` + PP-OCRv6 / ZaloRec models).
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

# 1. Run all Rust unit & integration tests (49 unit + 27 integration = 76 tests)
cargo test --manifest-path daemon\Cargo.toml

# 2. Verify VS Code Webview DOM suite (11 assertions)
node scripts\test_webview_dom.mjs

# 3. Typecheck, bundle & test Extension MV3 (62 tests) + compile dist\OrbitAgents_v3.2.1.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_single_exe.ps1
```

> `scripts\build_single_exe.ps1` automatically runs `npm ci` inside `extension/` on a fresh clone, typechecks & tests the MV3 extension (`62` tests), verifies VS Code extension + inline webview syntax, compiles the release GUI binary (`WINDOWS_GUI`), embeds icons + both extensions, and outputs `dist\OrbitAgents_v3.2.1.exe`.

---

## Project Structure

```text
Sub-Agency/
├── dist/                 # Ready-to-run portable executable (OrbitAgents_v3.2.1.exe)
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
