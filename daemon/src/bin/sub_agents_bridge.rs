#![cfg_attr(windows, windows_subsystem = "windows")]

use blindbox_broker::blindbox::gc::BlindboxGc;
use blindbox_broker::blindbox::BlindboxPackager;
use blindbox_broker::bootstrap::{
    candidate_antigravity_mcp_paths, clear_saved_install_root, default_c_drive_install_root,
    global_gemini_rules_path, needs_first_run_folder_setup, resolve_app_data_dir,
    run_zero_touch_bootstrap, sync_global_auto_mcp_rule, sync_windows_startup,
    unpatch_mcp_config_file,
};
use blindbox_broker::broker::models::SlotRuntime;
use blindbox_broker::broker::{BoxFuture, Broker, BrokerEvent, SlotLauncher};
use blindbox_broker::config::{ConfigManager, SlotDefinition, SlotsConfig};
use blindbox_broker::desktop::launcher::BrowserLauncher;
use blindbox_broker::desktop::native_ui::{
    run_native_ui_with_setup, BridgeUiService, InitialUiMode, NativeUiControl,
};
use blindbox_broker::desktop::tray::{
    signal_existing_instance_show_window, OperatorController, SingleInstanceGuard, SystemTrayHandle,
};
use blindbox_broker::desktop::virtual_desktop::VirtualDesktopManager;
use blindbox_broker::lock::FileLockManager;
use blindbox_broker::mcp::{
    standby_initialize_response_json, standby_offline_tool_response_json,
    standby_tools_list_response_json, start_mcp_named_pipe_server, DEFAULT_MCP_PIPE_NAME,
};
use blindbox_broker::native_msg::framing::{
    read_native_frame, write_native_frame, DEFAULT_MAX_NATIVE_FRAME_BYTES,
};
use blindbox_broker::native_msg::{
    uninstall_native_host_registry, NativeMessagingMultiplexer, DEFAULT_NATIVE_PIPE_NAME,
};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const MAX_BRIDGE_DOWNSTREAM_FRAME_BYTES: usize = 16 * 1024 * 1024;

struct ChromeSlotLauncher {
    config: Arc<ConfigManager>,
    extension_dir: PathBuf,
    recent_launches: std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>,
}

impl ChromeSlotLauncher {
    fn new(config: Arc<ConfigManager>, extension_dir: PathBuf) -> Self {
        Self {
            config,
            extension_dir,
            recent_launches: std::sync::Mutex::new(std::collections::HashMap::new()),
        }
    }
}

impl SlotLauncher for ChromeSlotLauncher {
    fn can_launch(&self) -> bool {
        std::env::var("BLINDBOX_NO_AUTO_LAUNCH").ok().as_deref() != Some("1")
            && std::env::var("BLINDBOX_NO_TRAY").ok().as_deref() != Some("1")
    }

    fn launch_slot<'a>(&'a self, slot: &'a SlotRuntime) -> BoxFuture<'a, Result<(), String>> {
        let cfg = Arc::clone(&self.config);
        let ext_dir = self.extension_dir.clone();
        // Per-profile 45s launch cooldown: prevents spawning duplicate Chrome windows if a slot
        // briefly flickers Offline during MV3 extension reload or Service Worker restart!
        {
            if let Ok(mut map) = self.recent_launches.lock() {
                let now = std::time::Instant::now();
                let key = slot.profile_directory.to_ascii_lowercase();
                if let Some(prev) = map.get(&key) {
                    if now.duration_since(*prev) < std::time::Duration::from_secs(45) {
                        tracing::info!(
                            slot_id = %slot.slot_id,
                            profile = %slot.profile_directory,
                            "skipping duplicate Chrome launch within 45s cooldown"
                        );
                        return Box::pin(async { Ok(()) });
                    }
                }
                map.insert(key, now);
            }
        }
        let slot_def = SlotDefinition {
            slot_id: slot.slot_id.clone(),
            profile_directory: slot.profile_directory.clone(),
            role: slot.role.clone(),
            provider: blindbox_broker::config::infer_provider_from_url(Some(&slot.target_url)),
            proxy_url: slot.proxy_url.clone(),
            priority: slot.priority,
            enabled: slot.enabled,
            target_url: Some(slot.target_url.clone()),
        };

        Box::pin(async move {
            let sys = cfg.get().system;
            let user_data_dir = if !sys.browser_user_data_dir.trim().is_empty() {
                PathBuf::from(sys.browser_user_data_dir.trim())
            } else {
                BrowserLauncher::default_chrome_user_data_dir()
                    .ok_or_else(|| "Google Chrome User Data directory not found".to_string())?
            };

            let child = BrowserLauncher::launch_single_profile(
                &sys,
                &user_data_dir,
                &ext_dir,
                &slot_def,
                &[],
            )
            .map_err(|e| e.to_string())?;
            let pid = child.id();
            let width = sys.window_width;
            let height = sys.window_height;
            let vd_idx = sys.virtual_desktop_index;
            let hide_chrome = sys.hide_chrome_windows;
            tokio::spawn(async move {
                if hide_chrome {
                    let mut settled = 0u8;
                    for _ in 0..16 {
                        tokio::time::sleep(tokio::time::Duration::from_millis(200)).await;
                        let r = VirtualDesktopManager::set_worker_window_hidden(
                            pid, true, width, height,
                        );
                        VirtualDesktopManager::set_all_gemini_windows_hidden(true, width, height);
                        if r.windows_adjusted > 0 {
                            settled += 1;
                            if settled >= 2 {
                                break;
                            }
                        }
                    }
                } else {
                    tokio::time::sleep(tokio::time::Duration::from_millis(1200)).await;
                    let _ = VirtualDesktopManager::isolate_process_windows(
                        pid, width, height, vd_idx,
                    );
                }
            });
            Ok(())
        })
    }
}

