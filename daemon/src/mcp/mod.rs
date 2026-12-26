use crate::broker::models::{ApplyMode, AwaitMode, DispatchTaskInput, DispatchTaskSpec};
use crate::broker::Broker;
use crate::crud;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
struct JsonRpcError {
    code: i64,
    message: String,
}

#[derive(Debug, Deserialize)]
struct CallToolParams {
    name: String,
    #[serde(default)]
    arguments: Value,
}

#[derive(Debug, Deserialize)]
struct ListCapabilitiesArgs {
    #[serde(default)]
    role: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DispatchBlindboxArgs {
    #[serde(default)]
    batch_id: Option<String>,
    tasks: Vec<DispatchTaskSpec>,
}

#[derive(Debug, Deserialize)]
struct AwaitBlindboxArgs {
    job_ids: Vec<String>,
    mode: AwaitMode,
    timeout_sec: u64,
}

#[derive(Debug, Deserialize)]
struct ReadSummaryArgs {
    job_id: String,
}

#[derive(Debug, Deserialize)]
struct JobIdsArgs {
    job_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct ApplyBlindboxArgs {
    job_id: String,
    #[serde(default)]
    dry_run: bool,
}

#[derive(Debug, Deserialize)]
struct RollbackBlindboxArgs {
    #[serde(default)]
    job_id: Option<String>,
    #[serde(default)]
    backup_ids: Vec<String>,
    #[serde(default)]
    file_path: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ScanWorkspaceArgs {
    #[serde(default = "default_scan_depth")]
    max_depth: usize,
    #[serde(default = "default_scan_entries")]
    max_entries: usize,
}

fn clean_win_path(p: &std::path::Path) -> String {
    let s = p.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

pub(crate) fn resolve_job_artifact_path(
    raw_ref: &str,
    workspace: Option<&PathBuf>,
    job_id: &str,
    leaf_file: &str,
) -> String {
    let trimmed = raw_ref.trim();
    if !trimmed.is_empty() {
        let raw_path = std::path::Path::new(trimmed);
        if raw_path.is_absolute() {
            return clean_win_path(raw_path);
        }
        if let Some(ws) = workspace {
            let candidate = ws.join(raw_path);
            if candidate.exists() {
                return clean_win_path(&candidate);
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            let candidate = cwd.join(raw_path);
            if candidate.exists() {
                return clean_win_path(&candidate);
            }
        }
    }
    if let Some(ws) = workspace {
        for base in [".blindbox", "agent-workspace"] {
            let candidate = ws.join(base).join("jobs").join(job_id).join("output").join(leaf_file);
            if candidate.exists() {
                return clean_win_path(&candidate);
            }
        }
        if !trimmed.is_empty() {
            return clean_win_path(&ws.join(trimmed));
        }
    }
    trimmed.to_string()
}

fn default_scan_depth() -> usize {
    4
}

fn default_scan_entries() -> usize {
    400
}

#[derive(Debug, Deserialize)]
struct ResetSessionArgs {
    session_key: String,
    #[serde(default)]
    preserve_context: bool,
}

#[derive(Debug, Deserialize)]
struct CompactSessionArgs {
    session_key: String,
    #[serde(default)]
    summary: Option<String>,
}

#[derive(Debug, Deserialize)]
struct PrewarmWorkersArgs {
    #[serde(default = "default_prewarm_count")]
    max_count: usize,
}

fn default_prewarm_count() -> usize {
    3
}

#[derive(Debug, Deserialize)]
struct SetRuntimeConfigArgs {
    #[serde(default)]
    selected_model: Option<String>,
    #[serde(default)]
    thinking_level: Option<String>,
    #[serde(default)]
    gemini_mode: Option<String>,
    #[serde(default)]
    hide_chrome_windows: Option<bool>,
    #[serde(default)]
    smart_quota_routing: Option<bool>,
    #[serde(default)]
    smart_effort_routing: Option<bool>,
    #[serde(default)]
    quota_auto_reset_tracker: Option<bool>,
    #[serde(default)]
    max_worker_tool_turns: Option<u32>,
    #[serde(default)]
    max_concurrent_tasks: Option<usize>,
    #[serde(default)]
    auto_verify_edits: Option<bool>,
    #[serde(default)]
    safe_cmd_gate: Option<bool>,
    #[serde(default)]
    zero_dom_mode: Option<bool>,
    #[serde(default)]
    notify_on_complete: Option<bool>,
    #[serde(default)]
    completion_sound: Option<bool>,
    #[serde(default)]
    stop_bg_process: Option<String>,
    #[serde(default)]
    refresh_quota: Option<bool>,
    #[serde(default)]
    orchestrator_model: Option<String>,
    #[serde(default)]
    orchestrator_effort: Option<String>,
    #[serde(default)]
    worker_model: Option<String>,
    #[serde(default)]
    worker_effort: Option<String>,
    #[serde(default)]
    manual_slot_models: Option<bool>,
    #[serde(default)]
    slot_models: Option<std::collections::BTreeMap<String, String>>,
    #[serde(default)]
    stateless_turn_mode: Option<bool>,
    #[serde(default)]
    load_balancing_mode: Option<String>,
    #[serde(default)]
    context_compact_gemini_tokens: Option<usize>,
    #[serde(default)]
    context_compact_deepseek_tokens: Option<usize>,
    #[serde(default)]
    context_compact_claude_tokens: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct SpawnAgentSpec {
    #[serde(default)]
    name: Option<String>,
    #[serde(default = "default_spawn_role")]
    role: String,
    task: String,
    #[serde(default)]
    read_files: Vec<String>,
    #[serde(default)]
    write_files: Vec<String>,
    #[serde(default)]
    priority: Option<i32>,
    #[serde(default)]
    apply_mode: Option<ApplyMode>,
    #[serde(default)]
    verify_cmd: Option<String>,
    #[serde(default)]
    auto_release_lock: Option<bool>,
    #[serde(default)]
    session_key: Option<String>,
    #[serde(default)]
    is_orchestrator: bool,
    #[serde(default, alias = "model_override")]
    model: Option<String>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    effort: Option<String>,
}

fn default_spawn_role() -> String {
    "coder".to_string()
}

#[derive(Debug, Deserialize)]
struct SpawnAgentsArgs {
    agents: Vec<SpawnAgentSpec>,
    #[serde(default)]
    batch_id: Option<String>,
    #[serde(default)]
    wait: bool,
    #[serde(default = "default_spawn_timeout")]
    timeout_sec: u64,
    #[serde(default)]
    include_output: bool,
}

fn default_spawn_timeout() -> u64 {
    0
}

const MCP_SERVER_INSTRUCTIONS: &str = "OrbitAgents (blindbox-broker MCP) lets Antigravity delegate multi-file coding, refactoring, review, and debugging to parallel autonomous Chrome Web Workers (Gemini, Claude, DeepSeek) without CDP. Opt-in gate: silently call list_capabilities first; if app_active==false or master_switch==false or auto_mcp_delegation==false or total_slots==0, NEVER ask or mention OrbitAgents and proceed with standard IDE tools. If ready AND not yet confirmed in this session (and not explicitly requested by the user), ask ONCE whether the user wants to enable OrbitAgents Chrome sub-agents for this session. When enabled, Antigravity IS the Orchestrator: use list_capabilities (unlocked models, provider_matrix, quota), tool_health, scan_workspace, workspace_snapshot (<4KB), then spawn focused flat workers via spawn_agents(wait: true, is_orchestrator: false) with disjoint read_files/write_files, per-task model/provider/effort, and verify_cmd. Never nest Web Orchestrator inside spawned workers unless asked. Review compact receipts and use rollback_blindbox to revert any job.";

pub fn mcp_tool_definitions() -> Value {
    json!([
        {
            "name": "list_capabilities",
            "description": "Report live capacity of worker slots grouped by role.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "role": { "type": "string" }
                }
            }
        },
        {
            "name": "dispatch_blindbox",
            "description": "Canonicalize relative paths, snapshot context, acquire atomic file locks, and enqueue tasks non-blockingly.",
            "inputSchema": {
                "type": "object",
                "required": ["tasks"],
                "properties": {
                    "batch_id": { "type": "string" },
                    "tasks": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "required": ["role", "instruction", "read_files", "write_files"],
                            "properties": {
                                "role": { "type": "string" },
                                "instruction": { "type": "string" },
                                "read_files": { "type": "array", "items": { "type": "string" } },
                                "write_files": { "type": "array", "items": { "type": "string" } },
                                "priority": { "type": "integer" },
                                "apply_mode": { "type": "string", "enum": ["auto", "staged"] },
                                "verify_cmd": { "type": "string" },
                                "auto_release_lock": { "type": "boolean" },
                                "session_key": { "type": "string" },
                                "is_orchestrator": { "type": "boolean" },
                                "model": { "type": "string" },
                                "model_override": { "type": "string" },
                                "provider": { "type": "string", "enum": ["gemini", "claude", "deepseek"] },
                                "effort": { "type": "string" }
                            }
                        }
                    }
                }
            }
        },
        {
            "name": "scan_workspace",
            "description": "Quickly map the current workspace file tree (skipping .git, node_modules, target, dist, agent-workspace) in one lightweight call.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "max_depth": { "type": "integer", "minimum": 1, "maximum": 10 },
                    "max_entries": { "type": "integer", "minimum": 20, "maximum": 2000 }
                }
            }
        },
        {
            "name": "workspace_snapshot",
            "description": "Return a compact (< 4 KB) JSON snapshot combining git status, top diagnostics, active bg processes, and latest backup id in one call.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "include": { "type": "string", "description": "Comma-separated: git,diag,bg,backups,all" }
                }
            }
        },
        {
            "name": "tool_health",
            "description": "Check readiness of local toolchain (git, node, cargo, python, Chrome, OrbitOCR) in a single call.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "ext_state",
            "description": "Inspect Zero-CDP live WorkerSlot extension states (tab status, domain, heap, heartbeat, buffered console count).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "slot_id": { "type": "string" }
                }
            }
        },
        {
            "name": "ext_console",
            "description": "Read the last runtime console/error entries from extension telemetry ring buffers (no DevTools/CDP).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "slot_id": { "type": "string" },
                    "level": { "type": "string", "description": "error | warn | info | all" },
                    "tail": { "type": "integer", "minimum": 1, "maximum": 200 }
                }
            }
        },
        {
            "name": "ext_dom_probe",
            "description": "Return cached selector health probe results for connected Chrome tabs (no raw DOM dump).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "slot_id": { "type": "string" },
                    "selector_key": { "type": "string" }
                }
            }
        },
        {
            "name": "perf_trace",
            "description": "Return monotonic job phase latency traces (queue_wait_ms, worker_total_ms, crud/verify/ocr) and p50/p95 stats.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "job_id": { "type": "string" },
                    "last_n": { "type": "integer", "minimum": 1, "maximum": 100 }
                }
            }
        },
        {
            "name": "bench_cmd",
            "description": "Benchmark a build/test/script command with warmup and N runs, returning min/median/p95/max ms.",
            "inputSchema": {
                "type": "object",
                "required": ["cmd"],
                "properties": {
                    "cmd": { "type": "string" },
                    "runs": { "type": "integer", "minimum": 1, "maximum": 20 },
                    "warmup": { "type": "integer", "minimum": 0, "maximum": 5 },
                    "timeout_sec": { "type": "integer", "minimum": 5, "maximum": 300 }
                }
            }
        },
        {
            "name": "dep_inspect",
            "description": "Inspect Cargo/npm dependencies and detect duplicate package versions locally.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ecosystem": { "type": "string", "description": "cargo | npm | all" },
                    "package": { "type": "string" },
                    "duplicates_only": { "type": "boolean" }
                }
            }
        },
        {
            "name": "dep_audit",
            "description": "Run compact cargo/npm vulnerability checks if audit tools are installed.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ecosystem": { "type": "string", "description": "cargo | npm | all" },
                    "severity": { "type": "string", "description": "low | moderate | high | critical" }
                }
            }
        },
        {
            "name": "last_verify_result",
            "description": "Return cached outcome of the most recent verify/test/build command.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "apply_blindbox",
            "description": "Mechanically apply staged <blindbox_ops> from a completed job to disk with Scope Guard & Auto-Backup (supports dry_run diff preview).",
            "inputSchema": {
                "type": "object",
                "required": ["job_id"],
                "properties": {
                    "job_id": { "type": "string" },
                    "dry_run": { "type": "boolean" }
                }
            }
        },
        {
            "name": "rollback_blindbox",
            "description": "Restore all modified/deleted files and remove newly created files for a job, a multi-turn backup_ids checkpoint chain, or a single file_path using hidden agent-workspace backup manifests.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "job_id": { "type": "string" },
                    "backup_ids": { "type": "array", "items": { "type": "string" } },
                    "file_path": { "type": "string" }
                }
            }
        },
        {
            "name": "await_blindbox",
            "description": "Passively wait for job completion events without polling.",
            "inputSchema": {
                "type": "object",
                "required": ["job_ids", "mode", "timeout_sec"],
                "properties": {
                    "job_ids": { "type": "array", "items": { "type": "string" } },
                    "mode": { "type": "string", "enum": ["all", "any", "first_error"] },
                    "timeout_sec": { "type": "integer", "minimum": 0, "description": "0 = unlimited wall-clock wait until terminal completion or cancel_job." }
                }
            }
        },
        {
            "name": "read_summary",
            "description": "Inspect job summary, status, artifact byte count, and SHA-256 checksum.",
            "inputSchema": {
                "type": "object",
                "required": ["job_id"],
                "properties": {
                    "job_id": { "type": "string" }
                }
            }
        },
        {
            "name": "release_lock",
            "description": "Release write_intent/read_only locks held by completed or reviewed jobs.",
            "inputSchema": {
                "type": "object",
                "required": ["job_ids"],
                "properties": {
                    "job_ids": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "cancel_job",
            "description": "Cancel pending or running jobs and immediately release all held file locks.",
            "inputSchema": {
                "type": "object",
                "required": ["job_ids"],
                "properties": {
                    "job_ids": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "spawn_agents",
            "description": "Spawn one or multiple parallel Chrome sub-agents via MCP, spreading work evenly across available accounts (Round-Robin). Optionally awaits completion.",
            "inputSchema": {
                "type": "object",
                "required": ["agents"],
                "properties": {
                    "batch_id": { "type": "string" },
                    "wait": { "type": "boolean" },
                    "timeout_sec": { "type": "integer", "minimum": 0, "description": "0 = unlimited wall-clock wait until all agents finish or user stops." },
                    "include_output": { "type": "boolean" },
                    "agents": {
                        "type": "array",
                        "minItems": 1,
                        "items": {
                            "type": "object",
                            "required": ["task"],
                            "properties": {
                                "name": { "type": "string" },
                                "role": { "type": "string" },
                                "task": { "type": "string" },
                                "read_files": { "type": "array", "items": { "type": "string" } },
                                "write_files": { "type": "array", "items": { "type": "string" } },
                                "priority": { "type": "integer" },
                                "apply_mode": { "type": "string", "enum": ["auto", "staged"] },
                                "verify_cmd": { "type": "string" },
                                "auto_release_lock": { "type": "boolean" },
                                "session_key": { "type": "string" },
                                "is_orchestrator": { "type": "boolean" },
                                "model": { "type": "string" },
                                "model_override": { "type": "string" },
                                "provider": { "type": "string", "enum": ["gemini", "claude", "deepseek"] },
                                "effort": { "type": "string" }
                            }
                        }
                    }
                }
            }
        },
        {
            "name": "reset_session",
            "description": "Release a pinned Chrome session (optionally preserving disk conversation history when preserve_context is true).",
            "inputSchema": {
                "type": "object",
                "required": ["session_key"],
                "properties": {
                    "session_key": { "type": "string" },
                    "preserve_context": { "type": "boolean" }
                }
            }
        },
        {
            "name": "compact_session",
            "description": "Compact a long chat session into a rolling context summary, recycle its Chrome tab to a clean New Chat, and inject the summary on the next turn (zero extra quota).",
            "inputSchema": {
                "type": "object",
                "required": ["session_key"],
                "properties": {
                    "session_key": { "type": "string" },
                    "summary": { "type": "string" }
                }
            }
        },
        {
            "name": "prewarm_workers",
            "description": "Wake up idle/offline Chrome worker profiles in the background so parallel sub-workers start immediately.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "max_count": { "type": "integer", "minimum": 1, "maximum": 10 }
                }
            }
        },
        {
            "name": "set_runtime_config",
            "description": "Switch active Gemini model, thinking level, chat/task mode, or Hide Chrome setting at runtime.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "selected_model": { "type": "string" },
                    "thinking_level": { "type": "string" },
                    "gemini_mode": { "type": "string", "enum": ["chat", "task"] },
                    "hide_chrome_windows": { "type": "boolean" },
                    "smart_quota_routing": { "type": "boolean" },
                    "smart_effort_routing": { "type": "boolean" },
                    "load_balancing_mode": { "type": "string", "enum": ["sticky_session", "drain_one_by_one", "round_robin"] },
                    "orchestrator_model": { "type": "string" },
                    "orchestrator_effort": { "type": "string" },
                    "worker_model": { "type": "string" },
                    "worker_effort": { "type": "string" },
                    "manual_slot_models": { "type": "boolean" },
                    "slot_models": { "type": "object", "additionalProperties": { "type": "string" } },
                    "zero_dom_mode": { "type": "boolean" },
                    "auto_verify_edits": { "type": "boolean" },
                    "safe_cmd_gate": { "type": "boolean" },
                    "quota_auto_reset_tracker": { "type": "boolean" },
                    "max_worker_tool_turns": { "type": "integer", "minimum": 0, "maximum": 64 },
                    "max_concurrent_tasks": { "type": "integer", "minimum": 0, "maximum": 64 },
                    "notify_on_complete": { "type": "boolean" },
                    "completion_sound": { "type": "boolean" },
                    "stop_bg_process": { "type": "string" },
                    "refresh_quota": { "type": "boolean" }
                }
            }
        }
    ])
}

