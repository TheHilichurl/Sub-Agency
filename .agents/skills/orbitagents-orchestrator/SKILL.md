---
name: orbitagents-orchestrator
description: >-
  Companion orchestration playbook for OrbitAgents (blindbox-broker MCP).
  Use when delegating multi-file coding, refactoring, debugging, code review, or
  parallel sub-agent tasks to connected Chrome worker slots via blindbox-broker.
---

<!-- ORBITAGENTS_MANAGED_SKILL -->
# OrbitAgents Orchestrator Playbook

Use this skill alongside the global `OrbitAgents` rule whenever `blindbox-broker.list_capabilities` reports `app_active == true`, `master_switch == true`, `auto_mcp_delegation == true`, and `total_slots > 0`.

## 1. Pre-Flight Pool Audit
1. Call `blindbox-broker.list_capabilities` once at task start.
2. Inspect:
   - `available_models`: unlocked (`locked == false`) models per provider (`gemini`, `claude`, `deepseek`) and their supported `efforts`.
   - `provider_matrix`: which providers are `CONNECTED` vs `LOGIN_REQUIRED` per Chrome profile.
   - `slots_info` / `quota_by_model`: remaining 5h & weekly quota percentages.
3. If the target repository is unfamiliar or large, call `blindbox-broker.scan_workspace` once (do not manually `list_dir` dozens of folders).

## 2. Per-Task Model, Provider & Effort Routing
You may choose any unlocked model/provider/effort on connected slots per agent in `spawn_agents` / `dispatch_blindbox`:
- **User-requested model/provider:** Always honor the exact accessible model/provider/effort requested by the user.
- **Complex architecture, multi-file debugging, deep review:** Prefer high-capability unlocked models (`Neon (High)`, `Carbon`, `Sonnet 5.5 (High)`, `Claude Opus 4 (Max)`, `DeepSeek R1`).
- **Fast parallel edits, focused refactors, discovery:** Prefer fast unlocked models (`Helium (Medium/High)`, `Haiku 5.5`, `DeepSeek V3`).
- Never request a `locked == true` model or a `LOGIN_REQUIRED` provider.

## 3. Parallel Decomposition & Disjoint Write Scopes
- Split independent modules/files across multiple agents in a single `spawn_agents` (`wait: true`) call so Chrome profiles execute in parallel (LRU Round-Robin, highest quota first).
- **Disjoint `write_files`:** Give each parallel agent non-overlapping `write_files` paths or globs (e.g., `["daemon/src/config/**"]` vs `["extension/src/**"]`) to eliminate `LOCK_WAIT` contention.
- **Pass-by-Reference:** Pass canonical relative paths in `read_files` / `write_files`. Never inline full source files into `task` prompts.
- **Verification:** Attach `verify_cmd` (e.g., `cargo check`, `npm --prefix extension run test`, `npx tsc --noEmit`) whenever the task edits compilable/testable code.

## 4. High-Reliability Worker Prompting
Each worker `task` string should be concise and concrete:
- Exact goal and acceptance criteria.
- Target files/symbols to inspect or modify.
- Expected verification command or test assertions.
- Note that workers already have full local XML tools (`<read_file>`, `<grep_search>`, `<run_cmd>`, `<blindbox_ops>`) — never tell them to "output code in chat for me to copy".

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