fn rotate_log_if_oversized(log_path: &Path, max_bytes: u64) {
    if let Ok(meta) = std::fs::metadata(log_path) {
        if meta.len() > max_bytes {
            let mut backup = log_path.to_path_buf();
            backup.set_extension("jsonl.1");
            let _ = std::fs::remove_file(&backup);
            let _ = std::fs::rename(log_path, &backup);
        }
    }
}

fn init_logging(app_data_dir: &Path) {
    let logs_dir = app_data_dir.join("logs");
    let _ = std::fs::create_dir_all(&logs_dir);
    let log_path = logs_dir.join("bridge.jsonl");
    rotate_log_if_oversized(&log_path, 5 * 1024 * 1024);
    let log_file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path);

    if let Ok(file) = log_file {
        let _ = tracing_subscriber::fmt()
            .json()
            .with_writer(std::sync::Mutex::new(file))
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env()
                    .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
            )
            .try_init();
    }
}

#[cfg(windows)]
async fn connect_or_autostart_pipe(
    pipe_name: &str,
    timeout_secs: u64,
) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use std::os::windows::process::CommandExt;
    use tokio::net::windows::named_pipe::ClientOptions;

    const ERROR_FILE_NOT_FOUND: i32 = 2;
    const ERROR_PIPE_BUSY: i32 = 231;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let mut spawned = false;
    let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_secs(timeout_secs);

    loop {
        match ClientOptions::new().open(pipe_name) {
            Ok(client) => return Ok(client),
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                if tokio::time::Instant::now() >= deadline {
                    return Err(e);
                }
                tokio::time::sleep(tokio::time::Duration::from_millis(35)).await;
            }
            Err(e) if e.raw_os_error() == Some(ERROR_FILE_NOT_FOUND) => {
                let restarting_flag = resolve_app_data_dir().join("restarting.flag");
                if restarting_flag.exists() {
                    let is_fresh = std::fs::metadata(&restarting_flag)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.elapsed().ok())
                        .map(|d| d.as_secs() < 10)
                        .unwrap_or(false);
                    if is_fresh {
                        // Official foreground Restart App is in progress — do NOT race-spawn --background!
                        if tokio::time::Instant::now() >= deadline {
                            return Err(e);
                        }
                        tokio::time::sleep(tokio::time::Duration::from_millis(120)).await;
                        continue;
                    }
                    let _ = std::fs::remove_file(&restarting_flag);
                }
                let flag_path = resolve_app_data_dir().join("manual_quit.flag");
                if flag_path.exists() {
                    let content = std::fs::read_to_string(&flag_path).unwrap_or_default();
                    if content.trim() == "vscode_exit" {
                        // Stale VS Code exit marker must NEVER block Antigravity MCP auto-start!
                        let _ = std::fs::remove_file(&flag_path);
                    } else {
                        return Err(e);
                    }
                }
                if !spawned {
                    spawned = true;
                    let exe = std::env::current_exe()?;
                    let mut cmd = std::process::Command::new(exe);
                    cmd.arg("--background")
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .creation_flags(CREATE_NO_WINDOW);
                    let _ = cmd.spawn()?;
                }
                if tokio::time::Instant::now() >= deadline {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        format!("Timed out waiting for Sub-Agents_Bridge pipe {pipe_name}"),
                    ));
                }
                tokio::time::sleep(tokio::time::Duration::from_millis(70)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

async fn run_native_host_mode() -> Result<(), Box<dyn std::error::Error>> {
    let pipe_name = std::env::var("BLINDBOX_NATIVE_PIPE")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_NATIVE_PIPE_NAME.to_string());

    #[cfg(windows)]
    {
        let pipe = connect_or_autostart_pipe(&pipe_name, 5).await?;
        let (pipe_r, mut pipe_w) = tokio::io::split(pipe);
        let mut pipe_reader = BufReader::new(pipe_r);
        let mut stdin = BufReader::new(tokio::io::stdin());
        let mut stdout = tokio::io::stdout();

        let up = tokio::spawn(async move {
            while let Ok(Some(frame)) =
                read_native_frame(&mut stdin, DEFAULT_MAX_NATIVE_FRAME_BYTES).await
            {
                if write_native_frame(&mut pipe_w, &frame).await.is_err() {
                    break;
                }
            }
        });

        let down = tokio::spawn(async move {
            while let Ok(Some(frame)) =
                read_native_frame(&mut pipe_reader, MAX_BRIDGE_DOWNSTREAM_FRAME_BYTES).await
            {
                if write_native_frame(&mut stdout, &frame).await.is_err() {
                    break;
                }
            }
        });

        tokio::select! {
            _ = up => {}
            _ = down => {}
        }
    }

    #[cfg(not(windows))]
    {
        let _ = pipe_name;
    }
    Ok(())
}