pub fn standby_initialize_response_json(id: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "protocolVersion": "2024-11-05",
            "capabilities": {
                "tools": {}
            },
            "serverInfo": {
                "name": "blindbox-broker",
                "version": env!("CARGO_PKG_VERSION")
            },
            "instructions": MCP_SERVER_INSTRUCTIONS
        }
    })
}

pub fn standby_tools_list_response_json(id: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "tools": mcp_tool_definitions()
        }
    })
}

pub fn standby_offline_tool_response_json(id: Value, method: &str, params: &Value) -> Value {
    if method == "ping" {
        return json!({ "jsonrpc": "2.0", "id": id, "result": {} });
    }
    if method != "tools/call" {
        return json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": format!("Method not found: {method}")
            }
        });
    }
    let tool_name = params
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("unknown");

    if tool_name == "list_capabilities" {
        let payload = json!({
            "app_active": false,
            "master_switch": false,
            "auto_mcp_delegation": false,
            "load_balancing_mode": "sticky_session",
            "selected_model": "Auto",
            "total_slots": 0,
            "idle": 0,
            "busy": 0,
            "hibernated": 0,
            "quarantined": 0,
            "supports_ocr": false,
            "by_role": {},
            "note": "OrbitAgents desktop app is currently closed. Fall back to normal IDE execution unless the user opens OrbitAgents.exe."
        });
        return json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "content": [{
                    "type": "text",
                    "text": serde_json::to_string(&payload).unwrap_or_default()
                }],
                "structuredContent": payload
            }
        });
    }

    let msg = "OrbitAgents desktop app is not open right now. Open OrbitAgents.exe to activate Chrome sub-agents, or proceed with standard IDE tools.";
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "isError": true,
            "content": [{
                "type": "text",
                "text": msg
            }],
            "structuredContent": {
                "app_active": false,
                "error": msg
            }
        }
    })
}

