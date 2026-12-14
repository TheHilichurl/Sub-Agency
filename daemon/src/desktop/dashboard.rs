use crate::config::{ArchitectMode, ConfigManager, SlotDefinition, SlotsConfig, StorageMode};
use crate::desktop::profiles::discover_browser_profiles;
use crate::desktop::tray::OperatorController;
use crate::native_msg::{
    install_native_host_manifest, uninstall_native_host_registry, NativeMessagingMultiplexer,
    PINNED_EXTENSION_ID,
};
use rand::Rng;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

const DASHBOARD_HTML: &str = include_str!("dashboard.html");

#[derive(Clone)]
pub struct DashboardServerInfo {
    pub url: String,
    pub port: u16,
    pub token: String,
}

pub struct DashboardContext {
    pub bridge_root: PathBuf,
    pub controller: Arc<OperatorController>,
    pub config: Arc<ConfigManager>,
    pub mux: Arc<NativeMessagingMultiplexer>,
    pub token: String,
}

#[derive(Debug, Deserialize)]
struct ConfigPatch {
    master_switch: Option<bool>,
    architect_mode: Option<ArchitectMode>,
    storage_mode: Option<StorageMode>,
    asset_diet_enabled: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct SaveSlotsBody {
    slots: Vec<SlotDefinition>,
}

pub async fn start_dashboard_server(
    port: u16,
    bridge_root: PathBuf,
    controller: Arc<OperatorController>,
    config: Arc<ConfigManager>,
    mux: Arc<NativeMessagingMultiplexer>,
) -> std::io::Result<DashboardServerInfo> {
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    let local_port = listener.local_addr()?.port();
    let token_bytes: [u8; 16] = rand::thread_rng().gen();
    let token = hex::encode(token_bytes);
    let url = format!("http://127.0.0.1:{local_port}/?token={token}");

    let ctx = Arc::new(DashboardContext {
        bridge_root,
        controller,
        config,
        mux,
        token: token.clone(),
    });

    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let c = Arc::clone(&ctx);
                    tokio::spawn(async move {
                        let _ = handle_http_connection(stream, c).await;
                    });
                }
                Err(err) => {
                    tracing::error!(error = %err, "dashboard listener error");
                    break;
                }
            }
        }
    });

    Ok(DashboardServerInfo {
        url,
        port: local_port,
        token,
    })
}

