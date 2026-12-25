# OrbitAgents

> **Language / Ngôn ngữ:** **English** · [Tiếng Việt](README.vi.md)

**Local-First Multi-Account Autonomous AI Agent & Quota Pool for VS Code and Antigravity IDE**

- **Website & Visual Setup Guide (GitHub Pages):** https://thehilichurl.github.io/Sub-Agency/
- **Direct Download (Windows x64 Portable `.exe`):** [OrbitAgents_v4.0.0.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v4.0.0.exe) (`11.31 MB` · `SHA-256: 77A18BD40AF7705440B72756B21EFF47EB45EA9328EE63E6BC589DD968002B88`)
- **Full Bundle (`App + Prebuilt OrbitOCR` via Git Clone):** `git clone https://github.com/TheHilichurl/Sub-Agency.git` — includes `dist/OrbitAgents_v4.0.0.exe` and unpacked `OCR/` (`OrbitOCR 1.0.0` + ONNX models), auto-synced on first launch!

![OrbitAgents Desktop Control Plane](docs/assets/desktop-app.png)

---

## What's New in `v4.0.0`

- **Zero-Failover Gemini 4 Execution Engine (`completionDetector.ts` + `netTap.ts` + `tabLifecycle.ts` + `domAdapter.ts` + `content/index.ts` + `broker/mod.rs`):** Eliminates false `STREAM_STALL` failovers across both Classic Angular (`processSession`) and Gemini 4 React/StyleX (`executeGraphqlStream`): balanced-bracket WebChannel multi-frame decoding + base64 protobuf `c_<hex>` extraction protects confirmed server-side turns from premature `classicAngularDroppedSubmit`/`deadZeroNetStream` kills; per-`reqId` `genReqBytes` accounting + `domQuiet >= 60s` guard prevents multi-XHR `executeGraphqlStream` stalls; 0-quota read-only `hNvQHb` conversation RPC recovery replaces empty SPA HTML fetches; `hardReloadTab()` uses real `chrome.tabs.reload()` on same-URL dirty tabs (fixing Chrome's `tabs.update` NO-OP); singleton `content.js` guards eliminate duplicate listener races; warm `Idle` Ping-Pong preference + `RecycleMode::NewChat` keeps WebChannels hot; `Auto → Neon/Helium` switching waits cleanly for Angular repaint; and genuine transient server errors retry in-place (`Regenerate`) up to `150s` before ever switching profiles.
- **Zero-False-Positive 4-Layer Gemini UI/Artifact Chip Filter & Canvas-Hijack Post-Stream `hNvQHb` Rescue (`domAdapter.ts` + `netTap.ts` + `completionDetector.ts` + `broker/mod.rs`):** Eliminates the classic Gemini 4/Classic `"SVG"` / `"Canvas"` / `"HTML"` preview-chip and EN/VI disclaimer (`"Gemini là một AI và có thể mắc sai sót."` / `"Gemini is AI and can make mistakes."`) false-completion regressions across all 4 extraction layers (Pass 1b `immersive-editor` Canvas extraction, anti-regression `lastObservedText` watermark guard, automatic post-stream 0-quota `hNvQHb` full-response recovery without double-unescaping Python/C escapes when Canvas collapses `<message-content>` mid-stream, `isPsJunkValue` ALL-CAPS filtering in `processSession`, and Rust degenerate-artifact fallback) while explicitly preserving legitimate short Q&A answers (`"0"`, `"404"`, `"OK"`, `"Yes"`, `"Có"`, `"true"`, and tagged `<blindbox_out>SVG</blindbox_out>`).
- **Context-Aware Broker Degenerate-Artifact Auto-Recovery Guard & Fresh Slot Badge (`broker/mod.rs`):** Detects when an active multi-step build/edit task (`tool_turns > 0` or pending `TASK PLAN` with `0` applied files) unexpectedly returns a degenerate UI-chip fragment (`"SVG"` with empty summary) and automatically recovers by rotating to a fresh idle Chrome slot carrying all saved tool checkpoints (never affecting casual Q&A), while keeping `executed_slot_label` synchronized with the latest Ping-Pong/failover slot instead of showing a stale Turn-0 profile.
- **Honest VS Code `TASK PLAN` Finalization & Compact, Polite Web Research (`vscode-extension/extension.js` + `crud/mod.rs`):** Fixes `clearLiveTimeline()` so untouched `pending` plan steps remain `○` instead of falsely turning green `✓` on early exit (while finalizing cleanly when `0` pending steps remain); strips `<script>`/`<style>`/`<noscript>`/`<svg>` bodies inside `<web_fetch>` (`~6 KB` compact text instead of `44 KB` HTML bloat); paces batched `<web_search>` calls by `850 ms` to avoid DuckDuckGo bursts; and falls back cleanly to Wikipedia's public MediaWiki Search API if DuckDuckGo rate-limits.
- **Anti-Amnesia Stateless Memory, Selective Skill Router, `NetTap v2.0.5` UTF-8 & 2-Layer Tool Deduplication (`broker/mod.rs` + `crud/mod.rs` + `netTap.ts` + `delimiter.ts` + `completionDetector.ts`):** Permanently pins `### Current Task Plan`, `### Progress Already Completed`, and compact `### Loaded Skills Reference` (`<= 3.5 KB`/skill) across Gemini Neon stateless fresh-chat turns and failovers, upgrades `compact_sliding_tool_checkpoints()` (`96 KB` budget) to compact older turns instead of evicting history, clears ghost read-dedup references when prior turns compact, pre-filters `[AVAILABLE SKILLS]` selectively by task intent (preventing shotgun loading of 4–6 unrelated skills), switches protobuf base64 decoding to clean UTF-8 `TextDecoder` strictly for `conversationCtx` (eliminating Vietnamese mojibake and prompt-echo loops), locks active-turn `netCid` against background `executeQuery`/`multi-watch` sidebar IDs, and deduplicates echoed `<blindbox_request>` tool calls at both Extension (`indexOf` matched pairs) and Rust Daemon layers.

## What's New in `v3.9.0`

- **Gemini 4 `executeGraphqlStream` Decoder, `containsFallbackForSignedInNudge` Detection & Zero-DOM Instant Bypass (`netTap.ts` + `zeroDomClient.ts` + `completionDetector.ts` + `tabLifecycle.ts`):** Added a balanced-brace `feedGraphqlStreamChunk()` decoder for Gemini 4's `executeGraphqlStream` wire format (tracking thoughts, final text, `turnFinished`, and `containsFallbackForSignedInNudge` / `containsFallback`), immediately bypassing legacy `StreamGenerate` (`0.0s` + 60-min cooldown) on Gemini 4 `boq_gemini-web-uiserver` accounts to eliminate 33s–70s 0-byte hangs, classifying localized EN/VI Google fallback nudges immediately as `UPSTREAM_ERROR` (`0ms`) instead of `FORMAT_ERROR`, fixing `isEmptyBackgroundRpc` start-frame drops, and guarding against unsent composer prompts (`inLen > 0`) + dirty bare-`/app` error tabs.
- **Stateless Fresh-Chat Tool Turns + Ping-Pong Slot Rotation for Gemini `Neon` (`broker/mod.rs` + `tabLifecycle.ts`):** Eliminated Gemini 4 `Neon`'s in-place Turn-1+ refusal loop by dispatching clean stateless fresh-chat turns (`instruction_turn_N.md`) carrying deduplicated tool checkpoints (raised to `36 KB` per turn / `64 KB` sliding window), automatically ping-pong rotating turns across connected idle Chrome profiles while hard-reloading the previous tab in the background (`RecycleMode::Reload`), forcing clean `/app` hard navigation on Neon chat reuse, resetting `upstream_error_count` & `failed_slots` on real tool progress, and prioritizing connected `Idle`/`Hibernated` slots before cold-launching dead `Offline` profiles (eliminating `3 × 18s = 54s` wake-timeout cascades).
- **2-Phase Same-Model Adaptive Effort, Antigravity-Grade Live Thinking/Progress UX, Pre-Finish Quality & Security Self-Audit Gate & KaTeX Pipe Repair (`broker/mod.rs` + `crud/mod.rs` + `domAdapter.ts` + `completionDetector.ts` + `vscode-extension/extension.js`):** Runs Turn 0 at `<SameModel> (Low)` for fast file/tool gathering across `Neon (High/Medium)` and `Helium (High/Medium)` before stepping straight up to the user's exact effort ceiling for deep reasoning and synthesis; eliminates Gemini 4 welcome-screen/Material-icon (`prompt_suggestion`/`attach_file`/`Chat`/`Task`) leaks into live previews across all 4 layers; upgrades VS Code's live execution panel with a Task Title banner, Adaptive Phase pill, live Thinking reasoning strip, structured per-turn `✓` progress headers, relative file paths, and smart script purpose descriptions (`Ran python · HTTP, anti-mock & security probes`); adds a zero-token Pre-Finish Quality & Security Self-Audit hook catching path traversal, unbounded file reads, shallow i18n, insufficient unit tests, and rubber-stamped skill inventories on build tasks; repairs KaTeX `\vert{}` PowerShell pipe corruption; and raises the inline tool-output spill threshold from `8 KB` to `28 KB`.

## What's New in `v3.8.0`

- **Hybrid Account Routing (`Sticky Session` · `Drain One-by-One` · `Round-Robin`) w/ Soft Quota Cushion Priority (`5h > 15%` & `weekly > 30%`), Clean Role Split (VS Code Default Web Orchestrator vs Antigravity Flat Sub-Agent Spawning), Anti-Burst Pacing, Universal Sub-Agent Authority & Anti-382KB-Truncation (`broker/mod.rs` + `broker/lifecycle.rs` + `bootstrap/mod.rs` + `mcp/mod.rs` + `crud/mod.rs` + `completionDetector.ts` + `domAdapter.ts` + `delimiter.ts` + `zeroDomClient.ts` + `native_ui.rs` + `vscode-extension/extension.js`):** Added 3 selectable account routing policies in both Desktop App & VS Code Settings backed by soft cushion priority (`5h > 15%` AND `weekly > 30%` preferred first across all modes, gracefully falling back to cushion reserves when no Tier-0 account remains — never hard-blocking), defaulted VS Code Extension to **Web Orchestrator** for clean multi-part context isolation while auto-syncing Antigravity's global Rule & Skill (`~/.gemini/GEMINI.md` & `orbitagents-orchestrator/SKILL.md`) so Antigravity acts as the Orchestrator spawning flat Chrome sub-agents (`is_orchestrator: false`), added Zero-DOM instant-`Idle` handoff + `35s` mid-stream stall self-heal, per-slot inter-turn pacing (`1.8–3.2s` + jitter) + same-IP `750ms` parallel launch stagger, **Universal Sub-Agent Authority** with explicit external `write_files` scope (`C:\temp\...`) and cascading parent cancel, nonce-anchored Gemini 4 React/StyleX Turn 2+ DOM extraction, strict mid-stream guard preventing `Fast Large-Response Rescue` or bare `</file_write>` from truncating massive `300KB+` `<blindbox_ops>` streams, rich auto-synthesized file/verify summaries, and automatic clearing of stale live-preview bubbles on failover.
- **Multi-Skill Folder Loader for OrbitAgents (`crud/mod.rs` + `mcp/mod.rs` + `desktop/native_ui.rs` + `vscode-extension/extension.js`):** Dedicated persistent skills folder (`<data_dir>\skills\`, e.g. `C:\SubAgentsBridge\skills\`) supporting unlimited custom skills side-by-side with the 7 built-in skills and workspace `.agents/skills/` (supports both `<skill-name>/SKILL.md` packages with `references/` and single drop-in `<skill-name>.md` files, up to 64 skills). Both the Desktop App (`Agent Skills` modal + `Open Skills Dir`) and VS Code Sidebar (`Agent Skills Folder` in Settings & `More` menu) display the exact folder path, **Open Folder** button, **Load / Reload Skills** button (instant hot-reload via private internal pipe RPC without touching Antigravity's MCP tool list), and clickable `/skill:<name>` list.
- **Smart Gemini 4 Transport Routing, Zero-Warmup Header Synthesis, `processSession` NetTap, Effort Integrity Guard & DeepSeek/Claude Auth Fixes (`tabLifecycle.ts` + `zeroDomClient.ts` + `broker/mod.rs` + `netTap.ts` + `completionDetector.ts` + `domAdapter.ts` + `background/index.ts`):** Verified exact live Gemini 4 `[arr[14], arr[15]]` mapping (`Auto [6,null]`, `Helium Low/Med/High [1,1]/[1,4]/[1,2]`, `Neon Low/Med/High [3,1]/[3,4]/[3,2]`), auto-repaired poisoned effort headers (`4_hydrogen_high` `[1,1]` → `[1,2]`), added Smart Transport Routing so `Auto`/`Helium Low`/`Helium Medium` stay on 0-RAM Zero-DOM (`3–7s`) while Gemini 4 deep-thinking tiers (`Helium High`, `Neon Low/Med/High`, `Carbon`) auto-route to the hidden `processSession` Chrome Tab (eliminating 60–180s legacy `StreamGenerate` stalls), enabled persistent `geminiweb-pa.clients6.google.com/v1/processSession` WebChannel tracking in `netTap.ts`, stripped stray `googleusercontent.com/lmdx_content/...` widget links, fixed versioned Claude model ID collisions (`Sonnet 5.5` vs `Sonnet 5.6`), and fixed DeepSeek Bearer-token session probing (`localStorage.userToken`).

## What's New in `v3.7.7`

- **External Absolute-Path Diff Stats, Clean Display & Rollback (`crud/mod.rs` + `vscode-extension/extension.js`):** Decodes internal `_abs/<Drive>/...` keys back to real `C:/...` paths across `applied_files`, `inspect_backup_diffs`, `rollback_backup`, `rollback_single_file`, VS Code `collectChangeStats`, `Review All` native diffs, and auto-heals legacy saved chat history cards (fixing `_abs/C/... +0 -0` cards to display real paths and accurate `+added -removed` line counts).
- **`SET_MODEL` vs `EXECUTE_JOB` Race Lock, BOM-Safe Header Loader, Clean Playbook Intent & Zero-DOM X-Ray (`content/index.ts` + `background/index.ts` + `broker/mod.rs` + `zeroDomClient.ts` + `completionDetector.ts`):** Prevents concurrent background `SET_MODEL` syncs from flipping a busy `Neon` tab back to `Heli` before submission, strips UTF-8 BOM when loading `learned_model_headers.json`, purges cached Unicode upsell buttons (`Nâng cấp`, `Để sau`), stops injecting 4-phase engineering playbooks into short chat prompts (and stops `"neon"` from triggering UI-redesign rules), replays buffered NetTap events on subscribe, and logs wire-level `[ZD]` X-Ray telemetry to `bridge.jsonl`.

## What's New in `v3.7.6`

- **Antigravity-Style Unlimited Wall-Clock Wait (`timeout_sec = 0`) & Live Thinking Pulses (`broker` + `mcp` + `vscode-extension` + `completionDetector.ts`):** Removed the rigid `900s` (15-minute) wall-clock auto-cancellation in VS Code Chat and `await_blindbox`/`spawn_agents` (`timeout_sec = 0` waits passively until terminal completion or user Stop), bumped `job_timeout_sec` to `900s`, added 10-second live `Thinking… (Xs)` pulses on hidden Chrome tabs + read-only 0-quota SSR `/app/<cid>` rescue, and raised deep-thinking Chrome-Tab allowances (`420s` quiet / `600s` total).
- **StreamGenerate-Only Header Learning, Pink-Elephant Turn-1 Fix & Upsell Filter (`netTap.ts` + `zeroDomClient.ts` + `broker` + `domAdapter.ts`):** Restricted Zero-DOM model header capture strictly to `StreamGenerate`/`GenerateContent` and blocked null-effort `[3, null]` background RPCs from clobbering explicit-effort headers (`4_neon_high` `[3, 2]`), removed the negative `"0 tool turns remaining"` phrase that caused Turn-1 premature stops (expanding Vietnamese/English premature-stop auto-continue patterns), and filtered `"Nâng cấp"` / `"Để sau"` upsell buttons out of the Gemini model menu.

## What's New in `v3.7.3`

- **4-Layer Web Markdown Corruption Immunity (`delimiter.ts` + `domAdapter.ts` + `crud/mod.rs`):** Mandates 4-backtick ```` ```xml ```` code fences around `<blindbox_ops>` / `<blindbox_request>` so Claude, DeepSeek, and Gemini Chrome-Tab Markdown renderers preserve Python `__dunders__`, double backslashes `\\`, 4-space indentation, and nested ` ``` ` blocks verbatim; adds an open-CRUD-tag guard in `extractResponsePreservingCode` (never injects stray ` ``` ` fences inside `<file_write>` and restores indented methods & dunders even if unfenced) plus a Rust `crud` safety net for `.py` files.

## What's New in `v3.7.2`

- **Deep-Thinking Zero-DOM Stability & Prompt Hygiene (`zeroDomClient.ts` + `tabLifecycle.ts` + `completionDetector.ts` + `delimiter.ts`):** Removed the premature 75s keepalive cutoff so `Neon (High)` can think past Google's 60s `[{"37":[0]}]` heartbeat (`timeoutMs=300s`, `firstByteCapMs=150s`, `thinkingLimitMs=240s`), recognized Vietnamese/English transient server errors (preventing `FORMAT_ERROR` & live-preview leaks), eliminated prompt-injection trigger phrasing from system wrappers, and stopped slow 210s tab fallbacks after repeated Zero-DOM transient errors on the same account.

## What's New in `v3.7.0`

- **Antigravity-Style Unlimited Tool Turns (`∞`) + Smart Loop Breaker + In-Job Sliding Compaction (`config` + `broker` + `native_ui.rs`):** Default `max_worker_tool_turns = 0` (`Unlimited ∞`) removes artificial 12-turn countdown cutoffs and premature `"0 tool turns remaining"` hallucinations. Protected by a progress-aware Smart Loop Breaker (warns at 3 repeated zero-progress turns, triggers graceful synthesis handoff at 5) and sliding checkpoint compaction (keeps last 4 turns in full detail, compresses older turns to 1-line summaries), with a `Tool Turns Limit` selector in Desktop App settings.
- **Root-Cause Zero-DOM Failover & Transient Error Fix (`zeroDomClient.ts` + `tabLifecycle.ts` + `completionDetector.ts` + `broker`):** Added a Per-Request Dynamic Gemini Header Sanitizer (strips leaked `conversationId` at index `4`, generates a fresh UUIDv4 at index `16` per request, syncs live build label at index `17`, and enforces model-family integrity so Helium/Neon headers never cross-contaminate), blocked `"I encountered an error doing what you asked"` from leaking into live previews, added early 60s keepalive-only stall detection + Zero-DOM Fast Self-Heal before opening fallback tabs, and bumped failure cooldown to `120s`.

## What's New in `v3.6.8`

- **Clean Short Model Name in Desktop App (`native_ui.rs`):** Trimmed verbose `[Provider] description • ` prefixes from the Active AI Model ComboBox (`.truncate()` + clean model name only), completely eliminating left-panel horizontal overflow and right-column clipping.
- **Retired Broken Gemini `Task (Remote)` Mode & Fixed Tab Progress (`native_ui.rs` + `extension.js` + `tabLifecycle.ts`):** Removed the slow remote-VM `Task (Remote)` toggle (which disabled Zero-DOM and stalled 100s+ on `executeGraphqlStream`), and emitted `Thinking (...)` progress before `EXECUTE_JOB` so VS Code never freezes on `"Loading Google Gemini page..."`.
- **Stateless Multi-Turn Stale-DOM Fix & Thin-Planner Orchestrator (`broker/mod.rs` + `delimiter.ts`):** Disabled stale DOM thread continuation (`is_continuation`) when `stateless_turn_mode` is ON so rapid follow-ups in the same session never read the previous turn's DOM bubble, and enforced strict Thin-Planner Orchestrator delegation (plan once → parallel fast workers execute → verify final result only).

## What's New in `v3.6.1`

- **Desktop App Layout Overflow Fix (`native_ui.rs`):** Bounded all 4 dashboard cards (`set_max_size`), added explicit `max_height` scrolling to `CONTROLS & MODEL` and `BRIDGE SETUP` so bottom buttons never clip, and reserved scrollbar width in the 2-column `CHROME ACCOUNTS` grid so right-edge cards and `—`/`□`/`×` controls always fit cleanly.
- **VS Code Copilot Chat Secondary Side Bar Docking (`extension.js`):** Auto-docks `OrbitAgents` into VS Code's right-side Copilot Chat panel (`workbench.panel.chat`) and focuses the docked view on `Ctrl+Alt+O` / Status Bar click instead of spawning accidental `#2` editor panels.
- **Eliminated Passive-Probe Failover Storms (`broker` + `zeroDomClient` + `delimiter`):** Stopped `refresh_all_quotas` from probing `Busy` slots mid-job, replaced aggressive `10s`/`30s` polling with `60s–600s` (`300s` default), cleaned default prompt phrasing to avoid Gemini transient error triggers, suppressed raw `"I encountered an error doing what you asked"` stream flashes, and auto-evicted stale headers + refreshed `SNlM0e` tokens on transient errors.

## What's New in `v3.6.0`

- **Long-Term Context Window Continuity & Action Ledger (`Daemon` + `VS Code`):**
  - Fixed the 20× history char budget under-allocation (`45%` of token budget, `48 KB–240 KB` across Claude/DeepSeek/Gemini, up to 60 rolling turns), stopped dropping `[COMPACTED SESSION CONTEXT]` (`pending_handoff`) when VS Code sends `[STATELESS CONVERSATION HISTORY]`, fixed quadratic `est_chars` inflation to linear $O(N)$ turn deltas, added a persistent `[SESSION ACTION LEDGER]` tracking edited files & verification status across turns, and retained the last 8 turns verbatim during auto-compaction.
- **Pro Windows Terminal, Interactive `bg_*`, Process/Port/Window Control & PC Refusal Immunity (`Daemon` + `Extension`):**
  - Upgraded `<run_cmd>` with automatic PowerShell 5.1 `&&` chain translation (`translate_ps51_chain`), forced UTF-8 encoding (`chcp 65001`), `stdin(null)` hang prevention, full child process-tree kill on timeout, `shell="powershell|cmd|pwsh"`, external `cwd`, and larger `(2500, 5500)` error-preserving output budgets.
  - Added `<bg_input>`, `<bg_signal>`, tree-aware `<bg_status>` (summing descendant RAM + listening ports), `<process_inspect>`, `<process_kill>` (graceful close + tree kill with IDE/system self-protection), `<port_list>`, `<window_control>`, and expanded multi-turn PC/OS/terminal anti-refusal nudging (up to 2 nudges).
- **Embedded Built-in Skills Pack, `/create-skill`, Rule `globs` & Conversation Manager Pro:**
  - Embedded **7 Built-in Skills** directly in the binary (`skill-creator`, `systematic-debugger`, `code-reviewer`, `refactor-architect`, `ui-craftsman`, `windows-ops`, `security-auditor`), added `<create_skill>`, `references/` loading on `<read_skill>`, `/create-skill` + `/skill:<name>` autocomplete, YAML `globs:` triggers for `.agents/rules/*.md`, cross-session `<list_conversations>`/`<read_conversation>`, History Drawer Search / Pin / Rename / Archive, and **Two-Phase Plan → Execute** handoff (`Proceed ✓` delegates to fast `worker_model`, default `Helium`).

## What's New in `v3.5.0`

- **DOM `"Hoàn thành"` / UI Status-Chrome Capture Fix (`Extension MV3`):**
  - Exported `isUiStatusChromeText` in `domAdapter.ts` to filter standalone Vietnamese/English UI status chips (`Hoàn thành`, `Completed`, `Done`, `Thinking`, `Đang suy nghĩ`, `Show thinking`, `Thought for Ns`), prioritized nonce-matched turns before un-nonced DOM nodes, and blocked `completionDetector.ts` 4s plain-text rescue from ever resolving status chips as final output.
- **Multi-Turn Refusal Immunity, XML Host Bridge System Prompt & History Sanitizer (`Extension` + `Daemon`):**
  - Rewrote `buildWorkerPrompt` with an explicit **XML Host Bridge Execution Model** + Antigravity execution discipline so models never hallucinate missing filesystem/IDE permissions after running tools. Extended `Anti-Refusal Auto-Nudge` across multi-turn jobs (`!meta.refusal_nudged && meta.tool_turns < max_worker_turns`), expanded VN/EN refusal detection, and sanitized prior erroneous assistant refusals in both daemon `SessionContextState` and VS Code `_buildRecentConversationBlock` to prevent context poisoning.
- **Antigravity Lean Global Rule + Auto-Provisioned Companion Skill (`orbitagents-orchestrator`):**
  - Paired the lean global `~/.gemini/GEMINI.md` rule with an auto-provisioned companion Skill (`~/.gemini/config/skills/orbitagents-orchestrator/SKILL.md` + workspace `.agents/skills/orbitagents-orchestrator/SKILL.md`) covering pre-flight pool audit, per-task model/provider/effort routing, disjoint parallel `write_files`, receipt-first review, and rollback recovery.
- **VS Code Antigravity Architecture & Single-Pass Syntax Highlighter Fix (`Daemon` + `VS Code Extension`):**
  - Adopted Antigravity's hierarchical rules (`GEMINI.md` + `.agents/rules/*.md`), progressive-disclosure skill discovery (`<read_skill name="..." />`), `/compact`, and `/skill:<name>` slash commands in VS Code; replaced the multi-pass regex `highlightCode` with a single-pass language-aware tokenizer (fixing corrupted CLI flags like `npm class="tok-cmt">—prefix`).

## What's New in `v3.4.1`

- **Durable Stateless Conversation Continuity Across Reloads & Restarts (`VS Code` + `Local Daemon`):**
  - Fixed the dead-code disk-hydration ordering in `Broker::dispatch_blindbox_specs` so persisted `<session_key>.context.json` history always loads BEFORE `.or_default()`, added non-destructive `release_session_pin` (`preserve_context: true`) on panel close/reload/New Chat/Stop so only explicit `Undo` wipes disk context, fixed `vscode-extension/extension.js` `handleUserPrompt` to carry `[STATELESS CONVERSATION HISTORY]` across ALL turns without duplicate injection, pruned heavy `[REPO SYMBOL MAP]` on casual chat follow-ups (`"chào bạn bạn xem được lịch sử chat chưa"`), and deduplicated live Claude models (`Sonnet 5.5` / `Haiku 5.5`) while stripping cross-family alias leakage.
- **Flexible Per-Task Accessible Model, Provider & Effort Control (`User` / `Antigravity MCP` / `Lead Orchestrator`):**
  - Added full `provider`, `model` / `model_override`, and `effort` selection across `spawn_agents`, `dispatch_blindbox`, and `<spawn_worker>`, removed the `cap_subworker_model` ceiling so any authenticated unlocked model (`Helium`, `Neon`, `Carbon`, `Claude Sonnet 5.5/Opus/Haiku`, `DeepSeek R1/V3`) can be targeted per task over `manual_slot_models` and `smart_effort_routing`, and enforced live pool validation (`resolve_and_validate_task_model`) rejecting locked models or unauthenticated providers with unlocked alternatives.
- **Resilient Tool-Turn Budget, Syntax Loop Guard, Auto-Compact Separation & Zero-DOM Follow-up Sync (`PLAN_01`–`PLAN_05`):**
  - Preserved `max_worker_tool_turns = 12` default with safe `ORBIT_MAX_WORKER_TOOL_TURNS` / `BLINDBOX_MAX_WORKER_TOOL_TURNS` env overrides & validation (`>= 1`); removed the aggressive Turn-3 discovery tool ban (`Do NOT call any more`) in favor of constructive budget checkpoints + 1 graceful synthesis/handoff turn before `TOOL_TURN_LIMIT_EXCEEDED`; added consecutive `<blindbox_request>` syntax guard (`TOOL_SYNTAX_ERROR` after 2 repair attempts without 3x retry burn); reserved turns for self-audit/recovery nudges; decoupled token-based `AUTO_COMPACT_PERCENT` (`88.0%`) from `AUTO_COMPACT_MAX_TURNS` (`24`) while preserving `pinned_sessions` when sibling session jobs are active/waiting; and prevented `turn_index === 1` in `TabLifecycleController.sendFollowupPrompt` from hijacking Chrome-tab conversations or aborting Zero-DOM fallback (`fallbackToTab`) when `workerTabId === null`.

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

## Core Architecture & Features (`v2.0.0` – `v4.0.0`)

- **Single Portable `.exe` (`11.31 MB`, `WINDOWS_GUI`):** Embeds the Rust Local Daemon + egui Desktop UI, Unpacked Chrome Extension MV3 (strictly Zero-CDP via Chrome Native Messaging), and VS Code Sidebar Extension — zero Python or Node runtime required for end users.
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

1. **Standalone Download:** Download **[OrbitAgents_v4.0.0.exe](https://github.com/TheHilichurl/Sub-Agency/raw/main/dist/OrbitAgents_v4.0.0.exe)** — **or** clone the repo (`git clone https://github.com/TheHilichurl/Sub-Agency.git`) to get both `dist\OrbitAgents_v4.0.0.exe` and the ready-to-use local `OCR\` runtime (`OrbitOCR 1.0.0` + PP-OCRv6 / ZaloRec models).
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

# 1. Run all Rust unit & integration tests (71 unit tests + 38 integration tests)
cargo test --manifest-path daemon\Cargo.toml --lib

# 2. Verify VS Code Webview DOM + Node Host suite (20 assertions)
node scripts\test_webview_dom.mjs

# 3. Typecheck, bundle & test Extension MV3 (120 tests) + compile dist\OrbitAgents_v4.0.0.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_single_exe.ps1
```

> `scripts\build_single_exe.ps1` automatically runs `npm ci` inside `extension/` on a fresh clone, typechecks & tests the MV3 extension (`118` tests), verifies VS Code extension + inline webview syntax, compiles the release GUI binary (`WINDOWS_GUI`), embeds icons + both extensions, and outputs `dist\OrbitAgents_v4.0.0.exe`.

---

## Project Structure

```text
Sub-Agency/
├── dist/                 # Ready-to-run portable executable (OrbitAgents_v4.0.0.exe)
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
