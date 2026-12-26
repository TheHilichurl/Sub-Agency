# OrbitAgents

> **Language / Ngôn ngữ:** **English** · [Tiếng Việt](README.vi.md)

**Local-First Multi-Account Autonomous AI Agent & Quota Pool for Antigravity IDE and VS Code**

OrbitAgents turns multiple standard Google Chrome profiles (Gemini, Claude, DeepSeek) into a local, Zero-CDP pool of autonomous worker sub-agents controlled by a single Rust daemon (`OrbitAgents.exe`), an unpacked Manifest V3 extension, an Antigravity MCP server (`blindbox-broker`), and a native VS Code Sidebar.

- **Website & Setup Guide:** https://thehilichurl.github.io/Sub-Agency/
- **Direct Download (Windows x64 Portable `.exe`):** [OrbitAgents_v4.1.0.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v4.1.0.exe) (`11.36 MB` · `SHA-256: A6FEFA776E0AF334C5F1EC7E356A0F800315BD8018BCEC56D1496900D57B5BF0`)
- **Full Bundle (`App + Prebuilt OrbitOCR` via Git Clone):** `git clone https://github.com/TheHilichurl/Sub-Agency.git` — includes `dist/OrbitAgents_v4.1.0.exe` and unpacked `OCR/` (`OrbitOCR 1.0.0` + ONNX models), auto-synced on first run.

![OrbitAgents Desktop Control Plane](docs/assets/desktop-app.png)

---

## What's New in `v4.1.0`

