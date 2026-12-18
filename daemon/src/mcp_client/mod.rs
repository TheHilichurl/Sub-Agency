use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct McpServerConfig {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct McpConfigFile {
    #[serde(default, alias = "mcpServers", alias = "mcp_servers")]
    pub mcp_servers: BTreeMap<String, McpServerConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpToolSpec {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(Debug, Clone)]
pub struct McpPresetSpec {
    pub id: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub command: &'static str,
    pub args: &'static [&'static str],
    pub env_key: Option<&'static str>,
    pub env_hint: &'static str,
}

pub fn recommended_mcp_presets() -> Vec<McpPresetSpec> {
    vec![
        McpPresetSpec {
            id: "playwright",
            title: "Playwright Browser QA",
            description: "Inspect live web apps (DOM, console errors, network) — separate from Zero-CDP Chrome workers.",
            command: "npx",
            args: &["-y", "@playwright/mcp@latest"],
            env_key: None,
            env_hint: "",
        },
        McpPresetSpec {
            id: "github",
            title: "GitHub PR & Issues",
            description: "Create PRs, inspect diffs, manage issues & repo reviews remotely.",
            command: "npx",
            args: &["-y", "@modelcontextprotocol/server-github"],
            env_key: Some("GITHUB_PERSONAL_ACCESS_TOKEN"),
            env_hint: "ghp_... (GitHub PAT)",
        },
        McpPresetSpec {
            id: "memory",
            title: "Persistent Memory Graph",
            description: "Structured knowledge graph & persistent state across sessions.",
            command: "npx",
            args: &["-y", "@modelcontextprotocol/server-memory"],
            env_key: None,
            env_hint: "",
        },
        McpPresetSpec {
            id: "fetch",
            title: "Markdown Web Fetch",
            description: "Clean web documentation & API schema fetcher.",
            command: "npx",
            args: &["-y", "@modelcontextprotocol/server-fetch"],
            env_key: None,
            env_hint: "",
        },
    ]
}

pub fn read_global_mcp_config_map() -> BTreeMap<String, McpServerConfig> {
    let path = default_global_mcp_config_path();
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return BTreeMap::new();
    };
    serde_json::from_str::<McpConfigFile>(&raw)
        .map(|f| f.mcp_servers)
        .unwrap_or_default()
}

pub fn toggle_global_mcp_preset(
    preset_id: &str,
    enable: bool,
    env_val_opt: Option<&str>,
) -> Result<PathBuf, String> {
    let Some(spec) = recommended_mcp_presets().into_iter().find(|p| p.id == preset_id) else {
        return Err(format!("Unknown MCP preset '{preset_id}'"));
    };
    let path = ensure_default_mcp_config_file();
    let mut map = read_global_mcp_config_map();
    if enable {
        let mut env = BTreeMap::new();
        if let Some(k) = spec.env_key {
            let clean_val = env_val_opt.unwrap_or("").trim();
            if !clean_val.is_empty() {
                env.insert(k.to_string(), clean_val.to_string());
            } else if let Some(existing) = map.get(spec.id).and_then(|c| c.env.get(k)) {
                env.insert(k.to_string(), existing.clone());
            }
        }
        map.insert(
            spec.id.to_string(),
            McpServerConfig {
                command: spec.command.to_string(),
                args: spec.args.iter().map(|s| (*s).to_string()).collect(),
                env,
                cwd: None,
                disabled: false,
            },
        );
    } else if let Some(existing) = map.get_mut(spec.id) {
        existing.disabled = true;
    }
    let out = serde_json::json!({ "mcpServers": map });
    let pretty = serde_json::to_string_pretty(&out).map_err(|e| e.to_string())?;
    std::fs::write(&path, pretty).map_err(|e| format!("failed to write {}: {e}", path.display()))?;
    Ok(path)
}

pub fn default_global_mcp_config_path() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidate = dir.join("config").join("mcp_servers.json");
            if candidate.exists() || dir.join("config").is_dir() {
                return candidate;
            }
        }
    }
    let orbit_cfg = PathBuf::from(r"C:\OrbitAgents\config\mcp_servers.json");
    if orbit_cfg.parent().map(|p| p.exists()).unwrap_or(false) {
        return orbit_cfg;
    }
    PathBuf::from(r"C:\SubAgentsBridge\config\mcp_servers.json")
}