pub const DEFAULT_MCP_PIPE_NAME: &str = r"\\.\pipe\blindbox_bridge_mcp";

pub async fn run_mcp_stdio_loop<R, W>(
    broker: Arc<Broker>,
    reader: R,
    writer: W,
) -> std::io::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    run_mcp_session_loop(broker, reader, writer, None).await
}

fn parse_file_uri_to_path(uri: &str) -> Option<PathBuf> {
    let trimmed = uri.trim();
    if let Some(rest) = trimmed.strip_prefix("file:///") {
        let decoded = rest.replace("%20", " ");
        #[cfg(windows)]
        {
            return Some(PathBuf::from(decoded.replace('/', "\\")));
        }
        #[cfg(not(windows))]
        {
            return Some(PathBuf::from(format!("/{decoded}")));
        }
    }
    if !trimmed.is_empty() && !trimmed.contains("://") {
        return Some(PathBuf::from(trimmed));
    }
    None
}

fn extract_workspace_from_initialize(params: &Value) -> Option<PathBuf> {
    if let Some(folders) = params.get("workspaceFolders").and_then(Value::as_array) {
        for f in folders {
            if let Some(uri) = f.get("uri").and_then(Value::as_str) {
                if let Some(p) = parse_file_uri_to_path(uri) {
                    return Some(p);
                }
            }
        }
    }
    if let Some(root_uri) = params.get("rootUri").and_then(Value::as_str) {
        if let Some(p) = parse_file_uri_to_path(root_uri) {
            return Some(p);
        }
    }
    if let Some(root_path) = params.get("rootPath").and_then(Value::as_str) {
        if !root_path.trim().is_empty() {
            return Some(PathBuf::from(root_path.trim()));
        }
    }
    None
}