fn resolve_session_workspace(args: &[String]) -> PathBuf {
    for i in 0..args.len() {
        if args[i] == "--workspace" {
            if let Some(p) = args.get(i + 1) {
                if !p.trim().is_empty() {
                    return PathBuf::from(p.trim());
                }
            }
        }
    }
    if let Ok(ws) = std::env::var("BLINDBOX_WORKSPACE") {
        if !ws.trim().is_empty() {
            return PathBuf::from(ws.trim());
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

#[cfg(windows)]
async fn try_connect_live_pipe(
    pipe_name: &str,
    session_ws: &Path,
) -> Option<(
    BufReader<tokio::io::ReadHalf<tokio::net::windows::named_pipe::NamedPipeClient>>,
    tokio::io::WriteHalf<tokio::net::windows::named_pipe::NamedPipeClient>,
)> {
    use tokio::net::windows::named_pipe::ClientOptions;

    const ERROR_PIPE_BUSY: i32 = 231;

    let mut attempts = 0usize;
    let client = loop {
        match ClientOptions::new().open(pipe_name) {
            Ok(c) => break c,
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && attempts < 10 => {
                attempts += 1;
                tokio::time::sleep(tokio::time::Duration::from_millis(35)).await;
            }
            Err(_) => return None,
        }
    };

    let (pipe_r, mut pipe_w) = tokio::io::split(client);
    let init_note = json!({
        "jsonrpc": "2.0",
        "method": "blindbox/session_init",
        "params": {
            "workspace_root": session_ws.to_string_lossy()
        }
    });
    if let Ok(mut init_line) = serde_json::to_vec(&init_note) {
        init_line.push(b'\n');
        if pipe_w.write_all(&init_line).await.is_err() || pipe_w.flush().await.is_err() {
            return None;
        }
    }
    Some((BufReader::new(pipe_r), pipe_w))
}

fn handle_standby_json_line(raw_line: &str) -> Option<String> {
    let parsed: serde_json::Value = match serde_json::from_str(raw_line.trim()) {
        Ok(v) => v,
        Err(_) => return None,
    };
    let id = parsed.get("id")?.clone();
    if id.is_null() {
        return None;
    }
    let method = parsed.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let params = parsed
        .get("params")
        .cloned()
        .unwrap_or(serde_json::Value::Null);

    let resp = match method {
        "initialize" => standby_initialize_response_json(id),
        "tools/list" => standby_tools_list_response_json(id),
        "ping" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        }),
        _ => standby_offline_tool_response_json(id, method, &params),
    };
    serde_json::to_string(&resp).ok()
}

#[cfg(windows)]
async fn connect_mcp_pipe_with_mode(
    pipe_name: &str,
    session_ws: &Path,
    auto_start_bridge: bool,
) -> Option<(
    BufReader<tokio::io::ReadHalf<tokio::net::windows::named_pipe::NamedPipeClient>>,
    tokio::io::WriteHalf<tokio::net::windows::named_pipe::NamedPipeClient>,
)> {
    if let Some(c) = try_connect_live_pipe(pipe_name, session_ws).await {
        return Some(c);
    }
    if !auto_start_bridge {
        return None;
    }
    let pipe = connect_or_autostart_pipe(pipe_name, 10).await.ok()?;
    let (pipe_r, mut pipe_w) = tokio::io::split(pipe);
    let init_note = json!({
        "jsonrpc": "2.0",
        "method": "blindbox/session_init",
        "params": {
            "workspace_root": session_ws.to_string_lossy()
        }
    });
    let mut init_line = serde_json::to_vec(&init_note).ok()?;
    init_line.push(b'\n');
    if pipe_w.write_all(&init_line).await.is_err() || pipe_w.flush().await.is_err() {
        return None;
    }
    Some((BufReader::new(pipe_r), pipe_w))
}

async fn run_mcp_shim_mode(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let pipe_name = std::env::var("BLINDBOX_MCP_PIPE")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_MCP_PIPE_NAME.to_string());

    let session_ws = resolve_session_workspace(args);
    let standby_only =
        std::env::var("BLINDBOX_STANDBY_ONLY").ok().as_deref() == Some("1");
    let auto_start_bridge = !standby_only
        || std::env::var("BLINDBOX_AUTO_START_BRIDGE").ok().as_deref() == Some("1");

    #[cfg(windows)]
    {
        // Resilient Auto-Reconnect Loop: survives OrbitAgents.exe restarts/upgrades without sending EOF to IDE!
        let mut stdin = BufReader::new(tokio::io::stdin());
        let mut stdout = tokio::io::stdout();
        let mut conn = connect_mcp_pipe_with_mode(&pipe_name, &session_ws, auto_start_bridge).await;
        let mut in_line = String::new();
        let mut pipe_line = String::new();

        loop {
            match conn.as_mut() {
                None => {
                    in_line.clear();
                    match stdin.read_line(&mut in_line).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            if in_line.trim().is_empty() {
                                continue;
                            }
                            if let Some((r, mut w)) =
                                connect_mcp_pipe_with_mode(&pipe_name, &session_ws, auto_start_bridge)
                                    .await
                            {
                                if w.write_all(in_line.as_bytes()).await.is_ok()
                                    && w.flush().await.is_ok()
                                {
                                    conn = Some((r, w));
                                    continue;
                                }
                            }
                            if let Some(resp_line) = handle_standby_json_line(&in_line) {
                                stdout.write_all(resp_line.as_bytes()).await?;
                                stdout.write_all(b"\n").await?;
                                stdout.flush().await?;
                            }
                        }
                    }
                }
                Some((pipe_reader, pipe_w)) => {
                    in_line.clear();
                    pipe_line.clear();
                    tokio::select! {
                        in_res = stdin.read_line(&mut in_line) => {
                            match in_res {
                                Ok(0) | Err(_) => break,
                                Ok(_) => {
                                    if in_line.trim().is_empty() {
                                        continue;
                                    }
                                    if pipe_w.write_all(in_line.as_bytes()).await.is_err()
                                        || pipe_w.flush().await.is_err()
                                    {
                                        conn = None;
                                        if let Some((r2, mut w2)) =
                                            connect_mcp_pipe_with_mode(&pipe_name, &session_ws, auto_start_bridge).await
                                        {
                                            if w2.write_all(in_line.as_bytes()).await.is_ok()
                                                && w2.flush().await.is_ok()
                                            {
                                                conn = Some((r2, w2));
                                                continue;
                                            }
                                        }
                                        if let Some(resp_line) = handle_standby_json_line(&in_line) {
                                            stdout.write_all(resp_line.as_bytes()).await?;
                                            stdout.write_all(b"\n").await?;
                                            stdout.flush().await?;
                                        }
                                    }
                                }
                            }
                        }
                        out_res = pipe_reader.read_line(&mut pipe_line) => {
                            match out_res {
                                Ok(0) | Err(_) => {
                                    // Core Bridge closed or restarted: stay alive & reconnect seamlessly on next request.
                                    conn = None;
                                }
                                Ok(_) => {
                                    if stdout.write_all(pipe_line.as_bytes()).await.is_err() {
                                        break;
                                    }
                                    stdout.flush().await?;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    #[cfg(not(windows))]
    {
        let _ = (pipe_name, session_ws, auto_start_bridge);
    }
    Ok(())
}

fn run_uninstall_mode(app_data_dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let pid_file = app_data_dir.join("bridge.pid");
    if let Ok(pid_str) = std::fs::read_to_string(&pid_file) {
        let pid_str = pid_str.trim();
        if !pid_str.is_empty() {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                let _ = std::process::Command::new("taskkill")
                    .args(["/F", "/PID", pid_str])
                    .creation_flags(0x0800_0000)
                    .output();
            }
        }
        let _ = std::fs::remove_file(&pid_file);
    }

    let _ = uninstall_native_host_registry();
    let _ = sync_windows_startup(Path::new(""), false);
    let _ = clear_saved_install_root();
    for mcp_path in candidate_antigravity_mcp_paths() {
        let _ = unpatch_mcp_config_file(&mcp_path);
    }
    if let Some(rules_path) = global_gemini_rules_path() {
        let _ = sync_global_auto_mcp_rule(&rules_path, false);
    }
    Ok(())
}

async fn run_status_mode(app_data_dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let pid_file = app_data_dir.join("bridge.pid");
    let pid = std::fs::read_to_string(&pid_file)
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok());

    let out = serde_json::to_string_pretty(&json!({
        "app_data_dir": app_data_dir,
        "bridge_pid": pid,
        "ui_mode": "native_desktop",
    }))?;
    let mut stdout = tokio::io::stdout();
    let _ = stdout.write_all(out.as_bytes()).await;
    let _ = stdout.write_all(b"\n").await;
    let _ = stdout.flush().await;
    Ok(())
}

#[cfg(windows)]
async fn cli_mcp_call(
    reader: &mut BufReader<tokio::io::ReadHalf<tokio::net::windows::named_pipe::NamedPipeClient>>,
    writer: &mut tokio::io::WriteHalf<tokio::net::windows::named_pipe::NamedPipeClient>,
    id: u64,
    tool_name: &str,
    arguments: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": arguments
        }
    });
    let mut line = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
    line.push(b'\n');
    writer.write_all(&line).await.map_err(|e| e.to_string())?;
    writer.flush().await.map_err(|e| e.to_string())?;

    let mut resp_line = String::new();
    let n = reader.read_line(&mut resp_line).await.map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("OrbitAgents bridge closed connection unexpectedly".into());
    }
    let val: serde_json::Value = serde_json::from_str(resp_line.trim()).map_err(|e| e.to_string())?;
    if let Some(err) = val.get("error") {
        return Err(err.to_string());
    }
    if val["result"]["isError"].as_bool() == Some(true) {
        let msg = val["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or("tool call failed");
        return Err(msg.to_string());
    }
    Ok(val["result"]["structuredContent"].clone())
}

fn print_cli_help() {
    println!("OrbitAgents CLI — Plug & Play Multi-Account Token Pool for VS Code Terminal");
    println!();
    println!("Usage:");
    println!("  orbit \"<your task>\"                  Run with Web Orchestrator (auto-splits across Chrome accounts)");
    println!("  orbit run \"<task>\" [--direct] [--write \"src/**\"] [--verify \"npm test\"]");
    println!("  orbit status                         Show live OrbitAgents status & enabled Chrome accounts");
    println!("  orbit rollback <job_id>              Undo all file changes made by a job");
    println!("  orbit help                           Show this guide");
}

async fn run_cli_mode(cli_args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    if cli_args.is_empty()
        || matches!(cli_args[0].as_str(), "help" | "-h" | "--help")
    {
        print_cli_help();
        return Ok(());
    }

    let pipe_name = std::env::var("BLINDBOX_MCP_PIPE")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_MCP_PIPE_NAME.to_string());
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));

    #[cfg(windows)]
    {
        let Some((mut reader, mut writer)) = try_connect_live_pipe(&pipe_name, &cwd).await else {
            println!("[OrbitAgents] Bridge is not running.");
            println!("  -> Please open OrbitAgents.exe first and turn ON at least 1 Chrome account.");
            return Ok(());
        };

        let first = cli_args[0].as_str();
        if first == "status" {
            let caps = cli_mcp_call(&mut reader, &mut writer, 1, "list_capabilities", json!({}))
                .await
                .map_err(std::io::Error::other)?;
            println!("OrbitAgents Status : ONLINE");
            println!("  Workspace        : {}", cwd.display());
            println!(
                "  Chrome Accounts  : {} enabled (idle: {}, busy: {}, hibernated: {}, quarantined: {})",
                caps["total_slots"].as_u64().unwrap_or(0),
                caps["idle"].as_u64().unwrap_or(0),
                caps["busy"].as_u64().unwrap_or(0),
                caps["hibernated"].as_u64().unwrap_or(0),
                caps["quarantined"].as_u64().unwrap_or(0)
            );
            println!(
                "  Model            : {}",
                caps["selected_model"].as_str().unwrap_or("4 Neon")
            );
            println!(
                "  Worker Mode      : {}",
                caps["worker_write_mode"].as_str().unwrap_or("autonomous_crud")
            );
            println!(
                "  Hide Chrome      : {}",
                caps["hide_chrome_windows"].as_bool().unwrap_or(true)
            );
            return Ok(());
        }

        if first == "rollback" {
            let Some(jid) = cli_args.get(1) else {
                println!("Usage: orbit rollback <job_id>");
                return Ok(());
            };
            let res = cli_mcp_call(
                &mut reader,
                &mut writer,
                1,
                "rollback_blindbox",
                json!({ "job_id": jid }),
            )
            .await
            .map_err(std::io::Error::other)?;
            println!("[OrbitAgents] Rolled back job {jid}:");
            if let Some(arr) = res["restored_files"].as_array() {
                for f in arr {
                    if let Some(s) = f.as_str() {
                        println!("  {s}");
                    }
                }
            }
            return Ok(());
        }

        // Parse: orbit ["run"] <task...> [--direct] [--write <glob>] [--verify <cmd>]
        let start_idx = if first == "run" { 1 } else { 0 };
        let mut task_parts: Vec<String> = Vec::new();
        let mut write_files: Vec<String> = Vec::new();
        let mut verify_cmd: Option<String> = None;
        let mut direct = false;

        let mut i = start_idx;
        while i < cli_args.len() {
            match cli_args[i].as_str() {
                "--direct" => {
                    direct = true;
                    i += 1;
                }
                "--write" => {
                    if let Some(v) = cli_args.get(i + 1) {
                        write_files.push(v.clone());
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                "--verify" => {
                    if let Some(v) = cli_args.get(i + 1) {
                        verify_cmd = Some(v.clone());
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                other => {
                    task_parts.push(other.to_string());
                    i += 1;
                }
            }
        }
        let task = task_parts.join(" ").trim().to_string();
        if task.is_empty() {
            print_cli_help();
            return Ok(());
        }
        if write_files.is_empty() {
            write_files.push("*".to_string());
        }

        let caps = cli_mcp_call(&mut reader, &mut writer, 1, "list_capabilities", json!({}))
            .await
            .map_err(std::io::Error::other)?;
        let total_slots = caps["total_slots"].as_u64().unwrap_or(0);
        if total_slots == 0 || caps["master_switch"].as_bool() != Some(true) {
            println!("[OrbitAgents] No active Chrome accounts ready (total_slots={total_slots}).");
            println!("  -> Open OrbitAgents and turn ON at least 1 Chrome account, then try again.");
            return Ok(());
        }

        let use_web_orches = !direct && total_slots >= 2;
        println!(
            "[OrbitAgents] Workspace: {} | Accounts: {} | Mode: {}",
            cwd.display(),
            total_slots,
            if use_web_orches {
                "Web Orchestrator (Parallel)"
            } else {
                "Direct Autonomous Worker"
            }
        );

        let mut agents_to_run: Vec<serde_json::Value> = Vec::new();
        if use_web_orches {
            println!("[1/2] Scanning workspace & planning subtasks via Web Architect...");
            let scan = cli_mcp_call(
                &mut reader,
                &mut writer,
                2,
                "scan_workspace",
                json!({ "max_depth": 4, "max_entries": 250 }),
            )
            .await
            .map_err(std::io::Error::other)?;
            let tree = scan["tree_text"].as_str().unwrap_or("");
            let plan_prompt = format!(
                "You are a Web Orchestrator Architect. Decompose the user goal into 1 to {} independent parallel subtasks with NON-OVERLAPPING write_files.\n\
                 Output ONLY a valid JSON array inside <blindbox_out>:\n\
                 [{{\"name\":\"sub1\",\"role\":\"coder\",\"task\":\"...\",\"read_files\":[],\"write_files\":[\"...\"]}}]\n\n\
                 Workspace tree:\n{tree}\n\nUser goal:\n{task}",
                total_slots.min(5)
            );
            let plan_res = cli_mcp_call(
                &mut reader,
                &mut writer,
                3,
                "spawn_agents",
                json!({
                    "wait": true,
                    "timeout_sec": 300,
                    "agents": [{
                        "name": "web_architect",
                        "role": "coder",
                        "task": plan_prompt,
                        "read_files": [],
                        "write_files": []
                    }]
                }),
            )
            .await
            .map_err(std::io::Error::other)?;

            if let Some(out_ref) = plan_res["completed"][0]["output_ref"].as_str() {
                if let Ok(raw_plan) = std::fs::read_to_string(out_ref) {
                    if let Ok(parsed) = serde_json::from_str::<Vec<serde_json::Value>>(raw_plan.trim())
                    {
                        for mut item in parsed {
                            if let Some(obj) = item.as_object_mut() {
                                if let Some(ref vc) = verify_cmd {
                                    obj.entry("verify_cmd").or_insert_with(|| json!(vc));
                                }
                                agents_to_run.push(item);
                            }
                        }
                    }
                }
            }
        }

        if agents_to_run.is_empty() {
            agents_to_run.push(json!({
                "name": "worker_1",
                "role": "coder",
                "task": task,
                "read_files": [],
                "write_files": write_files,
                "verify_cmd": verify_cmd,
            }));
        }

        println!(
            "[2/2] Running {} autonomous Chrome worker(s) in parallel...",
            agents_to_run.len()
        );
        let run_res = cli_mcp_call(
            &mut reader,
            &mut writer,
            4,
            "spawn_agents",
            json!({
                "wait": true,
                "timeout_sec": 300,
                "agents": agents_to_run
            }),
        )
        .await
        .map_err(std::io::Error::other)?;

        println!("\n=== OrbitAgents Result ===");
        if let Some(done) = run_res["completed"].as_array() {
            for item in done {
                let jid = item["job_id"].as_str().unwrap_or("");
                let vstat = item["verify_status"].as_str().unwrap_or("DONE");
                let summary = item["summary"].as_str().unwrap_or("");
                println!("  [OK] {jid} | Verify: {vstat}");
                if let Some(files) = item["applied_files"].as_array() {
                    for f in files {
                        if let Some(fs) = f.as_str() {
                            println!("       {fs}");
                        }
                    }
                }
                if !summary.trim().is_empty() {
                    println!("       Summary: {}", summary.replace('\n', " "));
                }
            }
        }
        if let Some(failed) = run_res["failed"].as_array() {
            for item in failed {
                let jid = item["job_id"].as_str().unwrap_or("");
                let err = item["error_code"].as_str().unwrap_or("FAILED");
                println!("  [FAIL] {jid} | Error: {err}");
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (pipe_name, cwd);
    }
    Ok(())
}

struct StartedBridgeGuard {
    rt: tokio::runtime::Runtime,
    broker: Arc<Broker>,
    tray: Option<SystemTrayHandle>,
    reaper_handle: tokio::task::JoinHandle<()>,
    gc_handle: tokio::task::JoinHandle<()>,
    cfg_sync_handle: tokio::task::JoinHandle<()>,
    quarantine_ui_handle: tokio::task::JoinHandle<()>,
    shutdown_rx: tokio::sync::watch::Receiver<bool>,
    pid_file: PathBuf,
}

impl StartedBridgeGuard {
    fn shutdown(self) {
        // Close active Chrome worker windows with a strict 450ms ceiling so shutdown NEVER hangs!
        let closed = self.rt.block_on(async {
            tokio::time::timeout(
                std::time::Duration::from_millis(450),
                self.broker.close_all_worker_windows(),
            )
            .await
            .unwrap_or(0)
        });
        tracing::info!(closed_worker_windows = closed, "closed managed Chrome worker windows on app shutdown");
        if let Some(h) = self.tray {
            h.shutdown();
        }
        self.reaper_handle.abort();
        self.gc_handle.abort();
        self.cfg_sync_handle.abort();
        self.quarantine_ui_handle.abort();
        let _ = std::fs::remove_file(&self.pid_file);
        // Bounded runtime shutdown (NEVER drop(self.rt) which blocks forever on pending pipe tasks!)
        self.rt.shutdown_timeout(std::time::Duration::from_millis(250));
    }
}

fn start_core_bridge_runtime(
    app_data_dir: &Path,
    exe_path: &Path,
    skip_host_provision: bool,
    no_tray: bool,
    ui_control: Option<&NativeUiControl>,
) -> Result<(BridgeUiService, StartedBridgeGuard), Box<dyn std::error::Error>> {
    init_logging(app_data_dir);

    let boot = run_zero_touch_bootstrap(app_data_dir, exe_path, skip_host_provision)?;
    tracing::info!(
        app_data_dir = %boot.app_data_dir.display(),
        assets_updated = boot.assets_updated,
        slots_discovered = boot.slots_auto_discovered,
        "zero-touch bootstrap completed"
    );

    let system_toml = app_data_dir.join("config").join("system.toml");
    let slots_toml = app_data_dir.join("config").join("slots.toml");
    if !slots_toml.exists() {
        let _ = std::fs::write(&slots_toml, toml::to_string_pretty(&SlotsConfig::default())?);
    }

    let cfg = ConfigManager::load(&system_toml, &slots_toml)?;
    let _ = cfg.start_hot_reload();
    let mut cfg_rx = cfg.subscribe();
    let sys_snapshot = cfg.get().system;

    let default_ws = if !sys_snapshot.target_workspace.trim().is_empty() {
        PathBuf::from(sys_snapshot.target_workspace.trim())
    } else if let Ok(ws) = std::env::var("BLINDBOX_WORKSPACE") {
        if !ws.trim().is_empty() {
            PathBuf::from(ws.trim())
        } else {
            app_data_dir.to_path_buf()
        }
    } else {
        app_data_dir.to_path_buf()
    };

    let rt = tokio::runtime::Runtime::new()?;
    let rt_handle = rt.handle().clone();

    let (locks, packager, mux, broker, mcp_pipe_res, native_pipe_res) = rt.block_on(async {
        let locks = Arc::new(FileLockManager::with_persistence(
            app_data_dir.join("blindbox").join("locks").join("locks.json"),
        )?);
        let packager = Arc::new(BlindboxPackager::with_jobs_root(
            &default_ws,
            app_data_dir.join("blindbox").join("jobs"),
        )?);
        let mux = NativeMessagingMultiplexer::new();
        mux.set_extension_dir(app_data_dir.join("extension"));
        let broker = Broker::new(
            Arc::clone(&cfg),
            Arc::clone(&locks),
            Arc::clone(&packager),
            Arc::clone(&mux) as _,
        );
        broker.set_launcher(Arc::new(ChromeSlotLauncher::new(
            Arc::clone(&cfg),
            app_data_dir.join("extension"),
        )));
        broker
            .attach_quota_store(app_data_dir.join("config").join("quota_state.json"))
            .await;
        mux.attach_broker(Arc::clone(&broker));

        if let Ok(stale) = broker.recover_stale_locks_on_startup().await {
            if !stale.is_empty() {
                tracing::info!(stale_jobs = ?stale, "recovered stale locks from previous session");
            }
        }

        let mcp_pipe = std::env::var("BLINDBOX_MCP_PIPE")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_MCP_PIPE_NAME.to_string());
        let native_pipe = std::env::var("BLINDBOX_NATIVE_PIPE")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_NATIVE_PIPE_NAME.to_string());

        #[cfg(windows)]
        let (n_res, m_res) = (
            mux.start_named_pipe_server(&native_pipe),
            start_mcp_named_pipe_server(Arc::clone(&broker), &mcp_pipe),
        );
        #[cfg(not(windows))]
        let (n_res, m_res): (std::io::Result<()>, std::io::Result<()>) = {
            let _ = (mcp_pipe, native_pipe);
            (Ok(()), Ok(()))
        };

        Ok::<_, Box<dyn std::error::Error>>((locks, packager, mux, broker, m_res, n_res))
    })?;

    mcp_pipe_res?;
    native_pipe_res?;

    let controller = OperatorController::new(Arc::clone(&broker), Arc::clone(&cfg));
    let pid_file = app_data_dir.join("bridge.pid");
    let _ = std::fs::write(&pid_file, std::process::id().to_string());

    let (reaper_handle, gc_handle, cfg_sync_handle, quarantine_ui_handle) = rt.block_on(async {
        let reaper_handle = broker.spawn_reaper_task(2_000);
        let gc_handle = BlindboxGc::spawn_gc_task(
            Arc::clone(&packager),
            Arc::clone(&locks),
            Arc::clone(&cfg),
        );
        let broker_cfg_sync = Arc::clone(&broker);
        let cfg_sync_handle = tokio::spawn(async move {
            while cfg_rx.changed().await.is_ok() {
                let next = cfg_rx.borrow().clone();
                broker_cfg_sync.sync_slots_from_config(&next).await;
            }
        });
        let mut ev_rx = broker.subscribe_events();
        let cfg_for_ev = Arc::clone(&cfg);
        let quarantine_ui_handle = tokio::spawn(async move {
            let mut hide_sweep = tokio::time::interval(tokio::time::Duration::from_secs(2));
            loop {
                tokio::select! {
                    ev = ev_rx.recv() => {
                        match ev {
                            Ok(BrokerEvent::SlotQuarantined { .. }) => {
                                let s = cfg_for_ev.get().system;
                                VirtualDesktopManager::set_all_gemini_windows_hidden(
                                    false,
                                    s.window_width,
                                    s.window_height,
                                );
                            }
                            Ok(_) => {}
                            Err(_) => break,
                        }
                    }
                    _ = hide_sweep.tick() => {
                        let s = cfg_for_ev.get().system;
                        if s.hide_chrome_windows {
                            VirtualDesktopManager::set_all_gemini_windows_hidden(
                                true,
                                s.window_width,
                                s.window_height,
                            );
                        } else {
                            VirtualDesktopManager::normalize_all_worker_window_geometry(
                                s.window_width,
                                s.window_height,
                            );
                        }
                    }
                }
            }
        });
        (reaper_handle, gc_handle, cfg_sync_handle, quarantine_ui_handle)
    });

    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);

    let tray = if no_tray {
        None
    } else if let Some(ctrl) = ui_control {
        let tray_ui_ctl = ctrl.clone();
        let show_cb: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            tray_ui_ctl.request_show_window();
        });
        let tray_res = {
            let _guard = rt.enter();
            SystemTrayHandle::start_with_native_ui(
                Arc::clone(&controller),
                shutdown_tx.clone(),
                Some(show_cb),
            )
        };
        match tray_res {
            Ok(h) => Some(h),
            Err(err) => {
                tracing::warn!(error = %err, "failed to start tray; continuing");
                None
            }
        }
    } else {
        None
    };

    if let Some(ctrl) = ui_control {
        let shut_ui = ctrl.clone();
        let mut shut_rx_watch = shutdown_rx.clone();
        rt_handle.spawn(async move {
            if shut_rx_watch.changed().await.is_ok() {
                shut_ui.request_shutdown();
            }
        });
    }

    let ui_svc = BridgeUiService {
        bridge_root: app_data_dir.to_path_buf(),
        runtime: rt_handle,
        controller,
        config: cfg,
        mux,
        shutdown_tx,
    };

    Ok((
        ui_svc,
        StartedBridgeGuard {
            rt,
            broker,
            tray,
            reaper_handle,
            gc_handle,
            cfg_sync_handle,
            quarantine_ui_handle,
            shutdown_rx,
            pid_file,
        },
    ))
}

