# OrbitAgents

**Local-First Multi-Account Autonomous AI Agent & Quota Pool for VS Code and Antigravity IDE**

- **Website & Visual Setup Guide (GitHub Pages):** https://thehilichurl.github.io/OrbitAgents/
- **Direct Download (Windows x64 Portable `.exe`):** [OrbitAgents_v1.1.0.exe](https://github.com/TheHilichurl/OrbitAgents/releases/latest/download/OrbitAgents_v1.1.0.exe)

![OrbitAgents Desktop Control Plane](docs/assets/desktop-app.png)

---

## Highlights (`v1.1.0`)

- **Single Portable `.exe` (`9.02 MB`, `WINDOWS_GUI`):** Embeds the Rust Local Daemon + egui Desktop UI, Unpacked Chrome Extension MV3, and VS Code Sidebar Extension.
- **Genuine Commercial Chrome Eco-RAM Engine & Gemini-First Optimization:** Disables unused background Chrome subsystems (`BackForwardCache`, `InterestFeedContentSuggestions`, `AutofillServerCommunication`, component-update/sync/breakpad/audio) while preserving 100% native Google Chrome TLS/HTTP3/Cookie integrity; adds an mtime+size LRU RAM document extraction cache (`<0.2ms` hit on large PDF/DOCX/XLSX/PPTX), Tier-3 indentation-agnostic fuzzy `<file_patch>` auto-healing + multi-line similarity mismatch hints, and `<gui_action>` target-window safety guards.
- **Extensible Multi-Provider Foundation (`ProviderAdapter` & `PROVIDER_REGISTRY`):** Keeps Gemini first-class today while cleanly reserving typed provider adapters & per-slot `provider` metadata so Claude Pro (`claude.ai`), DeepSeek (`chat.deepseek.com`), and ChatGPT can plug in later without refactoring the daemon or VS Code UI.
- **Native Windows PC Automation & Desktop Vision (6 New Tools, Zero-CDP):** `<screenshot window="" />` (DPI-aware desktop/window PNG capture auto-attached to Gemini Vision), `<desktop_windows />`, `<open_app target="..." args="" />`, `<gui_action action="click|double_click|right_click|move|focus|type|hotkey|scroll" />`, `<clipboard_get />`, and `<clipboard_set text="..." />`.
- **Ultra-Smooth 60fps Streaming & Instant First-Chunk Emit:** Slashed Chrome stream throttles (`280–400ms` → `60–80ms`, `0ms` first chunk), raised live preview cap from `4 KB` → `60 KB`, upgraded VS Code Webview to true `16ms` word-aligned pacing with Longest Common Prefix anti-flicker & live bold thinking headlines.
- **Full Dynamic Theme & Accent Customization:** Fixed 25+ hardcoded purple selectors across the VS Code Sidebar, added live instant preview + Cancel revert, custom `<input type="color">` picker, and the new **Obsidian Carbon** theme (`Purple Onyx`, `Obsidian Carbon`, `Midnight Slate`, `Emerald Noir`, `Sync with VS Code`).
- **Hybrid Document & Media Format Engine:** Pure-Rust local Markdown extraction (`<50ms`, Zero-DOM compatible) for `.pdf`, `.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods`, `.odp`, `.epub`, and `.rtf` with automatic scanned/image-heavy PDF detection routing to Chrome Native Vision upload.
- **Zero-DOM Turbo Fast Lane & Eco RAM (`default: ON`):** Direct authenticated Chrome MV3 `fetch()` fast lane with 100% Zero-Loss auto-fallback to hidden Native Tabs for binary/media uploads (`PDF/Images/Office/Video`) or unlearned models, plus BFCache renderer destruction & `--disable-gpu` cutting Chrome RAM by ~57%.
- **180s Slow-Network Load & Media Upload Gate:** Deduplicates attached workspace files, waits cleanly up to 180s for heavy PDF/media uploads and slow Gemini hydration with live progress labels in VS Code (`Loading Gemini…` / `Uploading N file(s)…`).
- **Zero-CDP Native Chrome Architecture:** Strictly genuine Google Chrome profiles via Chrome Native Messaging (no Playwright/Puppeteer/Selenium/WebDriver), running cleanly in hidden background windows.
- **Multi-Account Quota Pooling & Auto-Fallback:** Balances work across multiple Chrome accounts (Fair Round-Robin, highest remaining quota first) with automatic fallback to `4 Hydrogen` when primary quota reaches `0%`.
- **37 Autonomous Local Tools + External MCP Client Hub:**
  - **Smart `<read_file>`:** Streaming line ranges, `byte_offset` paging for minified/huge JSON files, instant `symbol` jump, `O(1)` `tail_lines`, UTF-8/UTF-16 resilience, fair multi-file budget sharing, interval-aware dedup, and **native auto-attachment of workspace PNG/JPG/PDF/DOCX/XLSX/Audio/Video** directly to Gemini.
  - **Scoped CRUD + Auto-Backup + 1-Click Undo:** `<file_write>`, fuzzy self-healing `<file_patch>`, `<file_rename>`, `<file_delete>`, `<mkdir>`, `<copy_file>` with atomic locks and `.env`/`.git` protection.
  - **Parallel Shell & Background Daemons:** `<run_cmd>` (ANSI-stripped, Head+Tail compressed), `<bg_start>`, `<bg_logs>`, `<bg_stop>` (auto-terminated on exit).
  - **Git, IDE Diagnostics & Network:** `<git_status>`, `<git_diff>`, `<git_log>`, `<git_blame>`, `<get_diagnostics />` (live VS Code Problems), `<web_search>`, `<web_fetch>`, `<http_request>`.
  - **External MCP Client Hub:** `<mcp_list />`, `<mcp_call>`, `<mcp_read_resource>` supporting standard `mcpServers` JSON in `C:\OrbitAgents\config\mcp_servers.json` or `<workspace>\.orbitmcp.json`.
  - **Orchestration & UX:** `<spawn_worker>` (parallel sub-agents across Chrome profiles), `<update_plan>` (live checklist), `<ask_user>` (interactive option buttons), `<save_memory>`.
- **Works Seamlessly in Both VS Code & Antigravity IDE:**
  - **VS Code:** Unlimited parallel isolated chat windows, drag-drop/paste up to 10 files, Orchestrator/Single modes, per-role & per-profile model policies, 2-column Diff Review & Undo.
  - **Antigravity IDE:** Zero-touch `blindbox-broker` MCP server auto-registration + thin-orchestrator delegation rules.

![OrbitAgents in VS Code](docs/assets/vscode-chat.png)

---

## Quick Start (End Users)

1. Download **[OrbitAgents_v1.1.0.exe](https://github.com/TheHilichurl/OrbitAgents/releases/latest/download/OrbitAgents_v1.1.0.exe)** on Windows 10/11 (x64) with Google Chrome installed.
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

# 1. Run Rust unit tests
Push-Location daemon; cargo test --lib; Pop-Location

# 2. Build & test Extension MV3 + compile single portable dist\OrbitAgents_v*.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_single_exe.ps1
```

> `scripts\build_single_exe.ps1` automatically runs `npm ci` inside `extension/` on a fresh clone, typechecks & tests the MV3 extension (`45` tests), compiles the release GUI binary (`PE Subsystem = 2`), embeds the icon & both extensions, and outputs `dist\OrbitAgents_v1.1.0.exe`.

---

## Project Structure

```text
OrbitAgents/
├── daemon/               # Rust Local Daemon, Broker, MCP Server/Client Hub, CRUD Engine & Native egui UI
├── extension/            # TypeScript Chrome Extension MV3 (Zero-CDP Isolated Content Script + Service Worker)
├── vscode-extension/     # VS Code Sidebar & Multi-Window Chat Panel Extension
├── config/               # Generic template configs (system.toml, slots.toml, selectors.json)
├── scripts/              # Single-exe build & packaging scripts
└── docs/                 # GitHub Pages showcase & visual user guide (docs/index.html)
```