async fn handle_http_connection(
    stream: TcpStream,
    ctx: Arc<DashboardContext>,
) -> std::io::Result<()> {
    let (r, mut w) = stream.into_split();
    let mut reader = BufReader::new(r);

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).await? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = request_line.trim().split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(());
    }
    let method = parts[0];
    let target = parts[1];

    let mut content_length = 0usize;
    let mut header_token: Option<String> = None;
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).await?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "content-length" {
                content_length = val.parse::<usize>().unwrap_or(0);
            } else if key == "x-bridge-token" {
                header_token = Some(val.to_string());
            }
        }
    }

    let mut body = vec![0u8; content_length.min(1024 * 1024)];
    if !body.is_empty() {
        reader.read_exact(&mut body).await?;
    }

    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let query_token = query
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .find(|(k, _)| *k == "token")
        .map(|(_, v)| v.to_string());

    let authorized = header_token.as_deref() == Some(ctx.token.as_str())
        || query_token.as_deref() == Some(ctx.token.as_str());

    if !authorized {
        return write_http_response(
            &mut w,
            "401 Unauthorized",
            "text/plain; charset=utf-8",
            b"Unauthorized: invalid or missing session token",
        )
        .await;
    }

    match (method, path) {
        ("GET", "/") => {
            write_http_response(&mut w, "200 OK", "text/html; charset=utf-8", DASHBOARD_HTML.as_bytes())
                .await
        }
        ("GET", "/api/status") => {
            let snap = ctx.controller.status_snapshot().await;
            let jobs = ctx.controller.broker().list_jobs().await;
            let sys = ctx.config.get().system;
            let payload = json!({
                "bridge_root": ctx.bridge_root,
                "pinned_extension_id": PINNED_EXTENSION_ID,
                "master_switch": snap.master_switch,
                "architect_mode": snap.architect_mode,
                "storage_mode": snap.storage_mode,
                "asset_diet_enabled": sys.asset_diet_enabled,
                "slots": snap.slots,
                "jobs": jobs,
            });
            write_json_response(&mut w, "200 OK", &payload).await
        }
        ("POST", "/api/config") => {
            let Ok(patch) = serde_json::from_slice::<ConfigPatch>(&body) else {
                return write_http_response(&mut w, "400 Bad Request", "text/plain", b"Invalid JSON").await;
            };
            let mut next_sys = ctx.config.get().system;
            let mut resume_master = false;
            if let Some(m) = patch.master_switch {
                next_sys.master_switch = m;
                resume_master = m;
            }
            if let Some(a) = patch.architect_mode {
                next_sys.architect_mode = a;
            }
            if let Some(s) = patch.storage_mode {
                next_sys.storage_mode = s;
            }
            if let Some(d) = patch.asset_diet_enabled {
                next_sys.asset_diet_enabled = d;
            }
            if let Err(err) = ctx.config.save_system(next_sys.clone()) {
                return write_http_response(&mut w, "400 Bad Request", "text/plain", err.to_string().as_bytes()).await;
            }
            if resume_master {
                ctx.controller.broker().schedule_ready_jobs().await;
            }
            if let Some(d) = patch.asset_diet_enabled {
                ctx.mux.broadcast_asset_diet(d).await;
            }
            write_json_response(&mut w, "200 OK", &json!({ "ok": true })).await
        }
        ("GET", "/api/profiles") => {
            let discovered = discover_browser_profiles();
            let configured_slots = ctx.config.get().slots.slots;
            write_json_response(
                &mut w,
                "200 OK",
                &json!({
                    "discovered": discovered,
                    "configured_slots": configured_slots,
                }),
            )
            .await
        }
        ("POST", "/api/slots") => {
            let Ok(req) = serde_json::from_slice::<SaveSlotsBody>(&body) else {
                return write_http_response(&mut w, "400 Bad Request", "text/plain", b"Invalid JSON").await;
            };
            match ctx.config.save_slots(SlotsConfig { slots: req.slots }) {
                Ok(rt) => {
                    ctx.controller.broker().sync_slots_from_config(&rt).await;
                    write_json_response(&mut w, "200 OK", &json!({ "ok": true })).await
                }
                Err(err) => {
                    write_http_response(&mut w, "400 Bad Request", "text/plain", err.to_string().as_bytes())
                        .await
                }
            }
        }
        ("POST", p) if p.starts_with("/api/slots/") && p.ends_with("/release") => {
            let slot_id = p
                .trim_start_matches("/api/slots/")
                .trim_end_matches("/release");
            match ctx.controller.release_quarantine(slot_id).await {
                Ok(_) => write_json_response(&mut w, "200 OK", &json!({ "ok": true })).await,
                Err(err) => {
                    write_http_response(&mut w, "404 Not Found", "text/plain", err.to_string().as_bytes())
                        .await
                }
            }
        }
        ("POST", "/api/setup/register") => {
            let native_host_exe = resolve_native_host_exe(&ctx.bridge_root);
            let manifest_path = ctx.bridge_root.join("config").join("native_host_manifest.json");
            match install_native_host_manifest(
                &manifest_path,
                &native_host_exe,
                PINNED_EXTENSION_ID,
                true,
            ) {
                Ok(written) => write_json_response(
                    &mut w,
                    "200 OK",
                    &json!({
                        "ok": true,
                        "message": format!("Registered HKCU Chrome/Edge Native Host -> {}", written.display())
                    }),
                )
                .await,
                Err(err) => {
                    write_http_response(&mut w, "500 Internal Server Error", "text/plain", err.to_string().as_bytes())
                        .await
                }
            }
        }
        ("POST", "/api/setup/unregister") => match uninstall_native_host_registry() {
            Ok(_) => write_json_response(
                &mut w,
                "200 OK",
                &json!({ "ok": true, "message": "Removed HKCU Native Host keys" }),
            )
            .await,
            Err(err) => {
                write_http_response(&mut w, "500 Internal Server Error", "text/plain", err.to_string().as_bytes())
                    .await
            }
        },
        ("GET", "/api/setup/mcp-snippet") => {
            let shim_exe = resolve_mcp_shim_exe(&ctx.bridge_root);
            let snippet = build_antigravity_mcp_snippet(&shim_exe, &ctx.bridge_root);
            write_json_response(&mut w, "200 OK", &json!({ "mcp_config": snippet })).await
        }
        _ => write_http_response(&mut w, "404 Not Found", "text/plain", b"Not Found").await,
    }
}

pub fn resolve_native_host_exe(bridge_root: &Path) -> PathBuf {
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            let sibling = dir.join("blindbox-native-host.exe");
            if sibling.is_file() {
                return sibling;
            }
        }
    }
    bridge_root.join("blindbox-native-host.exe")
}

pub fn resolve_mcp_shim_exe(bridge_root: &Path) -> PathBuf {
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            let sibling = dir.join("blindbox-mcp-shim.exe");
            if sibling.is_file() {
                return sibling;
            }
        }
    }
    bridge_root.join("blindbox-mcp-shim.exe")
}

pub fn build_antigravity_mcp_snippet(shim_exe: &Path, bridge_root: &Path) -> Value {
    json!({
        "mcpServers": {
            "blindbox-broker": {
                "command": shim_exe.to_string_lossy(),
                "args": [],
                "env": {
                    "BLINDBOX_BRIDGE_ROOT": bridge_root.to_string_lossy()
                }
            }
        }
    })
}

async fn write_json_response(
    w: &mut tokio::net::tcp::OwnedWriteHalf,
    status: &str,
    val: &Value,
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(val).unwrap_or_default();
    write_http_response(w, status, "application/json; charset=utf-8", &bytes).await
}

async fn write_http_response(
    w: &mut tokio::net::tcp::OwnedWriteHalf,
    status: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    w.write_all(header.as_bytes()).await?;
    w.write_all(body).await?;
    w.flush().await
}
