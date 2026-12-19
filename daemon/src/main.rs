use blindbox_broker::blindbox::gc::BlindboxGc;
use blindbox_broker::blindbox::BlindboxPackager;
use blindbox_broker::broker::Broker;
use blindbox_broker::config::ConfigManager;
use blindbox_broker::desktop::doctor::run_doctor;
use blindbox_broker::desktop::tray::{OperatorController, SystemTrayHandle};
use blindbox_broker::lock::FileLockManager;
use blindbox_broker::mcp::run_mcp_stdio_loop;
use blindbox_broker::native_msg::{
    install_native_host_manifest, run_native_host_bridge, NativeMessagingMultiplexer,
};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::BufReader;

fn rotate_log_if_oversized(log_path: &std::path::Path, max_bytes: u64) {
    if let Ok(meta) = std::fs::metadata(log_path) {
        if meta.len() > max_bytes {
            let mut backup = log_path.to_path_buf();
            backup.set_extension("jsonl.1");
            let _ = std::fs::remove_file(&backup);
            let _ = std::fs::rename(log_path, &backup);
        }
    }
}

fn init_logging(workspace_root: &PathBuf) {
    let logs_dir = workspace_root.join(".blindbox").join("logs");
    let _ = std::fs::create_dir_all(&logs_dir);
    let log_path = logs_dir.join("daemon.jsonl");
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

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let workspace_root = std::env::var("BLINDBOX_WORKSPACE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    init_logging(&workspace_root);

    let is_chrome_native_launch = args
        .iter()
        .skip(1)
        .any(|a| a.starts_with("chrome-extension://"));

    let mode = if is_chrome_native_launch {
        "native-host"
    } else {
        args.get(1).map(String::as_str).unwrap_or("mcp")
    };

    let no_tray = args.iter().any(|a| a == "--no-tray");
    let with_tray = args.iter().any(|a| a == "--tray");

    let system_toml = workspace_root.join("config").join("system.toml");
    let slots_toml = workspace_root.join("config").join("slots.toml");
    let ipc_file = workspace_root.join(".blindbox").join("ipc.json");

    match mode {
        "mcp" | "daemon" => {
            let cfg = ConfigManager::load(&system_toml, &slots_toml)?;
            let _ = cfg.start_hot_reload();
            let ipc_port = cfg.get().system.ipc_port;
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
            mux.start_ipc_server(ipc_port, Some(&ipc_file)).await?;

            let reaper_handle = broker.spawn_reaper_task(5_000);
            let gc_handle = BlindboxGc::spawn_gc_task(
                Arc::clone(&packager),
                Arc::clone(&locks),
                Arc::clone(&cfg),
            );

            let (shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);
            let enable_tray = if mode == "daemon" { !no_tray } else { with_tray };
            let tray = if enable_tray {
                let controller = OperatorController::new(Arc::clone(&broker), Arc::clone(&cfg));
                match SystemTrayHandle::start(controller, shutdown_tx.clone()) {
                    Ok(h) => Some(h),
                    Err(err) => {
                        tracing::warn!(error = %err, "failed to start system tray; continuing headless");
                        None
                    }
                }
            } else {
                None
            };

            if mode == "mcp" {
                let stdin = BufReader::new(tokio::io::stdin());
                let stdout = tokio::io::stdout();
                run_mcp_stdio_loop(broker, stdin, stdout).await?;
            } else {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = shutdown_rx.changed() => {}
                }
            }

            reaper_handle.abort();
            gc_handle.abort();
            if let Some(h) = tray {
                h.shutdown();
            }
        }
        "native-host" => {
            run_native_host_bridge(&ipc_file).await?;
        }
        "install-native-host" => {
            let ext_id = args
                .get(2)
                .map(String::as_str)
                .unwrap_or("REPLACE_WITH_UNPACKED_EXTENSION_ID");
            let register_reg = args.iter().any(|a| a == "--register");
            let exe_path = std::env::current_exe()?;
            let manifest_path = workspace_root.join("config").join("native_host_manifest.json");
            let written = install_native_host_manifest(
                &manifest_path,
                &exe_path,
                ext_id,
                register_reg,
            )?;
            println!("Installed native host manifest: {}", written.display());
        }
        "doctor" => {
            let sub_args = if args.len() > 2 { &args[2..] } else { &[] };
            run_doctor(sub_args, &workspace_root).await?;
        }
        other => {
            tracing::warn!(mode = other, "unknown CLI mode");
            eprintln!(
                "Unknown mode: {other}. Supported: mcp | daemon | native-host | install-native-host"
            );
            std::process::exit(2);
        }
    }

    Ok(())
}
