use blindbox_broker::blindbox::BlindboxPackager;
use blindbox_broker::broker::{Broker, NoopTransport};
use blindbox_broker::config::ConfigManager;
use blindbox_broker::lock::FileLockManager;
use blindbox_broker::mcp::run_mcp_stdio_loop;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::BufReader;

fn init_logging(workspace_root: &PathBuf) {
    let logs_dir = workspace_root.join(".blindbox").join("logs");
    let _ = std::fs::create_dir_all(&logs_dir);
    let log_file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(logs_dir.join("daemon.jsonl"));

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

    let mode = args.get(1).map(String::as_str).unwrap_or("mcp");
    let system_toml = workspace_root.join("config").join("system.toml");
    let slots_toml = workspace_root.join("config").join("slots.toml");

    match mode {
        "mcp" | "daemon" => {
            let cfg = ConfigManager::load(&system_toml, &slots_toml)?;
            let _ = cfg.start_hot_reload();
            let locks = Arc::new(FileLockManager::with_persistence(
                workspace_root.join(".blindbox").join("locks").join("locks.json"),
            )?);
            let packager = Arc::new(BlindboxPackager::new(&workspace_root)?);
            let transport = Arc::new(NoopTransport);
            let broker = Broker::new(cfg, locks, packager, transport);

            let stdin = BufReader::new(tokio::io::stdin());
            let stdout = tokio::io::stdout();
            run_mcp_stdio_loop(broker, stdin, stdout).await?;
        }
        other => {
            tracing::warn!(mode = other, "mode not yet wired in Phase 1");
            eprintln!("Unknown or unimplemented mode in Phase 1: {other}");
            std::process::exit(2);
        }
    }

    Ok(())
}