- **Raw-Wire NetTap Priority & KaTeX-`${...}` Immunity (`completionDetector.ts` + `domAdapter.ts` + `delimiter.ts`):** Always prefers the pristine HTTP raw wire stream (`netText`) over DOM-rendered Markdown/KaTeX whenever `<blindbox_ops>` / code edits are captured, eliminating newline flattening and `||` → `\vert` corruption on large JavaScript/TypeScript/PowerShell files with template literals. Paired with `<![CDATA[...]]>` guidance and expanded KaTeX fallbacks.
- **Instant Post-Write JS/Python Syntax Self-Check & Earlier Loop Guard (`crud/mod.rs` + `broker/mod.rs`):** Automatically validates newly written or patched `.js`/`.mjs`/`.cjs` (`node --check` + `\vert` scan) and `.py` (`python -B -m py_compile`) files right after `crud_apply`, surfacing exact `file:line` errors in `0` extra turns. Tightened `<web_fetch>` compact budget (`2,200` chars/doc) for cleaner Turn-1 prompts, sharpened duplicate-turn loop nudging (`no_progress_streak >= 2`), and cleared stale failover `error_code` once a job makes forward progress.
- **Fast-EMA Classic Slot Routing & Adaptive Effort Lock (`lifecycle.rs` + `broker/mod.rs`):** Ranks proven fast Classic Angular profiles (`<60s` EMA) strictly ahead of slow (`≥300s`) and React fallback profiles on Turn 1 and stateless ping-pong handoffs, with monotonic step-down and job-scoped effort locking plus an Incomplete-Plan Continuation Gate preventing premature completion on ops-only turns.
- **Antigravity MCP Opt-In Gate & 1-Prompt Zero-Touch Setup (`bootstrap/mod.rs` + `mcp/mod.rs` + `SKILL.md`):**
  - **Silent when OFF · Ask once when ON:** Global rule (`~/.gemini/GEMINI.md`) and companion skill (`orbitagents-orchestrator`) instruct Antigravity to check `list_capabilities` silently — stay completely silent when OrbitAgents is off, and ask **once per session** before delegating when OrbitAgents is running.
  - **1-Download + 1-Prompt Onboarding:** Opening `OrbitAgents.exe` self-installs to `C:\SubAgentsBridge\`, patches `~/.gemini/config/mcp_config.json` (fresh-PC modern path default), syncs global rules & skills, and registers Chrome Native Messaging automatically.
- **True Dark Obsidian Desktop UI & Honest Completion Toast (`native_ui.rs` + `vscode-extension/extension.js`):** Replaced the washed-out purple tint with a crisp neutral obsidian/graphite dark theme, high-contrast primary/success/danger buttons, dimmed backdrop modal frames with colored skill badges across all 4 popups, fixed the overlapping `● LIVE` + `Stop` HUD on busy profile cards and skill totals, and updated VS Code Sidebar to show an honest warning toast instead of a celebration toast when a task exits incomplete or refused.

---

## How Antigravity IDE & OrbitAgents Work Together

| Layer | Role |
| :--- | :--- |
| **Antigravity IDE** *(Control Plane)* | Acts as a **thin Orchestrator**: owns the plan, inspects repo structure via `scan_workspace` / `workspace_snapshot` (`<4 KB`), splits multi-file work into disjoint `write_files` slices, spawns flat Chrome workers via `spawn_agents(wait: true, is_orchestrator: false)`, and reviews compact receipts. |
| **OrbitAgents Daemon** *(Local Broker)* | Enforces **Pass-by-Reference** isolation, atomic per-file write locks, path-traversal/`.git`/`.env` guards, automatic pre-write backups (`<workspace>/agent-workspace/backups/`), instant syntax & `verify_cmd` execution, quota-aware routing, and 1-call `rollback_blindbox`. |
| **Chrome Worker Profiles** *(Zero-CDP MV3)* | Runs inside genuine Google Chrome (hidden `1280×720` background windows — no Playwright/Selenium/CDP). Workers read files, run scripts/tests, apply scoped CRUD edits, self-fix failures, and return compact receipts so Antigravity saves context & quota on heavy multi-turn work. |

> **Standalone VS Code Sidebar:** OrbitAgents also embeds a full VS Code Chat Sidebar (`Ctrl+Alt+O`) that works independently without Antigravity or Copilot, supporting parallel chat windows, drag-drop files/images/PDFs, live `TASK PLAN` tracking, 2-column Diff Review, and 1-click Undo.

![OrbitAgents in VS Code](docs/assets/vscode-chat.png)

---

## Quick Start (End Users)

1. **Download:** Grab **[OrbitAgents_v4.1.0.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v4.1.0.exe)** — or clone this repo (`git clone https://github.com/TheHilichurl/Sub-Agency.git`) to include the prebuilt `OCR/` runtime (`OrbitOCR 1.0.0`).
2. **Launch once:** Double-click `OrbitAgents_v4.1.0.exe` and choose a data folder on `C:\` (default `C:\SubAgentsBridge` / `C:\OrbitAgents`). OrbitAgents automatically extracts the Chrome MV3 extension, registers Native Messaging, installs the VS Code extension, patches `~/.gemini/config/mcp_config.json`, and syncs `~/.gemini/GEMINI.md` + `orbitagents-orchestrator` skill.
3. **Connect Chrome accounts:** Click **`+ Add Profile`** (or **`Setup`**) to sign in to Gemini / Claude / DeepSeek and toggle **Master Switch: ON**.
4. **Use immediately:**
   - **Antigravity IDE:** Restart/reload MCP once (or send *"kiểm tra / setup OrbitAgents"*). When OrbitAgents is running, Antigravity will ask once per session before spawning parallel Chrome sub-agents; when OrbitAgents is closed, Antigravity works normally with zero noise.
   - **VS Code:** Press `Ctrl+Alt+O` to open the OrbitAgents Sidebar.

---

## Clone, Develop & Build From Source

Every file required to clone, modify, test, and package the single executable is tracked in this repository.

### Prerequisites
- **Windows 10/11 (x64)** with **PowerShell 5.1+**
- **Rust toolchain** (`rustup` / `cargo`, GNU `windres` or MSVC)
- **Node.js 20+**

### Clean Fresh-Clone Build & Test (Exact Order)

```powershell
git clone https://github.com/TheHilichurl/Sub-Agency.git
cd Sub-Agency

