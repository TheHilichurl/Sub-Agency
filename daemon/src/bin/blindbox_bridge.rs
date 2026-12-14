#![cfg_attr(windows, windows_subsystem = "windows")]

use blindbox_broker::blindbox::gc::BlindboxGc;
use blindbox_broker::blindbox::BlindboxPackager;
use blindbox_broker::broker::Broker;
use blindbox_broker::config::{ConfigManager, SlotsConfig, SystemConfig};
use blindbox_broker::desktop::dashboard::start_dashboard_server;
use blindbox_broker::desktop::tray::{OperatorController, SingleInstanceGuard, SystemTrayHandle};
use blindbox_broker::lock::FileLockManager;
use blindbox_broker::mcp::{start_mcp_named_pipe_server, DEFAULT_MCP_PIPE_NAME};
use blindbox_broker::native_msg::{NativeMessagingMultiplexer, DEFAULT_NATIVE_PIPE_NAME};
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn resolve_bridge_root(args: &[String]) -> PathBuf {
    for i in 0..args.len() {
        if args[i] == "--root" {
            if let Some(p) = args.get(i + 1) {
                return PathBuf::from(p);
            }
        }
    }
    if let Ok(env_root) = std::env::var("BLINDBOX_BRIDGE_ROOT") {
        if !env_root.trim().is_empty() {
            return PathBuf::from(env_root);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("config").join("system.toml").is_file() {
                return dir.to_path_buf();
            }
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn resolve_workspace_root(args: &[String], bridge_root: &Path, cfg_target: &str) -> PathBuf {
    for i in 0..args.len() {
        if args[i] == "--workspace" {
            if let Some(p) = args.get(i + 1) {
                return PathBuf::from(p);
            }
        }
    }
    if let Ok(ws) = std::env::var("BLINDBOX_WORKSPACE") {
        if !ws.trim().is_empty() {
            return PathBuf::from(ws);
        }
    }
    if !cfg_target.trim().is_empty() {
        return PathBuf::from(cfg_target.trim());
    }
    bridge_root.to_path_buf()
}

fn ensure_default_configs(config_dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    std::fs::create_dir_all(config_dir)?;
    let sys_path = config_dir.join("system.toml");
    if !sys_path.exists() {
        let default_sys = toml::to_string_pretty(&SystemConfig::default())?;
        std::fs::write(&sys_path, default_sys)?;
    }
    let slots_path = config_dir.join("slots.toml");
    if !slots_path.exists() {
        let default_slots = toml::to_string_pretty(&SlotsConfig::default())?;
        std::fs::write(&slots_path, default_slots)?;
    }
    Ok(())
}

fn init_logging(workspace_root: &Path) {
    let logs_dir = workspace_root.join(".blindbox").join("logs");
    let _ = std::fs::create_dir_all(&logs_dir);
    let log_file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(logs_dir.join("bridge.jsonl"));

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

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();

    let mutex_name = args
        .windows(2)
        .find(|w| w[0] == "--mutex")
        .map(|w| w[1].clone())
        .or_else(|| std::env::var("BLINDBOX_MUTEX_NAME").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| r"Local\BlindboxBridgeSingleInstance".to_string());

    let Some(_instance_guard) = SingleInstanceGuard::acquire(&mutex_name)? else {
        // Another BlindboxBridge instance is already running.
        return Ok(());
    };

    let bridge_root = resolve_bridge_root(&args);
    ensure_default_configs(&bridge_root.join("config"))?;

    let system_toml = bridge_root.join("config").join("system.toml");
    let slots_toml = bridge_root.join("config").join("slots.toml");
    let cfg = ConfigManager::load(&system_toml, &slots_toml)?;
    let _ = cfg.start_hot_reload();

    let sys_snapshot = cfg.get().system;
    let workspace_root = resolve_workspace_root(&args, &bridge_root, &sys_snapshot.target_workspace);
    init_logging(&workspace_root);

    let locks = Arc::new(FileLockManager::with_persistence(
        workspace_root.join(".blindbox").join("locks").join("locks.json"),
    )?);
    let packager = Arc::new(BlindboxPackager::new(&workspace_root)?);
    let mux = NativeMessagingMultiplexer::new();
    let broker = Broker::new(
        Arc::clone(&cfg),
        Arc::clone(&locks),
        Arc::clone(&packager),
        Arc::clone(&mux) as _,
    );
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
    {
        mux.start_named_pipe_server(&native_pipe)?;
        start_mcp_named_pipe_server(Arc::clone(&broker), &mcp_pipe)?;
    }
    #[cfg(not(windows))]
    {
        let _ = (mcp_pipe, native_pipe);
    }

    let controller = OperatorController::new(Arc::clone(&broker), Arc::clone(&cfg));
    let dash_info = start_dashboard_server(
        sys_snapshot.dashboard_port,
        bridge_root.clone(),
        Arc::clone(&controller),
        Arc::clone(&cfg),
        Arc::clone(&mux),
    )
    .await?;

    let pid_file = workspace_root.join(".blindbox").join("bridge.pid");
    let _ = std::fs::write(&pid_file, std::process::id().to_string());

    let dash_file = workspace_root.join(".blindbox").join("dashboard.json");
    let _ = std::fs::write(
        &dash_file,
        serde_json::to_vec_pretty(&serde_json::json!({
            "url": dash_info.url,
            "port": dash_info.port,
            "token": dash_info.token,
        }))?,
    );

    let reaper_handle = broker.spawn_reaper_task(5_000);
    let gc_handle = BlindboxGc::spawn_gc_task(
        Arc::clone(&packager),
        Arc::clone(&locks),
        Arc::clone(&cfg),
    );

    let no_tray = args.iter().any(|a| a == "--no-tray")
        || std::env::var("BLINDBOX_NO_TRAY").ok().as_deref() == Some("1");
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);
    let tray = if no_tray {
        None
    } else {
        match SystemTrayHandle::start_with_dashboard(
            controller,
            shutdown_tx,
            Some(dash_info.url.clone()),
        ) {
            Ok(h) => Some(h),
            Err(err) => {
                tracing::warn!(error = %err, "failed to start tray; continuing headless");
                None
            }
        }
    };

    tracing::info!(
        bridge_root = %bridge_root.display(),
        workspace = %workspace_root.display(),
        dashboard = %dash_info.url,
        "BlindboxBridge started"
    );

    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = shutdown_rx.changed() => {}
    }

    reaper_handle.abort();
    gc_handle.abort();
    if let Some(h) = tray {
        h.shutdown();
    }
    Ok(())
}