pub fn ensure_default_mcp_config_file() -> PathBuf {
    let path = default_global_mcp_config_path();
    if !path.exists() {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let template = r#"{
  "mcpServers": {}
}
"#;
        let _ = std::fs::write(&path, template);
    }
    path
}

/// Discovers & merges configured external stdio MCP servers from:
/// 1. Global: `C:\SubAgentsBridge\config\mcp_servers.json`
/// 2. User home: `%USERPROFILE%\.orbitagents\mcp_servers.json`
/// 3. Workspace: `<workspace>\.orbitmcp.json` and `<workspace>\.mcp.json`
pub fn load_configured_servers(workspace_root: &Path) -> BTreeMap<String, McpServerConfig> {
    let mut merged = BTreeMap::new();
    let mut candidates = vec![default_global_mcp_config_path()];
    if let Ok(profile) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        candidates.push(PathBuf::from(profile).join(".orbitagents").join("mcp_servers.json"));
    }
    candidates.push(workspace_root.join(".mcp.json"));
    candidates.push(workspace_root.join(".orbitmcp.json"));

    for p in candidates {
        if !p.is_file() {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&p) else {
            continue;
        };
        if let Ok(parsed) = serde_json::from_str::<McpConfigFile>(&raw) {
            for (name, cfg) in parsed.mcp_servers {
                let clean = name.trim().to_string();
                if clean.is_empty() || cfg.command.trim().is_empty() {
                    continue;
                }
                if cfg.disabled {
                    merged.remove(&clean);
                } else {
                    merged.insert(clean, cfg);
                }
            }
        }
    }
    merged
}

pub fn list_configured_server_names(workspace_root: &Path) -> Vec<String> {
    load_configured_servers(workspace_root).into_keys().collect()
}

struct LiveMcpProcess {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    stderr_tail: Arc<Mutex<String>>,
    next_id: u64,
    cached_tools: Vec<McpToolSpec>,
    config_sig: String,
}

impl LiveMcpProcess {
    async fn spawn_and_handshake(
        server_name: &str,
        cfg: &McpServerConfig,
        workspace_root: &Path,
    ) -> Result<Self, String> {
        let cmd_trim = cfg.command.trim();
        #[cfg(windows)]
        let mut command = {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let lower = cmd_trim.to_ascii_lowercase();
            // Only wrap .cmd/.bat script shims in cmd.exe /C; launch native .exe binaries (node, python)
            // directly so paths with spaces/quotes never break and kill_on_drop terminates cleanly!
            let needs_cmd_wrapper = !lower.ends_with(".exe")
                && !cmd_trim.contains('\\')
                && !cmd_trim.contains('/')
                && matches!(
                    lower.as_str(),
                    "npx" | "npm" | "pnpm" | "yarn" | "uvx" | "bunx"
                );
            let mut c = if needs_cmd_wrapper {
                let mut w = Command::new("cmd.exe");
                w.arg("/C").arg(cmd_trim);
                w
            } else {
                Command::new(cmd_trim)
            };
            c.args(&cfg.args);
            c.creation_flags(CREATE_NO_WINDOW);
            c
        };
        #[cfg(not(windows))]
        let mut command = {
            let mut c = Command::new(cmd_trim);
            c.args(&cfg.args);
            c
        };

        let work_dir = cfg
            .cwd
            .as_deref()
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .unwrap_or_else(|| workspace_root.to_path_buf());
        command
            .current_dir(&work_dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in &cfg.env {
            command.env(k, v);
        }

        let mut child = command
            .spawn()
            .map_err(|e| format!("failed to spawn MCP server '{server_name}' ({cmd_trim}): {e}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| format!("MCP server '{server_name}' missing stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| format!("MCP server '{server_name}' missing stdout"))?;
        let stderr_tail = Arc::new(Mutex::new(String::new()));
        if let Some(stderr) = child.stderr.take() {
            let tail_ref = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut line = String::new();
                while let Ok(n) = reader.read_line(&mut line).await {
                    if n == 0 {
                        break;
                    }
                    let mut g = tail_ref.lock().await;
                    g.push_str(&line);
                    if g.len() > 2048 {
                        let trim_to = g.len() - 1536;
                        let mut cut = trim_to;
                        while cut < g.len() && !g.is_char_boundary(cut) {
                            cut += 1;
                        }
                        g.drain(..cut);
                    }
                    line.clear();
                }
            });
        }

        let sig = format!(
            "{}|{}",
            work_dir.to_string_lossy(),
            serde_json::to_string(cfg).unwrap_or_default()
        );
        let mut proc = Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            stderr_tail,
            next_id: 1,
            cached_tools: Vec::new(),
            config_sig: sig,
        };