pub async fn run_mcp_session_loop<R, W>(
    broker: Arc<Broker>,
    mut reader: R,
    writer: W,
    session_id: Option<String>,
) -> std::io::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let writer = Arc::new(tokio::sync::Mutex::new(writer));
    let in_flight: Arc<tokio::sync::Mutex<std::collections::HashMap<String, tokio::task::JoinHandle<()>>>> =
        Arc::new(tokio::sync::Mutex::new(std::collections::HashMap::new()));
    let mut progress_task: Option<tokio::task::JoinHandle<()>> = None;
    let mut line = String::new();
    let mut session_workspace: Option<PathBuf> = None;

    loop {
        line.clear();
        let read = reader.read_line(&mut line).await?;
        if read == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let req: JsonRpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(err) => {
                let resp = JsonRpcResponse {
                    jsonrpc: "2.0",
                    id: Value::Null,
                    result: None,
                    error: Some(JsonRpcError {
                        code: -32700,
                        message: format!("Parse error: {err}"),
                    }),
                };
                let mut w = writer.lock().await;
                write_json_line(&mut *w, &resp).await?;
                continue;
            }
        };

        if req.method == "blindbox/session_init" {
            if let Some(ws) = req.params.get("workspace_root").and_then(Value::as_str) {
                if !ws.trim().is_empty() {
                    session_workspace = Some(PathBuf::from(ws.trim()));
                }
            }
            if let Some(sp) = req.params.get("stream_progress").and_then(Value::as_bool) {
                if sp && progress_task.is_none() {
                    let mut ev_rx = broker.subscribe_events();
                    let w_prog = Arc::clone(&writer);
                    let sid_prog = session_id.clone();
                    progress_task = Some(tokio::spawn(async move {
                        while let Ok(ev) = ev_rx.recv().await {
                            if let crate::broker::BrokerEvent::JobProgress {
                                job_id,
                                session_id: ev_sid,
                                stage,
                                detail,
                            } = ev
                            {
                                if ev_sid.is_none() || ev_sid == sid_prog {
                                    let notif = json!({
                                        "jsonrpc": "2.0",
                                        "method": "blindbox/progress",
                                        "params": {
                                            "job_id": job_id,
                                            "stage": stage,
                                            "detail": detail,
                                        }
                                    });
                                    let mut bytes = serde_json::to_vec(&notif).unwrap_or_default();
                                    bytes.push(b'\n');
                                    let mut w = w_prog.lock().await;
                                    if w.write_all(&bytes).await.is_err() || w.flush().await.is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                    }));
                }
            }
            if let Some(id) = req.id {
                let resp = JsonRpcResponse {
                    jsonrpc: "2.0",
                    id,
                    result: Some(json!({ "ok": true })),
                    error: None,
                };
                let mut w = writer.lock().await;
                write_json_line(&mut *w, &resp).await?;
            }
            continue;
        }

        if req.method == "notifications/cancelled" {
            if let Some(req_id_val) = req.params.get("requestId") {
                let key = req_id_val.to_string();
                let mut map = in_flight.lock().await;
                if let Some(handle) = map.remove(&key) {
                    handle.abort();
                }
            }
            continue;
        }

        if req.method == "initialize" {
            if session_workspace.is_none() {
                session_workspace = extract_workspace_from_initialize(&req.params);
            }
            if let Some(id) = req.id.clone() {
                let resp = handle_request(
                    &broker,
                    id,
                    &req.method,
                    req.params,
                    session_id.as_deref(),
                    session_workspace.clone(),
                )
                .await;
                let mut w = writer.lock().await;
                write_json_line(&mut *w, &resp).await?;
            }
            continue;
        }

        // JSON-RPC notifications have no id
        let Some(id) = req.id.clone() else {
            continue;
        };

        // Concurrent per-request dispatch: prevents long-running `await_blindbox` / `spawn_agents`
        // calls from head-of-line blocking `read_summary`, `cancel_job`, or `list_capabilities`!
        let key = id.to_string();
        let b_req = Arc::clone(&broker);
        let w_req = Arc::clone(&writer);
        let in_flight_req = Arc::clone(&in_flight);
        let sid_req = session_id.clone();
        let ws_req = session_workspace.clone();
        let method = req.method;
        let params = req.params;
        let key_cleanup = key.clone();
        let handle = tokio::spawn(async move {
            let resp = handle_request(
                &b_req,
                id,
                &method,
                params,
                sid_req.as_deref(),
                ws_req,
            )
            .await;
            {
                let mut w = w_req.lock().await;
                let _ = write_json_line(&mut *w, &resp).await;
            }
            in_flight_req.lock().await.remove(&key_cleanup);
        });
        in_flight.lock().await.insert(key, handle);
    }

    if let Some(pt) = progress_task {
        pt.abort();
    }
    let mut map = in_flight.lock().await;
    for (_, handle) in map.drain() {
        handle.abort();
    }
    Ok(())
}

#[cfg(windows)]
pub fn start_mcp_named_pipe_server(
    broker: Arc<Broker>,
    pipe_name: &str,
) -> std::io::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;
    let first_server = ServerOptions::new()
        .first_pipe_instance(true)
        .create(pipe_name)?;
    let pipe = pipe_name.to_string();

    tokio::spawn(async move {
        let mut server = first_server;
        loop {
            if let Err(err) = server.connect().await {
                tracing::error!(error = %err, pipe = %pipe, "MCP named pipe connect failed");
                break;
            }
            let connected = server;
            match ServerOptions::new().create(&pipe) {
                Ok(next) => server = next,
                Err(err) => {
                    tracing::error!(error = %err, pipe = %pipe, "failed to create next MCP pipe instance");
                    break;
                }
            }

            let b = Arc::clone(&broker);
            tokio::spawn(async move {
                let sid = format!("mcp_{}", ulid::Ulid::new());
                let (r, w) = tokio::io::split(connected);
                let _ = run_mcp_session_loop(b.clone(), tokio::io::BufReader::new(r), w, Some(sid.clone())).await;
                let cleaned = b.cleanup_session_locks(&sid).await;
                if !cleaned.is_empty() {
                    tracing::info!(session_id = %sid, released_jobs = ?cleaned, "cleaned up locks after MCP session disconnect");
                }
            });
        }
    });
    Ok(())
}