fn run_core_bridge_mode(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let mutex_name = args
        .windows(2)
        .find(|w| w[0] == "--mutex")
        .map(|w| w[1].clone())
        .or_else(|| {
            std::env::var("BLINDBOX_MUTEX_NAME")
                .ok()
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| r"Local\SubAgentsBridgeSingleInstance".to_string());

    let no_tray = args.iter().any(|a| a == "--no-tray")
        || std::env::var("BLINDBOX_NO_TRAY").ok().as_deref() == Some("1");
    let is_background = args.iter().any(|a| a == "--background");

    if !is_background {
        let app_dir = resolve_app_data_dir();
        let _ = std::fs::remove_file(app_dir.join("manual_quit.flag"));
        let _ = std::fs::remove_file(app_dir.join("restarting.flag"));
    }

    let Some(instance_guard) = SingleInstanceGuard::acquire(&mutex_name)? else {
        if !no_tray && !is_background {
            let _ = signal_existing_instance_show_window();
        }
        return Ok(());
    };

    let exe_path = std::env::current_exe()?;
    let skip_host_provision =
        std::env::var("BLINDBOX_SKIP_HOST_PROVISION").ok().as_deref() == Some("1");

    if no_tray {
        let app_data_dir = resolve_app_data_dir();
        let (_svc, mut guard) =
            start_core_bridge_runtime(&app_data_dir, &exe_path, skip_host_provision, true, None)?;
        guard.rt.block_on(async {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = guard.shutdown_rx.changed() => {}
            }
        });
        guard.shutdown();
        return Ok(());
    }

    let ui_control = NativeUiControl::new();
    let guard_slot: Arc<std::sync::Mutex<Option<StartedBridgeGuard>>> =
        Arc::new(std::sync::Mutex::new(None));

    let initial_mode = if !is_background && needs_first_run_folder_setup() {
        let exe_c = exe_path.clone();
        let ui_ctl_c = ui_control.clone();
        let slot_c = Arc::clone(&guard_slot);
        InitialUiMode::FirstRunFolderSetup {
            default_path: default_c_drive_install_root().to_string_lossy().to_string(),
            bootstrap_fn: Box::new(move |chosen_dir: &Path| {
                let (svc, started) = start_core_bridge_runtime(
                    chosen_dir,
                    &exe_c,
                    skip_host_provision,
                    false,
                    Some(&ui_ctl_c),
                )
                .map_err(|e| e.to_string())?;
                if let Ok(mut g) = slot_c.lock() {
                    *g = Some(started);
                }
                Ok(svc)
            }),
        }
    } else {
        let app_data_dir = resolve_app_data_dir();
        let (svc, started) = start_core_bridge_runtime(
            &app_data_dir,
            &exe_path,
            skip_host_provision,
            false,
            Some(&ui_control),
        )?;
        if let Ok(mut g) = guard_slot.lock() {
            *g = Some(started);
        }
        InitialUiMode::Running(Box::new(svc))
    };

    // In --background mode, defer creating the eframe/OpenGL GUI window until the user first
    // opens it from System Tray or launches OrbitAgents again — zero GPU/black-window bugs at boot!
    if !is_background || ui_control.wait_until_show_or_shutdown() {
        if let Err(err) = run_native_ui_with_setup(initial_mode, ui_control, false) {
            tracing::warn!(error = %err, "native desktop GUI exited/unavailable; waiting headless");
            let maybe_guard = guard_slot.lock().ok().and_then(|mut g| g.take());
            if let Some(mut guard) = maybe_guard {
                guard.rt.block_on(async {
                    tokio::select! {
                        _ = tokio::signal::ctrl_c() => {}
                        _ = guard.shutdown_rx.changed() => {}
                    }
                });
                guard.shutdown();
                return Ok(());
            }
        }
    }

    let maybe_guard = guard_slot.lock().ok().and_then(|mut g| g.take());
    // Release SingleInstance mutex BEFORE runtime teardown so a restarting instance never collides!
    drop(instance_guard);
    if let Some(guard) = maybe_guard {
        guard.shutdown();
    }
    Ok(())
}