        // 1. JSON-RPC 2.0 MCP initialize handshake
        let _init_res = proc
            .rpc_call(
                "initialize",
                json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {
                        "name": "orbitagents",
                        "version": crate::APP_VERSION
                    }
                }),
                20,
            )
            .await
            .map_err(|e| format!("MCP '{server_name}' initialize failed: {e}"))?;

        // 2. Send notifications/initialized
        let notif = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        });
        let mut line = serde_json::to_string(&notif).unwrap_or_default();
        line.push('\n');
        proc.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("MCP '{server_name}' initialized notif failed: {e}"))?;
        let _ = proc.stdin.flush().await;

        // 3. Fetch & cache tools/list
        if let Ok(res) = proc.rpc_call("tools/list", json!({}), 15).await {
            if let Some(arr) = res.get("tools").and_then(|v| v.as_array()) {
                proc.cached_tools = arr
                    .iter()
                    .filter_map(|t| {
                        let name = t.get("name")?.as_str()?.to_string();
                        let description = t
                            .get("description")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let input_schema = t
                            .get("inputSchema")
                            .cloned()
                            .unwrap_or_else(|| json!({"type": "object"}));
                        Some(McpToolSpec {
                            name,
                            description,
                            input_schema,
                        })
                    })
                    .collect();
            }
        }

        Ok(proc)
    }

    async fn rpc_call(&mut self, method: &str, params: Value, timeout_sec: u64) -> Result<Value, String> {
        let req_id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);

        let payload = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": params
        });
        let mut raw = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        raw.push('\n');
        self.stdin
            .write_all(raw.as_bytes())
            .await
            .map_err(|e| format!("write error: {e}"))?;
        self.stdin
            .flush()
            .await
            .map_err(|e| format!("flush error: {e}"))?;

        let read_fut = async {
            let mut line = String::new();
            loop {
                line.clear();
                let n = self
                    .stdout
                    .read_line(&mut line)
                    .await
                    .map_err(|e| format!("read error: {e}"))?;
                if n == 0 {
                    // Yield briefly so stderr reader finishes capturing the final crash line
                    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                    let err_tail = self.stderr_tail.lock().await.trim().to_string();
                    if err_tail.is_empty() {
                        return Err("MCP server closed stdout unexpectedly".to_string());
                    }
                    let short: String = err_tail.chars().take(360).collect();
                    return Err(format!("MCP server closed stdout unexpectedly — stderr: {short}"));
                }
                let trimmed = line.trim();
                if trimmed.is_empty() || !trimmed.starts_with('{') {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                // Skip server notifications (messages without matching id)
                let Some(id_val) = val.get("id") else {
                    continue;
                };
                let matches = id_val.as_u64() == Some(req_id)
                    || id_val.as_str().and_then(|s| s.parse::<u64>().ok()) == Some(req_id);
                if !matches {
                    continue;
                }
                if let Some(err) = val.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("MCP error");
                    return Err(format!("{msg} ({err})"));
                }
                return Ok(val.get("result").cloned().unwrap_or(Value::Null));
            }
        };

        tokio::time::timeout(std::time::Duration::from_secs(timeout_sec), read_fut)
            .await
            .map_err(|_| format!("MCP call '{method}' timed out after {timeout_sec}s"))?
    }

    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    async fn terminate(&mut self) {
        #[cfg(windows)]
        if let Some(pid) = self.child.id() {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
        }
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

pub struct McpClientHub {
    sessions: Mutex<HashMap<String, Arc<Mutex<LiveMcpProcess>>>>,
}

impl McpClientHub {
    fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
        }
    }

    fn session_key(workspace_root: &Path, server_name: &str) -> String {
        let canon = std::fs::canonicalize(workspace_root)
            .unwrap_or_else(|_| workspace_root.to_path_buf());
        format!("{}::{}", canon.to_string_lossy(), server_name)
    }

    async fn get_or_spawn(
        &self,
        server_name: &str,
        cfg: &McpServerConfig,
        workspace_root: &Path,
    ) -> Result<Arc<Mutex<LiveMcpProcess>>, String> {
        let work_dir = cfg
            .cwd
            .as_deref()
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .unwrap_or_else(|| workspace_root.to_path_buf());
        let sig = format!(
            "{}|{}",
            work_dir.to_string_lossy(),
            serde_json::to_string(cfg).unwrap_or_default()
        );
        let key = Self::session_key(workspace_root, server_name);
        let existing = {
            let guard = self.sessions.lock().await;
            guard.get(&key).cloned()
        };
        if let Some(sess_arc) = existing {
            let mut proc = sess_arc.lock().await;
            if proc.config_sig == sig && proc.is_alive() {
                drop(proc);
                return Ok(sess_arc);
            }
            proc.terminate().await;
        }
        let fresh = LiveMcpProcess::spawn_and_handshake(server_name, cfg, workspace_root).await?;
        let arc = Arc::new(Mutex::new(fresh));
        let mut guard = self.sessions.lock().await;
        guard.insert(key, Arc::clone(&arc));
        Ok(arc)
    }

    async fn invalidate_session(&self, workspace_root: &Path, server_name: &str) {
        let key = Self::session_key(workspace_root, server_name);
        let removed = {
            let mut guard = self.sessions.lock().await;
            guard.remove(&key)
        };
        if let Some(sess) = removed {
            let mut proc = sess.lock().await;
            proc.terminate().await;
        }
    }

    pub async fn list_tools_formatted(
        &self,
        workspace_root: &Path,
        server_filter: Option<&str>,
    ) -> String {
        let servers = load_configured_servers(workspace_root);
        if servers.is_empty() {
            let cfg_path = ensure_default_mcp_config_file();
            return format!(
                "\n--- MCP_LIST: 0 external MCP servers configured (add servers to '{}' or '<workspace>/.orbitmcp.json') ---\n",
                cfg_path.display()
            );
        }

        let filtered: Vec<(String, McpServerConfig)> = servers
            .into_iter()
            .filter(|(name, _)| match server_filter {
                Some(f) if !f.trim().is_empty() => name.eq_ignore_ascii_case(f.trim()),
                _ => true,
            })
            .collect();

        // Query all matching external MCP servers in parallel so N servers initialize in 1x latency!
        let mut futs = Vec::with_capacity(filtered.len());
        for (name, cfg) in filtered {
            let ws = workspace_root.to_path_buf();
            futs.push(async move {
                let mut block = String::new();
                match self.get_or_spawn(&name, &cfg, &ws).await {
                    Ok(sess) => {
                        let proc = sess.lock().await;
                        block.push_str(&format!("[server: {name}] ({} tool(s))\n", proc.cached_tools.len()));
                        for t in proc.cached_tools.iter().take(40) {
                            let required_set: std::collections::HashSet<&str> = t
                                .input_schema
                                .get("required")
                                .and_then(|v| v.as_array())
                                .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect())
                                .unwrap_or_default();
                            let param_specs: Vec<String> = t
                                .input_schema
                                .get("properties")
                                .and_then(|v| v.as_object())
                                .map(|obj| {
                                    obj.iter()
                                        .map(|(k, schema)| {
                                            let star = if required_set.contains(k.as_str()) { "*" } else { "" };
                                            let ty = schema
                                                .get("type")
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("any");
                                            format!("{k}{star}:{ty}")
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            let desc: String = t.description.chars().take(120).collect();
                            block.push_str(&format!(
                                "  - {}({}) : {}\n",
                                t.name,
                                param_specs.join(", "),
                                desc
                            ));
                        }
                    }
                    Err(e) => {
                        block.push_str(&format!("[server: {name}] ERROR: {e}\n"));
                    }
                }
                block
            });
        }

        let mut out = String::from("\n--- MCP_LIST ---\n");
        let blocks = futures_util_join_all(futs).await;
        for b in blocks {
            out.push_str(&b);
        }
        out
    }

    pub async fn call_tool_formatted(
        &self,
        workspace_root: &Path,
        server: &str,
        tool: &str,
        args_json: &str,
    ) -> String {
        let servers = load_configured_servers(workspace_root);
        let Some(cfg) = servers.get(server) else {
            let avail: Vec<String> = servers.keys().cloned().collect();
            return format!(
                "\n--- MCP_CALL {server}.{tool} ERROR: unknown MCP server '{server}' (available: {:?}) ---\n",
                avail
            );
        };
        let clean_json = crate::crud::strip_markdown_autolinks(args_json.trim());
        let args_val: Value = if clean_json.is_empty() {
            json!({})
        } else {
            match serde_json::from_str(&clean_json) {
                Ok(v) => v,
                Err(e) => {
                    return format!(
                        "\n--- MCP_CALL {server}.{tool} ERROR: invalid JSON arguments: {e} ---\n"
                    );
                }
            }
        };

        let mut last_err = String::new();
        for attempt in 0..2 {
            let sess = match self.get_or_spawn(server, cfg, workspace_root).await {
                Ok(s) => s,
                Err(e) => return format!("\n--- MCP_CALL {server}.{tool} ERROR: {e} ---\n"),
            };

            let res = {
                let mut proc = sess.lock().await;
                proc.rpc_call(
                    "tools/call",
                    json!({ "name": tool, "arguments": args_val }),
                    45,
                )
                .await
            };

            match res {
                Ok(val) => {
                    let text = format_mcp_content(&val);
                    let compact = crate::crud::compress_cmd_output(&text, 3000, 6000);
                    return format!("\n--- MCP_CALL {server}.{tool} ---\n{compact}\n");
                }
                Err(e) => {
                    last_err = e.clone();
                    let is_broken = e.contains("closed stdout") || e.contains("write error") || e.contains("flush error");
                    if attempt == 0 && is_broken {
                        self.invalidate_session(workspace_root, server).await;
                        continue;
                    }
                    break;
                }
            }
        }
        format!("\n--- MCP_CALL {server}.{tool} ERROR: {last_err} ---\n")
    }

    pub async fn read_resource_formatted(
        &self,
        workspace_root: &Path,
        server: &str,
        uri: &str,
    ) -> String {
        let servers = load_configured_servers(workspace_root);
        let Some(cfg) = servers.get(server) else {
            return format!(
                "\n--- MCP_READ_RESOURCE {server} ERROR: unknown MCP server '{server}' ---\n"
            );
        };
        let clean_uri = crate::crud::strip_markdown_autolinks(uri.trim());
        let mut last_err = String::new();
        for attempt in 0..2 {
            let sess = match self.get_or_spawn(server, cfg, workspace_root).await {
                Ok(s) => s,
                Err(e) => return format!("\n--- MCP_READ_RESOURCE {server} ERROR: {e} ---\n"),
            };
            let res = {
                let mut proc = sess.lock().await;
                proc.rpc_call("resources/read", json!({ "uri": clean_uri }), 30)
                    .await
            };
            match res {
                Ok(val) => {
                    let text = format_mcp_content(&val);
                    let compact = crate::crud::compress_cmd_output(&text, 3000, 6000);
                    return format!("\n--- MCP_READ_RESOURCE {server} '{clean_uri}' ---\n{compact}\n");
                }
                Err(e) => {
                    last_err = e.clone();
                    let is_broken = e.contains("closed stdout") || e.contains("write error") || e.contains("flush error");
                    if attempt == 0 && is_broken {
                        self.invalidate_session(workspace_root, server).await;
                        continue;
                    }
                    break;
                }
            }
        }
        format!("\n--- MCP_READ_RESOURCE {server} '{clean_uri}' ERROR: {last_err} ---\n")
    }

    /// v2.0.0 MCP Health Monitor: reports configured servers, alive/cold/dead status, handshake latency, and cached tool count.
    pub async fn health_report_formatted(
        &self,
        workspace_root: &Path,
        server_filter: Option<&str>,
    ) -> String {
        let servers = load_configured_servers(workspace_root);
        if servers.is_empty() {
            return "\n--- MCP_HEALTH: no external MCP servers configured ---\n".to_string();
        }
        let mut lines = Vec::new();
        for (name, cfg) in &servers {
            if let Some(f) = server_filter {
                let fl = f.trim();
                if !fl.is_empty() && !name.eq_ignore_ascii_case(fl) {
                    continue;
                }
            }
            let t0 = std::time::Instant::now();
            match self.get_or_spawn(name, cfg, workspace_root).await {
                Ok(sess) => {
                    let proc = sess.lock().await;
                    let ms = t0.elapsed().as_millis();
                    let tools = proc.cached_tools.len();
                    lines.push(format!(
                        "- {name}: ALIVE ({ms}ms, {tools} cached tool(s), cmd=`{}`)",
                        cfg.command
                    ));
                }
                Err(e) => {
                    let ms = t0.elapsed().as_millis();
                    lines.push(format!("- {name}: DEAD ({ms}ms) — {e}"));
                }
            }
        }
        if lines.is_empty() {
            return format!(
                "\n--- MCP_HEALTH: server '{}' not found ---\n",
                server_filter.unwrap_or("")
            );
        }
        format!("\n--- MCP_HEALTH ({} server(s)) ---\n{}\n", lines.len(), lines.join("\n"))
    }

    /// v2.0.0 MCP Reconnect: cleanly terminates and respawns one or all external MCP servers.
    pub async fn reconnect_formatted(
        &self,
        workspace_root: &Path,
        server_filter: Option<&str>,
    ) -> String {
        let servers = load_configured_servers(workspace_root);
        if servers.is_empty() {
            return "\n--- MCP_RECONNECT: no external MCP servers configured ---\n".to_string();
        }
        let mut lines = Vec::new();
        for (name, cfg) in &servers {
            if let Some(f) = server_filter {
                let fl = f.trim();
                if !fl.is_empty() && !fl.eq_ignore_ascii_case("all") && !name.eq_ignore_ascii_case(fl) {
                    continue;
                }
            }
            self.invalidate_session(workspace_root, name).await;
            let t0 = std::time::Instant::now();
            match self.get_or_spawn(name, cfg, workspace_root).await {
                Ok(sess) => {
                    let proc = sess.lock().await;
                    let ms = t0.elapsed().as_millis();
                    lines.push(format!(
                        "- {name}: RECONNECTED ({ms}ms, {} tool(s))",
                        proc.cached_tools.len()
                    ));
                }
                Err(e) => {
                    lines.push(format!("- {name}: RECONNECT FAILED — {e}"));
                }
            }
        }
        if lines.is_empty() {
            return format!(
                "\n--- MCP_RECONNECT: server '{}' not found ---\n",
                server_filter.unwrap_or("")
            );
        }
        format!("\n--- MCP_RECONNECT ---\n{}\n", lines.join("\n"))
    }

    pub async fn shutdown_all(&self) -> usize {
        let mut guard = self.sessions.lock().await;
        let drained: Vec<(String, Arc<Mutex<LiveMcpProcess>>)> = guard.drain().collect();
        drop(guard);
        let n = drained.len();
        for (_, sess) in drained {
            let mut proc = sess.lock().await;
            proc.terminate().await;
        }
        n
    }
}

async fn futures_util_join_all<F: std::future::Future>(futs: Vec<F>) -> Vec<F::Output> {
    use std::task::{Context, Poll};
    struct JoinAll<F: std::future::Future> {
        items: Vec<(Option<std::pin::Pin<Box<F>>>, Option<F::Output>)>,
    }
    impl<F: std::future::Future> Unpin for JoinAll<F> {}
    impl<F: std::future::Future> std::future::Future for JoinAll<F> {
        type Output = Vec<F::Output>;
        fn poll(self: std::pin::Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
            let this = self.get_mut();
            let mut all_done = true;
            for (fut_opt, out_opt) in &mut this.items {
                if let Some(fut) = fut_opt.as_mut() {
                    match fut.as_mut().poll(cx) {
                        Poll::Ready(val) => {
                            *out_opt = Some(val);
                            *fut_opt = None;
                        }
                        Poll::Pending => {
                            all_done = false;
                        }
                    }
                }
            }
            if all_done {
                let res = this
                    .items
                    .iter_mut()
                    .filter_map(|(_, o)| o.take())
                    .collect();
                Poll::Ready(res)
            } else {
                Poll::Pending
            }
        }
    }
    JoinAll {
        items: futs.into_iter().map(|f| (Some(Box::pin(f)), None)).collect(),
    }
    .await
}

fn format_mcp_content(val: &Value) -> String {
    let is_err = val.get("isError").and_then(|v| v.as_bool()).unwrap_or(false);
    let prefix = if is_err { "[MCP TOOL ERROR] " } else { "" };
    if let Some(arr) = val.get("content").and_then(|v| v.as_array()) {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(txt) = item.get("text").and_then(|v| v.as_str()) {
                parts.push(txt.to_string());
            } else if item.get("type").and_then(|v| v.as_str()) == Some("image") {
                let len = item
                    .get("data")
                    .and_then(|v| v.as_str())
                    .map(|s| s.len())
                    .unwrap_or(0);
                parts.push(format!("[mcp image data omitted: {len} b64 chars]"));
            } else {
                parts.push(item.to_string());
            }
        }
        return format!("{prefix}{}", parts.join("\n"));
    }
    if let Some(arr) = val.get("contents").and_then(|v| v.as_array()) {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(txt) = item.get("text").and_then(|v| v.as_str()) {
                parts.push(txt.to_string());
            } else {
                parts.push(item.to_string());
            }
        }
        return format!("{prefix}{}", parts.join("\n"));
    }
    format!("{prefix}{}", serde_json::to_string_pretty(val).unwrap_or_else(|_| val.to_string()))
}