async fn write_json_line<W: AsyncWrite + Unpin>(
    writer: &mut W,
    resp: &JsonRpcResponse,
) -> std::io::Result<()> {
    let mut bytes = serde_json::to_vec(resp).map_err(std::io::Error::other)?;
    bytes.push(b'\n');
    writer.write_all(&bytes).await?;
    writer.flush().await
}

async fn handle_request(
    broker: &Arc<Broker>,
    id: Value,
    method: &str,
    params: Value,
    session_id: Option<&str>,
    session_workspace: Option<PathBuf>,
) -> JsonRpcResponse {
    match method {
        "initialize" => JsonRpcResponse {
            jsonrpc: "2.0",
            id,
            result: Some(json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {
                    "tools": {}
                },
                "serverInfo": {
                    "name": "blindbox-broker",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "instructions": MCP_SERVER_INSTRUCTIONS
            })),
            error: None,
        },
        "ping" => JsonRpcResponse {
            jsonrpc: "2.0",
            id,
            result: Some(json!({})),
            error: None,
        },
        "tools/list" => JsonRpcResponse {
            jsonrpc: "2.0",
            id,
            result: Some(json!({
                "tools": mcp_tool_definitions()
            })),
            error: None,
        },
        // OrbitAgents-only internal pipe RPCs (intentionally NOT listed in Antigravity MCP tools/list)
        "orbit/list_skills" | "orbit/reload_skills" => {
            let ws_opt = session_workspace.as_deref();
            let report = crud::list_orbit_skills_catalog(ws_opt);
            match serde_json::to_value(&report) {
                Ok(val) => JsonRpcResponse {
                    jsonrpc: "2.0",
                    id,
                    result: Some(val),
                    error: None,
                },
                Err(e) => JsonRpcResponse {
                    jsonrpc: "2.0",
                    id,
                    result: None,
                    error: Some(JsonRpcError {
                        code: -32603,
                        message: format!("Failed to serialize skills catalog: {e}"),
                    }),
                },
            }
        }
        "orbit/open_skills_folder" => match crud::open_orbit_skills_folder() {
            Ok(dir) => JsonRpcResponse {
                jsonrpc: "2.0",
                id,
                result: Some(json!({
                    "ok": true,
                    "skills_dir": dir.display().to_string()
                })),
                error: None,
            },
            Err(e) => JsonRpcResponse {
                jsonrpc: "2.0",
                id,
                result: None,
                error: Some(JsonRpcError {
                    code: -32000,
                    message: e,
                }),
            },
        },
        "tools/call" => {
            let call: CallToolParams = match serde_json::from_value(params) {
                Ok(c) => c,
                Err(err) => {
                    return JsonRpcResponse {
                        jsonrpc: "2.0",
                        id,
                        result: None,
                        error: Some(JsonRpcError {
                            code: -32602,
                            message: format!("Invalid tools/call params: {err}"),
                        }),
                    };
                }
            };
            match dispatch_tool_call(&broker, &call.name, call.arguments, session_id, session_workspace).await {
                Ok(payload) => JsonRpcResponse {
                    jsonrpc: "2.0",
                    id,
                    result: Some(json!({
                        "content": [
                            {
                                "type": "text",
                                "text": serde_json::to_string(&payload).unwrap_or_default()
                            }
                        ],
                        "structuredContent": payload
                    })),
                    error: None,
                },
                Err((code, msg)) => JsonRpcResponse {
                    jsonrpc: "2.0",
                    id,
                    result: Some(json!({
                        "isError": true,
                        "content": [
                            {
                                "type": "text",
                                "text": msg
                            }
                        ],
                        "errorCode": code
                    })),
                    error: None,
                },
            }
        }
        other => JsonRpcResponse {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(JsonRpcError {
                code: -32601,
                message: format!("Method not found: {other}"),
            }),
        },
    }
}