#[cfg(windows)]
fn wait_pid_exit_then_relaunch(old_pid: u32) {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };

    if old_pid > 0 {
        unsafe {
            let h = OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, old_pid);
            if !h.is_null() {
                let wait_res = WaitForSingleObject(h, 2500);
                if wait_res != WAIT_OBJECT_0 {
                    let _ = TerminateProcess(h, 0);
                    let _ = WaitForSingleObject(h, 600);
                }
                CloseHandle(h);
            }
        }
    }
    std::thread::sleep(std::time::Duration::from_millis(120));
    let app_dir = resolve_app_data_dir();
    let _ = std::fs::remove_file(app_dir.join("restarting.flag"));
    let _ = std::fs::remove_file(app_dir.join("manual_quit.flag"));
    if let Ok(exe) = std::env::current_exe() {
        let mut cmd = std::process::Command::new(&exe);
        if let Some(dir) = exe.parent() {
            cmd.current_dir(dir);
        }
        let _ = cmd.spawn();
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();

    if let Some(pos) = args.iter().position(|a| a == "--relaunch-after") {
        let old_pid = args
            .get(pos + 1)
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0);
        #[cfg(windows)]
        wait_pid_exit_then_relaunch(old_pid);
        #[cfg(not(windows))]
        {
            let _ = old_pid;
            std::thread::sleep(std::time::Duration::from_millis(600));
            if let Ok(exe) = std::env::current_exe() {
                let _ = std::process::Command::new(exe).spawn();
            }
        }
        return Ok(());
    }

    let is_native_host = args
        .iter()
        .skip(1)
        .any(|a| a.starts_with("chrome-extension://") || a == "--native-host");
    let is_mcp_shim = args.iter().skip(1).any(|a| a == "--mcp-shim");
    let is_uninstall = args.iter().skip(1).any(|a| a == "--uninstall");
    let is_status = args.iter().skip(1).any(|a| a == "--status");
    let is_cli = args.iter().skip(1).any(|a| a == "--cli");

    if is_native_host {
        let rt = tokio::runtime::Runtime::new()?;
        if let Err(err) = rt.block_on(run_native_host_mode()) {
            tracing::error!(error = %err, "native host mode failed");
            return Err(err);
        }
    } else if is_mcp_shim {
        let rt = tokio::runtime::Runtime::new()?;
        if let Err(err) = rt.block_on(run_mcp_shim_mode(&args)) {
            tracing::error!(error = %err, "mcp shim mode failed");
            return Err(err);
        }
    } else if is_cli {
        let rt = tokio::runtime::Runtime::new()?;
        let cli_args: Vec<String> = args
            .iter()
            .skip(1)
            .filter(|a| *a != "--cli")
            .cloned()
            .collect();
        if let Err(err) = rt.block_on(run_cli_mode(&cli_args)) {
            eprintln!("[OrbitAgents] Error: {err}");
            std::process::exit(1);
        }
    } else if is_uninstall {
        run_uninstall_mode(&resolve_app_data_dir())?;
    } else if is_status {
        let rt = tokio::runtime::Runtime::new()?;
        rt.block_on(run_status_mode(&resolve_app_data_dir()))?;
    } else if let Err(err) = run_core_bridge_mode(&args) {
        let app_data_dir = resolve_app_data_dir();
        let _ = std::fs::create_dir_all(app_data_dir.join("logs"));
        let _ = std::fs::write(
            app_data_dir.join("logs").join("startup_error.log"),
            format!("{err}\n"),
        );
        return Err(err);
    }

    Ok(())
}