pub fn global_mcp_hub() -> &'static McpClientHub {
    static HUB: OnceLock<McpClientHub> = OnceLock::new();
    HUB.get_or_init(McpClientHub::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[tokio::test]
    async fn test_external_stdio_mcp_client_handshake_list_and_call() {
        let tmp = TempDir::new().unwrap();
        let ws = tmp.path();

        // Create a tiny real stdio JSON-RPC 2.0 MCP server in Node.js
        let server_js = r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return;
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-mcp', version: '1.0' } }
    }) + '\n');
  } else if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { tools: [{ name: 'add_nums', description: 'Adds two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } }] }
    }) + '\n');
  } else if (req.method === 'tools/call') {
    const a = Number(req.params?.arguments?.a || 0);
    const b = Number(req.params?.arguments?.b || 0);
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { content: [{ type: 'text', text: 'SUM=' + (a + b) }] }
    }) + '\n');
  }
});
"#;
        let script_path = ws.join("mock_mcp.js");
        std::fs::write(&script_path, server_js).unwrap();

        let cfg = json!({
            "mcpServers": {
                "math": {
                    "command": "node",
                    "args": [script_path.to_string_lossy().to_string()]
                }
            }
        });
        std::fs::write(ws.join(".orbitmcp.json"), serde_json::to_string_pretty(&cfg).unwrap()).unwrap();

        let names = list_configured_server_names(ws);
        assert!(names.contains(&"math".to_string()));

        let hub = McpClientHub::new();
        let listed = hub.list_tools_formatted(ws, Some("math")).await;
        assert!(listed.contains("add_nums"), "Expected add_nums in list: {listed}");

        let called = hub
            .call_tool_formatted(ws, "math", "add_nums", r#"{"a":17,"b":25}"#)
            .await;
        assert!(called.contains("SUM=42"), "Expected SUM=42 in call: {called}");

        let health = hub.health_report_formatted(ws, Some("math")).await;
        assert!(health.contains("ALIVE"), "Expected ALIVE in health report: {health}");
        assert!(health.contains("1 cached tool(s)"), "Expected 1 cached tool(s) in health report: {health}");

        let reconn = hub.reconnect_formatted(ws, Some("math")).await;
        assert!(reconn.contains("RECONNECTED"), "Expected RECONNECTED in reconnect: {reconn}");
        let called2 = hub
            .call_tool_formatted(ws, "math", "add_nums", r#"{"a":3,"b":4}"#)
            .await;
        assert!(called2.contains("SUM=7"), "Expected SUM=7 after reconnect: {called2}");

        let stopped = hub.shutdown_all().await;
        assert_eq!(stopped, 1);

        let presets = recommended_mcp_presets();
        assert_eq!(presets.len(), 4);
        assert!(presets.iter().any(|p| p.id == "playwright"));
    }
}