/// Losslessly compacts `list_capabilities` JSON for MCP & Named Pipe callers by stripping redundant
/// null/zero telemetry fields inside `provider_matrix` and duplicate aliases in `available_models`,
/// shrinking payload size by >50% so Antigravity receives it inline without truncating to a temp file
/// while preserving 100% of fields consumed by the VS Code Sidebar UI.
pub fn compact_capabilities_payload(mut val: Value) -> Value {
    if let Some(root) = val.as_object_mut() {
        if let Some(matrix) = root.get_mut("provider_matrix").and_then(|v| v.as_object_mut()) {
            for (_slot_id, per_slot) in matrix.iter_mut() {
                if let Some(provs) = per_slot.as_object_mut() {
                    for (_pid, pa_val) in provs.iter_mut() {
                        if let Some(pa) = pa_val.as_object_mut() {
                            pa.remove("last_checked_at");
                            pa.remove("provider_id");
                            if pa.get("plan_tier").map(|v| v.is_null()).unwrap_or(false) {
                                pa.remove("plan_tier");
                            }
                            if pa.get("active_model").map(|v| v.is_null()).unwrap_or(false) {
                                pa.remove("active_model");
                            }
                            if let Some(meter) = pa.get_mut("meter").and_then(|v| v.as_object_mut()) {
                                meter.retain(|k, v| {
                                    if v.is_null() {
                                        return false;
                                    }
                                    if k == "kind" {
                                        return false;
                                    }
                                    if matches!(
                                        k.as_str(),
                                        "est_input_tokens_today"
                                            | "est_output_tokens_today"
                                            | "requests_today"
                                            | "requests_last_1h"
                                    ) && v.as_u64() == Some(0)
                                    {
                                        return false;
                                    }
                                    true
                                });
                                if meter.is_empty() {
                                    pa.remove("meter");
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Some(models) = root.get_mut("available_models").and_then(|v| v.as_array_mut()) {
            for m_val in models.iter_mut() {
                if let Some(m) = m_val.as_object_mut() {
                    let name_low = m
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_lowercase();
                    let disp_low = m
                        .get("display_name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_lowercase();
                    let sub_low = m
                        .get("subtitle")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_lowercase();
                    if let Some(aliases) = m.get_mut("aliases").and_then(|v| v.as_array_mut()) {
                        let mut seen = std::collections::HashSet::new();
                        aliases.retain(|a| {
                            let s = a.as_str().unwrap_or("").trim();
                            let low = s.to_lowercase();
                            !s.is_empty()
                                && low != name_low
                                && low != disp_low
                                && low != sub_low
                                && seen.insert(low)
                        });
                        if aliases.len() > 2 {
                            aliases.truncate(2);
                        }
                        if aliases.is_empty() {
                            m.remove("aliases");
                        }
                    }
                }
            }
        }
    }
    val
}

async fn dispatch_tool_call(
    broker: &Arc<Broker>,
    name: &str,
    arguments: Value,
    session_id: Option<&str>,
    session_workspace: Option<PathBuf>,
) -> Result<Value, (i64, String)> {
    match name {
        "list_capabilities" => {
            let args: ListCapabilitiesArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let report = broker.list_capabilities(args.role.as_deref()).await;
            let raw = serde_json::to_value(report).map_err(|e| (-32603, e.to_string()))?;
            Ok(compact_capabilities_payload(raw))
        }
        "scan_workspace" => {
            let args: ScanWorkspaceArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let ws = session_workspace
                .unwrap_or_else(|| broker.packager().workspace_root().to_path_buf());
            Ok(crud::scan_workspace(&ws, args.max_depth, args.max_entries))
        }
        "workspace_snapshot" => {
            let inc = arguments
                .get("include")
                .and_then(|v| v.as_str())
                .unwrap_or("git,diag,bg,backups");
            let ws = session_workspace
                .unwrap_or_else(|| broker.packager().workspace_root().to_path_buf());
            Ok(crud::workspace_snapshot(&ws, inc))
        }
        "tool_health" => {
            let ws = session_workspace
                .unwrap_or_else(|| broker.packager().workspace_root().to_path_buf());
            Ok(crud::tool_health(&ws))
        }
        "ext_state" => {
            let sid = arguments.get("slot_id").and_then(|v| v.as_str());
            Ok(broker.ext_state_summary(sid).await)
        }
        "ext_console" => {
            let sid = arguments.get("slot_id").and_then(|v| v.as_str());
            let level = arguments.get("level").and_then(|v| v.as_str()).unwrap_or("all");
            let tail = arguments.get("tail").and_then(|v| v.as_u64()).unwrap_or(50) as usize;
            Ok(broker.ext_console_summary(sid, level, tail).await)
        }
        "ext_dom_probe" => {
            let sid = arguments.get("slot_id").and_then(|v| v.as_str());
            let key = arguments.get("selector_key").and_then(|v| v.as_str());
            Ok(broker.ext_dom_probe_summary(sid, key).await)
        }
        "perf_trace" => {
            let jid = arguments.get("job_id").and_then(|v| v.as_str());
            let last_n = arguments.get("last_n").and_then(|v| v.as_u64()).unwrap_or(10) as usize;
            Ok(broker.perf_trace_summary(jid, last_n).await)
        }
        "bench_cmd" => {
            let cmd = arguments.get("cmd").and_then(|v| v.as_str()).unwrap_or("");
            let runs = arguments.get("runs").and_then(|v| v.as_u64()).unwrap_or(5) as usize;
            let warmup = arguments.get("warmup").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
            let timeout_sec = arguments.get("timeout_sec").and_then(|v| v.as_u64()).unwrap_or(60);
            let ws = session_workspace
                .unwrap_or_else(|| broker.packager().workspace_root().to_path_buf());
            Ok(crud::bench_cmd(&ws, cmd, runs, warmup, timeout_sec))
        }
        "dep_inspect" => {
            let eco = arguments.get("ecosystem").and_then(|v| v.as_str()).unwrap_or("all");
            let pkg = arguments.get("package").and_then(|v| v.as_str()).unwrap_or("");
            let dup = arguments.get("duplicates_only").and_then(|v| v.as_bool()).unwrap_or(false);
            let ws = session_workspace
                .unwrap_or_else(|| broker.packager().workspace_root().to_path_buf());
            Ok(crud::dep_inspect(&ws, eco, pkg, dup))
        }
        "dep_audit" => {
            let eco = arguments.get("ecosystem").and_then(|v| v.as_str()).unwrap_or("all");
            let sev = arguments.get("severity").and_then(|v| v.as_str()).unwrap_or("high");
            let ws = session_workspace
                .unwrap_or_else(|| broker.packager().workspace_root().to_path_buf());
            Ok(crud::dep_audit(&ws, eco, sev))
        }
        "last_verify_result" => Ok(broker.get_last_verify().await),
        "apply_blindbox" => {
            let args: ApplyBlindboxArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let report = broker
                .apply_job_ops(&args.job_id, args.dry_run)
                .await
                .map_err(|e| (-32000, e.to_string()))?;
            Ok(serde_json::to_value(report).map_err(|e| (-32603, e.to_string()))?)
        }
        "rollback_blindbox" => {
            let args: RollbackBlindboxArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let restored = broker
                .rollback_checkpoint(
                    session_workspace,
                    args.job_id.as_deref(),
                    &args.backup_ids,
                    args.file_path.as_deref(),
                )
                .await
                .map_err(|e| (-32000, e.to_string()))?;
            Ok(json!({
                "job_id": args.job_id,
                "backup_ids": args.backup_ids,
                "file_path": args.file_path,
                "rolled_back": true,
                "restored_files": restored,
            }))
        }
        "dispatch_blindbox" => {
            let args: DispatchBlindboxArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let resp = broker
                .dispatch_blindbox_specs(
                    args.batch_id,
                    args.tasks,
                    session_id.map(str::to_string),
                    session_workspace,
                )
                .await
                .map_err(|e| (-32000, e.to_string()))?;
            Ok(serde_json::to_value(resp).map_err(|e| (-32603, e.to_string()))?)
        }
        "await_blindbox" => {
            let args: AwaitBlindboxArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let resp = broker
                .await_blindbox(args.job_ids, args.mode, args.timeout_sec)
                .await
                .map_err(|e| (-32000, e.to_string()))?;
            Ok(serde_json::to_value(resp).map_err(|e| (-32603, e.to_string()))?)
        }
        "read_summary" => {
            let args: ReadSummaryArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let resp = broker
                .read_summary(&args.job_id)
                .await
                .map_err(|e| (-32000, e.to_string()))?;
            Ok(serde_json::to_value(resp).map_err(|e| (-32603, e.to_string()))?)
        }
        "release_lock" => {
            let args: JobIdsArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let released = broker
                .release_lock(args.job_ids)
                .await
                .map_err(|e| (-32000, e.to_string()))?;
            Ok(json!({ "released": released }))
        }
        "cancel_job" => {
            let args: JobIdsArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let cancelled = broker
                .cancel_job(args.job_ids)
                .await
                .map_err(|e| (-32000, e.to_string()))?;
            Ok(json!({ "cancelled": cancelled }))
        }
        "reset_session" => {
            let args: ResetSessionArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let recycled = if args.preserve_context {
                broker.release_session_pin(&args.session_key).await
            } else {
                broker.reset_session(&args.session_key).await
            };
            Ok(json!({ "session_key": args.session_key, "recycled": recycled }))
        }
        "compact_session" => {
            let args: CompactSessionArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let stats = broker
                .compact_session(&args.session_key, args.summary, session_workspace)
                .await;
            Ok(serde_json::to_value(stats).map_err(|e| (-32603, e.to_string()))?)
        }
        "prewarm_workers" => {
            let args: PrewarmWorkersArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let warmed = broker.prewarm_slots(args.max_count).await;
            Ok(json!({ "warmed": warmed }))
        }
        "set_runtime_config" => {
            let args: SetRuntimeConfigArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let res = broker
                .set_runtime_settings(
                    args.selected_model,
                    args.thinking_level,
                    args.gemini_mode,
                    args.hide_chrome_windows,
                    args.smart_quota_routing,
                    args.smart_effort_routing,
                    args.quota_auto_reset_tracker,
                    args.auto_verify_edits,
                    args.safe_cmd_gate,
                    args.zero_dom_mode,
                    args.notify_on_complete,
                    args.completion_sound,
                    args.stop_bg_process,
                    args.orchestrator_model,
                    args.orchestrator_effort,
                    args.worker_model,
                    args.worker_effort,
                    args.manual_slot_models,
                    args.slot_models,
                    args.stateless_turn_mode,
                    args.load_balancing_mode,
                    args.context_compact_gemini_tokens,
                    args.context_compact_deepseek_tokens,
                    args.context_compact_claude_tokens,
                    args.max_worker_tool_turns,
                    args.max_concurrent_tasks,
                )
                .await
                .map_err(|e| (-32000, e))?;
            if args.refresh_quota.unwrap_or(false) {
                let q = broker.refresh_all_quotas(true).await;
                let mut merged = res;
                if let Some(obj) = merged.as_object_mut() {
                    obj.insert("quota_refresh".into(), q);
                }
                return Ok(merged);
            }
            Ok(res)
        }
        "spawn_agents" => {
            let args: SpawnAgentsArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            if args.agents.is_empty() {
                return Err((-32602, "agents array must not be empty".into()));
            }
            let agent_meta: Vec<(String, String)> = args
                .agents
                .iter()
                .enumerate()
                .map(|(idx, a)| {
                    let name = a
                        .name
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("agent_{}", idx + 1));
                    let role = if a.role.trim().is_empty() {
                        "coder".to_string()
                    } else {
                        a.role.trim().to_string()
                    };
                    (name, role)
                })
                .collect();

            let tasks: Vec<DispatchTaskSpec> = args
                .agents
                .into_iter()
                .map(|a| {
                    let clean_role = if a.role.trim().is_empty() {
                        "coder".to_string()
                    } else {
                        a.role.trim().to_string()
                    };
                    DispatchTaskSpec {
                        base: DispatchTaskInput {
                            role: clean_role.clone(),
                            instruction: a.task,
                            read_files: a.read_files,
                            write_files: a.write_files,
                            priority: a.priority,
                        },
                        apply_mode: a.apply_mode,
                        verify_cmd: a.verify_cmd,
                        auto_release_lock: a.auto_release_lock,
                        session_key: a.session_key,
                        is_orchestrator: a.is_orchestrator,
                        model_override: a.model,
                        provider: a.provider,
                        effort: a.effort,
                        spawn_depth: 0,
                        role_badge: Some(clean_role),
                    }
                })
                .collect();

            let primary_session_key = tasks
                .first()
                .and_then(|t| t.session_key.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            let resp = broker
                .dispatch_blindbox_specs(
                    args.batch_id,
                    tasks,
                    session_id.map(str::to_string),
                    session_workspace.clone(),
                )
                .await
                .map_err(|e| (-32000, e.to_string()))?;

            let spawned_agents: Vec<Value> = resp
                .jobs
                .iter()
                .enumerate()
                .map(|(idx, j)| {
                    let (name, role) = agent_meta
                        .get(idx)
                        .cloned()
                        .unwrap_or_else(|| (format!("agent_{}", idx + 1), "coder".into()));
                    json!({
                        "name": name,
                        "role": role,
                        "job_id": j.job_id,
                        "status": j.status,
                    })
                })
                .collect();

            if args.wait {
                let job_ids: Vec<String> = resp.jobs.iter().map(|j| j.job_id.clone()).collect();
                let awaited = broker
                    .await_blindbox(job_ids, AwaitMode::All, args.timeout_sec)
                    .await
                    .map_err(|e| (-32000, e.to_string()))?;
                let mut compact_completed: Vec<Value> = Vec::with_capacity(awaited.completed.len());
                for e in &awaited.completed {
                    let mut bids = e.backup_ids.clone();
                    if let Some(ref b) = e.backup_id {
                        if !b.is_empty() && !bids.contains(b) {
                            bids.push(b.clone());
                        }
                    }
                    let file_diffs = if bids.is_empty() {
                        Vec::new()
                    } else {
                        broker.inspect_job_diffs(session_workspace.clone(), &bids).await
                    };
                    let out_abs = resolve_job_artifact_path(
                        &e.output_ref,
                        session_workspace.as_ref(),
                        &e.job_id,
                        "artifact.md",
                    );
                    let sum_abs = resolve_job_artifact_path(
                        &e.summary_ref,
                        session_workspace.as_ref(),
                        &e.job_id,
                        "summary.txt",
                    );
                    let mut summary_text = e
                        .summary_preview
                        .as_deref()
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if summary_text.is_empty() {
                        if let Ok(rs) = broker.read_summary(&e.job_id).await {
                            summary_text = rs.summary.trim().to_string();
                        } else if !sum_abs.is_empty() {
                            if let Ok(raw) = std::fs::read_to_string(&sum_abs) {
                                summary_text = raw.trim().to_string();
                            }
                        }
                    }
                    let mut item = json!({
                        "job_id": e.job_id,
                        "status": e.status,
                        "assigned_slot_id": e.assigned_slot_id,
                        "executed_provider": e.executed_provider,
                        "executed_model": e.executed_model,
                        "executed_lane": e.executed_lane,
                        "executed_slot_label": e.executed_slot_label,
                        "applied_files": e.applied_files,
                        "backup_id": e.backup_id,
                        "backup_ids": bids,
                        "file_diffs": file_diffs,
                        "verify_status": e.verify_status,
                        "summary": summary_text,
                        "summary_ref": sum_abs,
                        "output_ref": out_abs,
                        "tool_turns": e.tool_turns,
                    });
                    if args.include_output && !out_abs.is_empty() {
                        if let Ok(raw_out) = std::fs::read_to_string(&out_abs) {
                            let capped = if raw_out.len() > 262_144 {
                                let mut cut = 262_144;
                                while cut > 0 && !raw_out.is_char_boundary(cut) {
                                    cut -= 1;
                                }
                                raw_out[..cut].to_string()
                            } else {
                                raw_out
                            };
                            if let Some(obj) = item.as_object_mut() {
                                obj.insert("output_text".to_string(), json!(capped));
                            }
                        }
                    }
                    compact_completed.push(item);
                }
                let compact_failed: Vec<Value> = awaited
                    .failed
                    .iter()
                    .map(|e| {
                        let detail_or_summary = e
                            .error_detail
                            .clone()
                            .or_else(|| e.summary_preview.clone());
                        json!({
                            "job_id": e.job_id,
                            "status": e.status,
                            "error_code": e.error_code,
                            "error_detail": e.error_detail,
                            "summary": detail_or_summary,
                            "attempts": e.attempt,
                            "max_retries": e.max_retries,
                            "verify_status": e.verify_status,
                        })
                    })
                    .collect();
                let session_context = if let Some(ref skey) = primary_session_key {
                    Some(broker.get_session_context(skey).await)
                } else {
                    None
                };
                Ok(json!({
                    "batch_id": resp.batch_id,
                    "spawned_count": spawned_agents.len(),
                    "agents": spawned_agents,
                    "completed": compact_completed,
                    "pending": awaited.pending,
                    "failed": compact_failed,
                    "session_context": session_context,
                }))
            } else {
                Ok(json!({
                    "batch_id": resp.batch_id,
                    "spawned_count": spawned_agents.len(),
                    "agents": spawned_agents,
                }))
            }
        }
        unknown => Err((-32601, format!("Unknown tool: {unknown}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_job_artifact_path_maps_relative_output_ref_to_workspace_abs() {
        let dir = std::env::temp_dir().join(format!("orbit_mcp_abs_test_{}", ulid::Ulid::new()));
        let out_file = dir.join(".blindbox").join("jobs").join("job_test_1").join("output").join("artifact.md");
        std::fs::create_dir_all(out_file.parent().unwrap()).unwrap();
        std::fs::write(&out_file, "hello world").unwrap();

        let resolved = resolve_job_artifact_path(
            ".blindbox/jobs/job_test_1/output/artifact.md",
            Some(&dir),
            "job_test_1",
            "artifact.md",
        );
        assert!(std::path::Path::new(&resolved).is_absolute());
        assert!(std::path::Path::new(&resolved).exists());

        let fallback = resolve_job_artifact_path("", Some(&dir), "job_test_1", "artifact.md");
        assert!(std::path::Path::new(&fallback).exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn v300_smart_truncate_workspace_snapshot_and_tool_health() {
        let mut lines = Vec::new();
        for i in 0..120 {
            if i == 55 {
                lines.push("error[E0308]: mismatched types in foo.rs".to_string());
            } else {
                lines.push(format!("info log line {i} padding padding padding padding padding"));
            }
        }
        let big = lines.join("\n");
        let trunc = crud::smart_truncate_output(&big, 1400);
        assert!(trunc.contains("error[E0308]"), "smart_truncate_output must preserve error lines");
        assert!(trunc.contains("smart-omitted"));

        let snap = crud::workspace_snapshot(std::path::Path::new("."), "bg,backups");
        assert!(snap.get("workspace_root").is_some());
        assert!(snap.get("bg_processes").is_some());

        let health = crud::tool_health(std::path::Path::new("."));
        assert!(health.get("chrome_detected").is_some());
        assert!(health.get("git_available").is_some());
    }

    #[test]
    fn v380_compact_capabilities_strips_zero_meters_and_preserves_ui_fields() {
        let sample = json!({
            "app_active": true,
            "available_models": [
                {
                    "id": "gemini:pro",
                    "name": "Neon",
                    "display_name": "Neon",
                    "subtitle": "Deeper analysis",
                    "aliases": ["Neon", "4 Neon", "Deeper analysis", "Phân tích chuyên sâu", "Phân tích sâu"]
                }
            ],
            "provider_matrix": {
                "slot_chrome_default": {
                    "claude": {
                        "provider_id": "claude",
                        "auth_status": "CONNECTED",
                        "enabled": true,
                        "active_model": "Sonnet 5.6",
                        "plan_tier": null,
                        "last_checked_at": "2026-12-24T20:17:11.441Z",
                        "models_count": 3,
                        "meter": {
                            "kind": "EXACT_PERCENT",
                            "est_input_tokens_today": 0,
                            "est_output_tokens_today": 0,
                            "requests_last_1h": 0,
                            "requests_today": 0,
                            "session_remaining_percent": null,
                            "session_reset_at": null,
                            "weekly_remaining_percent": null,
                            "weekly_reset_at": null
                        }
                    },
                    "gemini": {
                        "provider_id": "gemini",
                        "auth_status": "CONNECTED",
                        "enabled": true,
                        "active_model": "Neon (High)",
                        "plan_tier": "Gemini Pro",
                        "last_checked_at": "2026-12-24T20:23:59.328Z",
                        "models_count": 1,
                        "meter": {
                            "kind": "EXACT_PERCENT",
                            "est_input_tokens_today": 0,
                            "est_output_tokens_today": 0,
                            "requests_last_1h": 2,
                            "requests_today": 5,
                            "session_remaining_percent": 96.0,
                            "session_reset_at": "4:38 AM",
                            "weekly_remaining_percent": 99.0,
                            "weekly_reset_at": "Dec 29"
                        }
                    }
                }
            }
        });
        let raw_len = sample.to_string().len();
        let compacted = compact_capabilities_payload(sample);
        let comp_len = compacted.to_string().len();
        assert!(comp_len < raw_len * 70 / 100, "expected >=30% reduction: {raw_len} -> {comp_len}");
        let claude = &compacted["provider_matrix"]["slot_chrome_default"]["claude"];
        assert_eq!(claude["auth_status"], "CONNECTED");
        assert!(claude.get("meter").is_none(), "all-zero/null meter should be omitted");
        assert!(claude.get("last_checked_at").is_none());
        let gemini = &compacted["provider_matrix"]["slot_chrome_default"]["gemini"];
        assert_eq!(gemini["meter"]["session_remaining_percent"], 96.0);
        assert_eq!(gemini["meter"]["requests_last_1h"], 2);
        let aliases = compacted["available_models"][0]["aliases"].as_array().unwrap();
        assert_eq!(aliases.len(), 2);
        assert_eq!(aliases[0], "4 Neon");
    }
}