# 1. Install extension deps (auto via npm ci), typecheck, bundle & test Extension MV3 (123 tests),
#    verify VS Code webview syntax, and build dist\OrbitAgents_v4.1.0.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_single_exe.ps1

# 2. Run all Rust Daemon unit tests (77 tests)
Push-Location daemon; cargo test --lib; Pop-Location

# 3. Run VS Code Webview Headless DOM + Node Host suite (21 assertions)
node scripts\test_webview_dom.mjs
```

> **Note:** Run `scripts\build_single_exe.ps1` (or `npm --prefix extension ci; npm --prefix extension run build`) **before** `cargo test` on a fresh clone, because `daemon` embeds the compiled `extension/dist/*.js` bundles via `include_bytes!`. You can also run the full 1-command offline gate: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify_release.ps1 -SkipLiveE2E`.

---

## Project Structure

```text
Sub-Agency/
├── .agents/skills/orbitagents-orchestrator/  # Companion Antigravity skill (synced globally on bootstrap)
├── config/               # Default config templates (system.toml, providers.toml, selectors.json, setup-guide.html)
├── daemon/               # Rust Local Daemon, Broker, MCP Server/Client Hub, CRUD Engine, Bootstrap & egui UI
├── dist/                 # Single portable executable (OrbitAgents_v4.1.0.exe)
├── docs/                 # GitHub Pages showcase & visual guide (docs/index.html + screenshots)
├── extension/            # TypeScript Chrome Extension MV3 (Zero-CDP Isolated Content Script + Zero-DOM SW)
├── OCR/                  # Unpacked OrbitOCR 1.0.0 sidecar (OrbitOCR.exe, ONNX Runtime DLLs, models, C++ source)
├── scripts/              # build_single_exe.ps1, verify_release.ps1, test_webview_dom.mjs, verify_vscode_webview.mjs, e2e_orbit_suite.mjs
├── vscode-extension/     # VS Code Sidebar & Multi-Window Chat Panel Extension
├── AGENTS.md             # Architectural invariants & protocol specification
├── README.md             # English documentation
└── README.vi.md          # Vietnamese documentation (Tài liệu Tiếng Việt)
```

---

<details>
<summary><strong>Core Capabilities & Earlier Release Highlights (v2.0.0 – v4.0.6)</strong></summary>

- **Single Portable `.exe` (`WINDOWS_GUI`):** Embeds the Rust daemon + egui desktop control plane, Chrome MV3 extension, and VS Code Sidebar extension with zero external runtime required for end users.
- **73 Local Autonomous Tools & External MCP Hub:** Scoped CRUD (`file_write`, `file_patch`, `replace_lines`, `batch_replace`, `file_rename`, `file_delete` with atomic locks & auto-backups), streaming grep up to 256 MB, hybrid PDF/DOCX/XLSX/PPTX reader, Unified DAP Debugger (`debugpy`/`js-debug`/`lldb-dap`), background process & port controls, Windows UI Automation, offline `OrbitOCR 1.0.0`, and standard `mcpServers` external MCP client hub.
- **v4.0.0 – v4.0.6:** Zero-failover Gemini 4 `processSession` & `executeGraphqlStream` decoding, 4-layer UI/Canvas chip filter + 0-quota `hNvQHb` recovery, stateless fresh-chat ping-pong rotation with anti-amnesia sliding compaction, selective skill routing, refusal-aware retry, Classic-over-React routing, and Incomplete-Plan Continuation Gate.
- **v3.4.0 – v3.9.0:** Multi-provider auth & quota tracking (Gemini 5h + Weekly, Claude, DeepSeek), 2-phase Same-Model Adaptive Effort, unlimited tool turns (`∞`) with Smart Loop Breaker, Multi-Skill Folder Loader, Hybrid Account Routing (`Sticky Session` / `Drain One-by-One` / `Round-Robin`) with soft quota cushions (`5h > 15%` & `weekly > 30%`), and durable cross-reload VS Code sessions.

</details>
