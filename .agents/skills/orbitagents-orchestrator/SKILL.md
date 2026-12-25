---
name: orbitagents-orchestrator
description: >-
  Companion playbook for Antigravity IDE using OrbitAgents (blindbox-broker MCP).
  Antigravity acts as the Orchestrator and spawns focused Chrome worker sub-agents
  in parallel for multi-file coding, refactoring, debugging, and code review.
---

<!-- ORBITAGENTS_MANAGED_SKILL -->
# OrbitAgents Sub-Agent Spawning Playbook (Antigravity IDE)

Use this skill alongside the global `OrbitAgents` rule whenever `blindbox-broker.list_capabilities` reports `app_active == true`, `master_switch == true`, `auto_mcp_delegation == true`, and `total_slots > 0`.

## 0. Architecture Role Split
- **Antigravity IDE (You):** You ARE the Orchestrator. You plan once, split work into clean independent slices, spawn flat Chrome worker sub-agents via `blindbox-broker.spawn_agents` (`is_orchestrator: false` — never nest a second Web Orchestrator inside a worker unless explicitly asked), and verify compact receipts. This keeps Antigravity's main context clean and avoids slow nested delegation.
- **VS Code Extension (`OrbitAgents` Sidebar):** Separate client that defaults to **Web Orchestrator** mode on Chrome web tabs so standalone VS Code users get automatic task splitting and clean rolling context.

## 1. Pre-Flight Pool Audit
1. Call `blindbox-broker.list_capabilities` once at task start.
2. Inspect:
   - `available_models`: unlocked (`locked == false`) models per provider (`gemini`, `claude`, `deepseek`) and their supported `efforts`.
   - `provider_matrix`: which providers are `CONNECTED` vs `LOGIN_REQUIRED` per Chrome profile.
   - `slots_info` / `quota_by_model`: remaining 5h & weekly quota percentages.
   - **Soft Quota Cushion Priority (handled automatically by the daemon):** Across `Sticky Session` (default), `Drain One-by-One`, and `Round-Robin`, the broker prioritizes healthy accounts with **`5h > 15%` AND `weekly > 30%`** first, and softly falls back to cushion accounts (`> 0%`) only when no Tier-0 account remains — never hard-blocking.
3. If the target repository is unfamiliar or large, call `blindbox-broker.scan_workspace` once (do not manually `list_dir` dozens of folders).

## 2. Per-Task Model, Provider & Effort Routing
You may choose any unlocked model/provider/effort on connected slots per sub-agent in `spawn_agents` / `dispatch_blindbox`:
- **User-requested model/provider:** Always honor the exact accessible model/provider/effort requested by the user.
- **Complex architecture, multi-file debugging, deep review:** Prefer high-capability unlocked models (`Neon (High)`, `Carbon`, `Sonnet 5.6 (High)`, `Claude Opus 4 (Max)`, `DeepSeek R1`).
- **Fast parallel edits, focused refactors, tests, discovery:** Prefer fast unlocked models (`Helium (Medium/High)`, `Haiku 5.5`, `DeepSeek V3`).
- Never request a `locked == true` model or a `LOGIN_REQUIRED` provider.

## 3. Parallel Slice Decomposition & Disjoint Write Scopes
- Split independent modules/files across multiple flat sub-agents (`is_orchestrator: false`) in a single `spawn_agents` (`wait: true`) call so Chrome profiles execute in parallel with anti-burst pacing.
- **Disjoint `write_files`:** Give each parallel sub-agent non-overlapping `write_files` paths or globs (e.g., `["daemon/src/config/**"]` vs `["extension/src/**"]`) to eliminate `LOCK_WAIT` contention.
- **Pass-by-Reference:** Pass canonical relative paths in `read_files` / `write_files`. Never inline full source files into `task` prompts.
- **Verification:** Attach `verify_cmd` (e.g., `cargo check`, `npm --prefix extension run test`, `npx tsc --noEmit`) whenever the sub-agent edits compilable/testable code.

## 4. High-Reliability Sub-Agent Prompting
Each sub-agent `task` string should be concise, self-contained, and concrete:
- Exact slice goal, shared interface contracts (paths/signatures/routes), and acceptance criteria.
- Target files/symbols to inspect or modify.
- Expected verification command or test assertions.
- Note that Chrome sub-agents already have full local XML tools (`<read_file>`, `<grep_search>`, `<run_cmd>`, `<blindbox_ops>`) — never tell them to "output code in chat for me to copy".

## 5. Receipt-First Review & Failure Recovery
- In `autonomous_crud` mode, inspect compact receipts (`applied_files`, `backup_id`, `verify_status`, `summary`). Do NOT re-read entire unchanged files or re-write worker edits manually.
- In `staged` mode, review `read_summary` / `apply_blindbox(dry_run: true)`, then call `apply_blindbox(dry_run: false)` and `release_lock`.
- **Error recovery:**
  - `MISSING_CONTEXT`: re-dispatch with the missing relative paths added to `read_files`.
  - `TOOL_TURN_LIMIT_EXCEEDED` / `TOOL_SYNTAX_ERROR`: split the task into smaller, focused parallel slices with explicit `read_files`.
  - Unwanted or broken edits: call `blindbox-broker.rollback_blindbox` with the job's `job_id` to restore pre-write backups from `<workspace>/agent-workspace/backups/`.

## 6. Workspace Hygiene
- Store internal plans, scratch artifacts, and backups inside `<workspace>/agent-workspace/`.
- Place ONLY final user-facing deliverables outside `agent-workspace/`.
