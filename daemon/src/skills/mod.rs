//! Embedded Built-in Skills Pack for OrbitAgents (v3.6.0+).
//! Always available on any machine (even without Antigravity IDE installed),
//! while Workspace (`.agents/skills/`) and Global (`~/.gemini/config/skills/`)
//! skills take higher priority and can override any built-in skill by name.

#[derive(Debug, Clone, Copy)]
pub struct BuiltinSkill {
    pub name: &'static str,
    pub description: &'static str,
    pub body: &'static str,
}

pub const BUILTIN_SKILLS: &[BuiltinSkill] = &[
    BuiltinSkill {
        name: "skill-creator",
        description: "Author reusable Antigravity/OrbitAgents SKILL.md packages with clean YAML frontmatter, step-by-step playbooks, and <create_skill>.",
        body: r#"# Skill Creator Playbook

Use this skill when the user asks to create, refine, or package a reusable agent skill (e.g. `/create-skill <topic>`).

## 1. Design Principles
- **Single responsibility:** One clear domain/workflow per skill (e.g. `lua-game-debugger`, `nextjs-perf-audit`, `windows-ops`).
- **Progressive disclosure:** Keep `description` crisp (1–2 sentences) so the agent knows *when* to load it; put detailed procedures in `SKILL.md` and optional large checklists in `references/`.
- **Actionable, not generic:** Include concrete commands, file paths, invariants, edge cases, and verification steps.

## 2. Format & Creation
Call `<create_skill>` inside `<blindbox_request>`:
```xml
<create_skill name="my-skill-slug" description="When to use this skill and what it does." scope="workspace">
# My Skill Title

## When to Use
...

## Workflow
1. ...
2. ...

## Verification
- ...
</create_skill>
```
- Use `scope="workspace"` for project-specific skills (`.agents/skills/<name>/SKILL.md`) or `scope="global"` for cross-project skills (`~/.gemini/config/skills/<name>/SKILL.md`).
- Confirm the created file path and tell the user they can invoke it anytime with `/skill:<name>`.
"#,
    },
    BuiltinSkill {
        name: "systematic-debugger",
        description: "Evidence-led root-cause debugging workflow: reproduce, inspect logs/stack/DAP, isolate minimal fix, and add a regression test.",
        body: r#"# Systematic Debugger Playbook

## Workflow
1. **Reproduce First:** Run the failing test/command via `<run_cmd>` or `<run_tests>` and capture the exact error message, exit code, and stack trace.
2. **Gather Evidence (Batch Reads):** Use `<grep_search>`, `<read_file ranges="..." />`, `<get_diagnostics />`, or `<debug_start>` (DAP) to inspect the exact failing path. Never guess from filenames alone.
3. **Form & Test Hypotheses:** Identify the root cause (not just the symptom). Check boundary conditions, async races, encoding/quoting, stale caches, and state transitions.
4. **Minimal Surgical Fix:** Apply the smallest clean edit via `<file_patch>` or `<replace_lines>` inside `<blindbox_ops>`.
5. **Verify & Prevent Regression:** Re-run the exact failing command + broader test suite, and add a focused regression test covering the bug.
"#,
    },
    BuiltinSkill {
        name: "code-reviewer",
        description: "High-signal code & diff review focused on correctness, concurrency, security, performance, and missing edge cases.",
        body: r#"# Code Reviewer Playbook

## Workflow
1. **Inspect Scope:** Run `<git_status />` and `<git_diff />` (or read target files) to understand the exact change set.
2. **Audit Checklist (Highest Signal First):**
   - **Correctness & Edge Cases:** Off-by-one, null/empty inputs, error propagation, partial failures, rollback safety.
   - **Concurrency & State:** Race conditions, lock ordering/deadlocks, stale caches, resource leaks.
   - **Security:** Path traversal, command/SQL/XSS injection, secret leaks, unsafe process kills.
   - **Performance:** O(N^2) loops, unbounded memory growth, redundant I/O or UI re-renders.
   - **Tests:** Are new behaviors and failure paths actually covered?
3. **Report Format:** Group findings by severity (`Critical`, `Warning`, `Suggestion`) with exact file paths, line numbers, concrete impact, and a minimal fix.
"#,
    },
    BuiltinSkill {
        name: "refactor-architect",
        description: "Safe multi-file refactoring and architecture evolution with invariant checks, disjoint parallel slices, and zero behavior regressions.",
        body: r#"# Refactor Architect Playbook

## Workflow
1. **Map Dependencies:** Use `<symbol_search>`, `<lsp_references>`, and `<grep_search>` to find every caller, test, and config referencing the target module.
2. **Define Invariants:** List what must NOT break (public APIs, wire schemas, file formats, CLI flags, performance bounds).
3. **Plan Disjoint Slices:** When working in Orchestrator mode with available sub-workers, split independent modules into parallel `<spawn_worker>` slices with non-overlapping `write_files`.
4. **Execute & Verify Incrementally:** Apply edits cleanly, run `<syntax_check>`, compiler/typecheck, and full tests after each slice. Never leave half-migrated dead code.
"#,
    },
    BuiltinSkill {
        name: "ui-craftsman",
        description: "Frontend & desktop UI/UX polish: visual hierarchy, responsive layout, clean CSS/SVG, zero flicker/jank, and accessibility.",
        body: r#"# UI Craftsman Playbook

## Principles
- **Clarity & Hierarchy:** Strong contrast, consistent spacing scale, clear primary vs secondary actions, compact density without clutter.
- **Zero-Jank Rendering:** Avoid layout thrashing, redundant DOM rebuilds, or blocking main-thread work; prefer CSS transitions and single-pass DOM updates.
- **Theme Harmony:** Respect the active theme variables (dark/light/VS Code CSS variables) — never hardcode clashing colors.
- **Verify Visually:** Check syntax/DOM tests (`node scripts/test_webview_dom.mjs` or build) and ensure keyboard navigation + tooltips work cleanly.
"#,
    },
    BuiltinSkill {
        name: "windows-ops",
        description: "Windows terminal, PowerShell 5.1, background servers, process/port/window management, and OCR-first PC automation playbook.",
        body: r#"# Windows Ops & PC Control Playbook

## Core Tools
- **Terminal (`<run_cmd>`):** Runs directly on the user's Windows machine with UTF-8 output and automatic `&&` translation for PowerShell 5.1. Use `shell="cmd"` if a command specifically requires `cmd.exe`, and `cwd="..."` when targeting a folder.
- **Background Servers (`<bg_start>`, `<bg_input>`, `<bg_status>`, `<bg_wait>`, `<bg_logs>`, `<bg_signal>`, `<bg_stop>`):** Use for dev servers, watchers, or interactive CLI sessions. `<bg_status>` inspects the full child process tree (RAM + listening TCP ports).
- **Process & Port Control:**
  - `<process_list filter="..." />` — list processes with PID, RAM, CPU, Window Title, listening ports, and command line.
  - `<process_inspect pid="1234" />` — full details of a PID (path, args, parent/children, ports, window).
  - `<port_list port="3000" />` — find which PID/command is listening on a TCP port.
  - `<process_kill pid="1234" force="false" tree="true" />` — graceful close first (`force="false"`) or force tree kill (`force="true"`). Protected system/IDE processes are automatically safeguarded.
- **Windows & GUI:**
  - `<window_control action="list|focus|minimize|maximize|restore|close|move" window="..." />`
  - `<open_app target="notepad|chrome|calc|..." args="" />`
  - `<read_screen mode="ocr" format="blocks" find="..." />` (OCR-first, 0 image tokens) + `<ui_tree window="..." />` + `<gui_action action="click|type|hotkey|scroll" ... />` (Vietnamese Unicode typing supported automatically).

## Best Practices
- Always inspect with `<process_list>` / `<port_list>` / `<window_control action="list" />` before killing or clicking.
- Prefer graceful close (`force="false"`) before force kill (`force="true"`).
- Reply in 1–3 crisp sentences confirming the verified result.
"#,
    },
    BuiltinSkill {
        name: "security-auditor",
        description: "Security audit for local tools, web extensions, and apps: secret redaction, path traversal, command injection, and privilege boundaries.",
        body: r#"# Security Auditor Playbook

## Checklist
1. **Path Boundaries:** Verify all file reads/writes canonicalize paths and block `..`, `.git`, `.env`, private keys, and sensitive OS paths.
2. **Command & Shell Safety:** Check quoting, argument injection, dangerous destructive commands, and self-PID/IDE protection on kill operations.
3. **Secret Hygiene:** Ensure tokens, cookies, API keys, and webhooks are redacted from logs, prompts, and persisted session files.
4. **Trust Boundaries:** Keep web-worker content scripts in `ISOLATED` world, validate nonces/job IDs, and never store plaintext user credentials.
"#,
    },
];
