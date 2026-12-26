---
name: orbitagents-orchestrator
description: >-
  Companion playbook for Antigravity IDE using OrbitAgents (blindbox-broker MCP).
  Covers the opt-in activation gate (ask once when OrbitAgents is running, silent
  when off), 1-prompt auto-configuration, capability map, parallel flat Chrome
  sub-agent decomposition, per-task model/provider routing, and safe receipt review.
---

<!-- ORBITAGENTS_MANAGED_SKILL -->
# OrbitAgents Sub-Agent Spawning Playbook (Antigravity IDE)

Use this skill alongside the global `OrbitAgents` rule whenever OrbitAgents (`blindbox-broker` MCP) is active or when the user asks to configure, verify, or delegate tasks with OrbitAgents.

## 0. Opt-In Gate & When to Use vs. Skip
1. **Silent Pre-Flight:** On multi-file coding, refactoring, architecture, debugging, or code review tasks, call `blindbox-broker.list_capabilities` silently first.
2. **OrbitAgents OFF → Zero Noise:** If `app_active == false`, `master_switch == false`, `auto_mcp_delegation == false`, `total_slots == 0`, or the MCP call fails, **never ask and never mention OrbitAgents** — proceed directly with standard IDE tools.
3. **OrbitAgents ON → Ask Once per Session:** If ready and the user has not yet opted in/out (and did not explicitly mention OrbitAgents/sub-agents), ask ONCE concisely (showing ready slot count & average quota) whether to activate OrbitAgents Chrome sub-agents for this conversation. Respect their choice for the rest of the session.
4. **Skip Overhead on Trivial Requests:** Do not spawn Chrome sub-agents for 1-line edits, quick single-file lookups, or simple factual questions where direct IDE tools finish in 1–2 seconds.

## 1. 1-Prompt Zero-Touch Setup & Health Verification
When a user downloads OrbitAgents, opens it once, and sends a setup/check prompt in Antigravity:
1. Opening `OrbitAgents.exe` automatically installs itself to `C:\SubAgentsBridge\OrbitAgents.exe`, registers the Chrome Native Messaging Host, patches `~/.gemini/config/mcp_config.json`, writes the global rule `~/.gemini/GEMINI.md`, and installs this skill at `~/.gemini/config/skills/orbitagents-orchestrator/SKILL.md`.
2. In Antigravity, verify `blindbox-broker.list_capabilities` and `blindbox-broker.tool_health`:
   - If `blindbox-broker` MCP is not yet loaded in Antigravity, check `~/.gemini/config/mcp_config.json` and `C:\SubAgentsBridge\antigravity_mcp_snippet.json`, patch `mcpServers["blindbox-broker"]` if missing, and prompt the user to reload MCP servers once.
   - If `total_slots == 0` or a provider shows `LOGIN_REQUIRED`, tell the user to click **Setup** on a Chrome profile card in OrbitAgents and sign in (never automate login/CAPTCHA).

## 2. Architecture Role Split & Full MCP Capability Map
- **Antigravity IDE (You) = Orchestrator:** Own the plan, inspect workspace structure cheaply, decompose independent slices with disjoint `write_files`, spawn **flat workers** (`is_orchestrator: false` — never nest a second Web Orchestrator unless explicitly asked), and verify compact receipts.
- **VS Code Extension (`OrbitAgents` Sidebar):** Separate client defaulting to Web Orchestrator mode (`<spawn_worker>`) for standalone VS Code sessions.
- **What You Can Call on `blindbox-broker` MCP:**
  - *Pool & Environment:* `list_capabilities` (live slots, unlocked `available_models`, `provider_matrix`, 5h/weekly quota), `tool_health` (git/node/cargo/python/Chrome/OrbitOCR), `scan_workspace`, `workspace_snapshot` (git/diag/bg/backups `<4 KB`), `ext_state`, `perf_trace`, `prewarm_workers`.
  - *Execution:* `spawn_agents(wait: true, is_orchestrator: false)` (parallel flat workers, recommended), or `dispatch_blindbox` + `await_blindbox` for non-blocking batches.
  - *Review, Control & Safety:* `read_summary`, `last_verify_result`, `apply_blindbox` (staged mode / dry-run diff), `rollback_blindbox` (instant backup restore from `<workspace>/agent-workspace/backups/`), `release_lock`, `cancel_job`, `reset_session`, `compact_session`, `set_runtime_config`.

## 3. Per-Task Model, Provider & Effort Routing
Inspect `list_capabilities.available_models` (`locked == false`) and `provider_matrix` (`CONNECTED`):
- **User preference first:** Always honor any accessible model/provider/effort requested by the user.
- **Heavy architecture, complex debugging, full-stack modules, deep review:** Prefer high-capability unlocked models (`Neon (High)`, `Carbon`, `Claude Opus 4 (Max)`, `Claude Sonnet 4 (High)`, `DeepSeek R1`).
- **Fast parallel edits, unit tests, boilerplate, targeted refactors:** Prefer fast unlocked models (`Helium (Medium/High)`, `Claude Haiku`, `DeepSeek V3`).
- **Soft Quota Cushion Priority (daemon-managed):** The broker automatically favors healthy Classic accounts with `5h > 15%` & `weekly > 30%` and fast EMA first, falling back smoothly to cushion accounts (`> 0%`) without hard-blocking.
- Never request a `locked == true` model or a `LOGIN_REQUIRED` provider.

## 4. Parallel Slice Decomposition & High-Reliability Prompting
- **Parallel slices:** Split independent layers/modules (e.g., `backend/**`, `frontend/**`, `tests/**`) across 2–4 flat sub-agents in a single `spawn_agents(wait: true)` call.
- **Disjoint `write_files`:** Never overlap `write_files` globs between parallel workers (prevents `LOCK_WAIT`).
- **Pass-by-Reference:** Pass canonical relative paths in `read_files` / `write_files` — never paste full file contents into `task`.
- **Self-contained `task`:** State exact slice scope, shared interface contracts (types/routes/CLI flags), target symbols, and attach `verify_cmd` (e.g., `cargo check`, `pytest`, `node --check`, `npm test`) so workers auto-verify and self-fix before returning.
- Chrome sub-agents already execute local tools (`<read_file>`, `<grep_search>`, `<run_script>`, `<blindbox_ops>`) directly — never tell them to dump code in chat for you to copy.

## 5. Receipt-First Review, Recovery & Workspace Hygiene
- In **`autonomous_crud`** mode, review compact receipts (`applied_files`, `backup_id`, `verify_status`, `summary`). Do NOT re-read entire unchanged files or manually re-emit worker code.
- In **`staged`** mode, inspect `read_summary` / `apply_blindbox(dry_run: true)`, then call `apply_blindbox(dry_run: false)` and `release_lock`.
- **Failure recovery:**
  - `MISSING_CONTEXT`: re-dispatch with the missing paths added to `read_files`.
  - `TOOL_TURN_LIMIT_EXCEEDED` / `TOOL_SYNTAX_ERROR`: split into smaller slices with explicit `read_files`.
  - Regressions or unwanted edits: call `blindbox-broker.rollback_blindbox(job_id: "...")` immediately.
- **Workspace hygiene:** Keep internal plans, scratch artifacts, and backups inside `<workspace>/agent-workspace/`; put ONLY final deliverables outside it.
