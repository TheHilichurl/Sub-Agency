use crate::bootstrap::{
    auto_provision_mcp_configs, build_single_exe_mcp_entry, check_extension_readiness_in_dir,
    provision_native_messaging,
};
use crate::config::{ArchitectMode, ConfigManager, SlotDefinition, SlotsConfig, StorageMode};
use crate::desktop::launcher::BrowserLauncher;
use crate::desktop::profiles::discover_chrome_profiles_in;
use crate::desktop::tray::OperatorController;
use crate::native_msg::{
    uninstall_native_host_registry, NativeMessagingMultiplexer, PINNED_EXTENSION_ID,
};
use rand::Rng;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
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
    pub port: u16,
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
    auto_launch_chrome: Option<bool>,
    default_slot_quota_limit: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct SaveSlotsBody {
    slots: Vec<SlotDefinition>,
}

#[derive(Debug, Deserialize)]
struct AddProfileBody {
    profile_directory: String,
    slot_id: Option<String>,
    role: Option<String>,
    proxy_url: Option<String>,
    priority: Option<i32>,
    target_url: Option<String>,
    enabled: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct LaunchSetupBody {
    profile_directory: String,
    slot_id: Option<String>,
    target_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OpenExtensionsBody {
    profile_directory: Option<String>,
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
        port: local_port,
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

fn resolve_chrome_user_data_dir(ctx: &DashboardContext) -> Option<PathBuf> {
    let configured = ctx.config.get().system.browser_user_data_dir;
    if !configured.trim().is_empty() {
        return Some(PathBuf::from(configured.trim()));
    }
    BrowserLauncher::default_chrome_user_data_dir()
}

fn sanitize_slot_id(profile_dir: &str) -> String {
    let clean: String = profile_dir
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    let trimmed = clean.trim_matches('_');
    if trimmed.is_empty() {
        format!("slot_chrome_{}", ulid::Ulid::new())
    } else {
        format!("slot_chrome_{trimmed}")
    }
}

fn url_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn url_decode_component(input: &str) -> String {
    let mut bytes = Vec::with_capacity(input.len());
    let raw = input.as_bytes();
    let mut i = 0usize;
    while i < raw.len() {
        if raw[i] == b'+' {
            bytes.push(b' ');
            i += 1;
        } else if raw[i] == b'%' && i + 2 < raw.len() {
            if let Ok(hex_str) = std::str::from_utf8(&raw[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    bytes.push(val);
                    i += 3;
                    continue;
                }
            }
            bytes.push(raw[i]);
            i += 1;
        } else {
            bytes.push(raw[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&bytes).to_string()
}

fn parse_query_params(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for kv in query.split('&') {
        if let Some((k, v)) = kv.split_once('=') {
            map.insert(url_decode_component(k), url_decode_component(v));
        }
    }
    map
}

fn escape_html(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn render_bind_profile_html(
    profile_dir: &str,
    slot_id: &str,
    ext_dir: &Path,
    token: &str,
) -> String {
    let safe_prof = escape_html(profile_dir);
    let safe_slot = escape_html(slot_id);
    let safe_ext = escape_html(&ext_dir.to_string_lossy());
    let safe_tok = escape_html(token);
    format!(
        r#"<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Sub-Agents Bridge — Thiết lập Profile Chrome</title>
<style>
  body {{ margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:#0b0d10; color:#e6edf3; padding:28px; }}
  .card {{ max-width:680px; margin:0 auto; background:#13171d; border:1px solid #232a34; border-radius:12px; padding:22px; }}
  h1 {{ margin:0 0 8px 0; font-size:20px; }}
  p, li {{ color:#b1bac4; font-size:14px; line-height:1.5; }}
  code {{ background:#0d1117; border:1px solid #232a34; border-radius:6px; padding:2px 7px; color:#7dd3fc; }}
  .status {{ margin-top:16px; padding:12px 14px; border-radius:8px; border:1px solid #232a34; background:#0d1117; font-weight:600; }}
  .ok {{ border-color:#2ea043; color:#7ee787; background:rgba(46,160,67,0.12); }}
  .wait {{ border-color:#d29922; color:#f2cc60; background:rgba(210,153,34,0.12); }}
  button {{ background:#1f2630; color:#e6edf3; border:1px solid #38bdf8; border-radius:7px; padding:8px 13px; cursor:pointer; font-size:13px; margin-top:8px; }}
</style>
</head>
<body>
  <div class="card">
    <h1>Thiết lập Profile Chrome: <code>{safe_prof}</code></h1>
    <p>Slot ID: <code>{safe_slot}</code> • Extension ID cố định: <code>{PINNED_EXTENSION_ID}</code></p>
    <ol>
      <li>Chuyển sang tab <code>chrome://extensions</code> vừa mở, bật <b>Developer mode</b>.</li>
      <li>Nhấn <b>Load unpacked</b> và chọn thư mục extension:<br />
        <code id="extPath">{safe_ext}</code><br />
        <button onclick="navigator.clipboard.writeText('{safe_ext}')">Copy đường dẫn Extension</button>
      </li>
      <li>Chuyển sang tab <b>Gemini</b> vừa mở và đăng nhập tài khoản Google của profile này.</li>
      <li>Khi hộp trạng thái bên dưới báo <b>ĐÃ KẾT NỐI</b>, bạn có thể <b>đóng toàn bộ cửa sổ Chrome này</b>. Về sau hệ thống sẽ tự động mở và chạy ngầm khi có job.</li>
    </ol>
    <div id="connBox" class="status wait">Đang chờ Extension kết nối từ profile {safe_prof}...</div>
  </div>
<script>
const TOKEN = "{safe_tok}";
const SLOT_ID = "{safe_slot}";
const PROF = "{safe_prof}";
async function poll() {{
  try {{
    const res = await fetch("/api/status?token=" + encodeURIComponent(TOKEN));
    if (!res.ok) return;
    const data = await res.json();
    const s = (data.slots || []).find(x => x.slot_id === SLOT_ID || x.profile_directory === PROF);
    const box = document.getElementById("connBox");
    if (s && s.state !== "OFFLINE") {{
      const q = s.quota ? ` | Quota: ${{s.quota.status}}${{s.quota.remaining_percent != null ? " (" + s.quota.remaining_percent + "%)" : ""}}` : "";
      box.className = "status ok";
      box.textContent = `ĐÃ KẾT NỐI (${{s.slot_id}} • State: ${{s.state}}${{q}}). Bạn có thể đóng trình duyệt Chrome này ngay bây giờ!`;
    }}
  }} catch {{}}
}}
poll();
setInterval(poll, 2000);
</script>
</body>
</html>"#
    )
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
    let params = parse_query_params(query);
    let query_token = params.get("token").map(String::as_str);

    let authorized = header_token.as_deref() == Some(ctx.token.as_str())
        || query_token == Some(ctx.token.as_str());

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
        ("GET", "/bind-profile") => {
            let prof = params
                .get("profile_dir")
                .map(String::as_str)
                .unwrap_or("Default");
            let slot_id = params
                .get("slot_id")
                .map(String::as_str)
                .unwrap_or("");
            let html = render_bind_profile_html(
                prof,
                slot_id,
                &ctx.bridge_root.join("extension"),
                &ctx.token,
            );
            write_http_response(&mut w, "200 OK", "text/html; charset=utf-8", html.as_bytes()).await
        }
        ("GET", "/api/status") => {
            let snap = ctx.controller.status_snapshot().await;
            let jobs = ctx.controller.broker().list_jobs().await;
            let runtime_cfg = ctx.config.get();
            let sys = runtime_cfg.system;
            let user_data_dir = resolve_chrome_user_data_dir(&ctx);
            let readiness = check_extension_readiness_in_dir(
                &runtime_cfg.slots.slots,
                user_data_dir.as_deref(),
            );
            let payload = json!({
                "bridge_root": ctx.bridge_root,
                "pinned_extension_id": PINNED_EXTENSION_ID,
                "extension_dir": ctx.bridge_root.join("extension"),
                "master_switch": snap.master_switch,
                "architect_mode": snap.architect_mode,
                "storage_mode": snap.storage_mode,
                "asset_diet_enabled": sys.asset_diet_enabled,
                "auto_launch_chrome": sys.auto_launch_chrome,
                "default_slot_quota_limit": sys.default_slot_quota_limit,
                "slots": snap.slots,
                "readiness": readiness,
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
            if let Some(al) = patch.auto_launch_chrome {
                next_sys.auto_launch_chrome = al;
                if al {
                    resume_master = next_sys.master_switch;
                }
            }
            if let Some(ql) = patch.default_slot_quota_limit {
                next_sys.default_slot_quota_limit = ql.max(1);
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
            let discovered = resolve_chrome_user_data_dir(&ctx)
                .map(|ud| discover_chrome_profiles_in(&ud))
                .unwrap_or_default();
            let configured_slots = ctx.config.get().slots.slots;
            write_json_response(
                &mut w,
                "200 OK",
                &json!({
                    "browser": "chrome",
                    "discovered": discovered,
                    "configured_slots": configured_slots,
                }),
            )
            .await
        }
        ("POST", "/api/profiles/add") => {
            let Ok(req) = serde_json::from_slice::<AddProfileBody>(&body) else {
                return write_http_response(&mut w, "400 Bad Request", "text/plain", b"Invalid JSON").await;
            };
            let prof_dir = req.profile_directory.trim().to_string();
            if prof_dir.is_empty() {
                return write_http_response(&mut w, "400 Bad Request", "text/plain", b"profile_directory is required").await;
            }
            let mut current = ctx.config.get().slots.slots;
            let mut desired_id = req
                .slot_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| sanitize_slot_id(&prof_dir));

            if current.iter().any(|s| s.slot_id == desired_id) {
                desired_id = format!("{}_{}", desired_id, current.len() + 1);
            }

            let new_slot = SlotDefinition {
                slot_id: desired_id,
                profile_directory: prof_dir,
                role: req
                    .role
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("coder")
                    .to_string(),
                proxy_url: req
                    .proxy_url
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                priority: req.priority.unwrap_or(10),
                enabled: req.enabled.unwrap_or(true),
                target_url: Some(
                    req.target_url
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("https://gemini.google.com/app")
                        .to_string(),
                ),
            };

            current.push(new_slot.clone());
            match ctx.config.save_slots(SlotsConfig { slots: current }) {
                Ok(rt) => {
                    ctx.controller.broker().sync_slots_from_config(&rt).await;
                    write_json_response(&mut w, "200 OK", &json!({ "ok": true, "slot": new_slot })).await
                }
                Err(err) => {
                    write_http_response(&mut w, "400 Bad Request", "text/plain", err.to_string().as_bytes())
                        .await
                }
            }
        }
        ("POST", "/api/profiles/launch-setup") => {
            let Ok(req) = serde_json::from_slice::<LaunchSetupBody>(&body) else {
                return write_http_response(&mut w, "400 Bad Request", "text/plain", b"Invalid JSON").await;
            };
            let prof_dir = req.profile_directory.trim();
            if prof_dir.is_empty() {
                return write_http_response(&mut w, "400 Bad Request", "text/plain", b"profile_directory is required").await;
            }
            let Some(user_data_dir) = resolve_chrome_user_data_dir(&ctx) else {
                return write_http_response(&mut w, "404 Not Found", "text/plain", b"Google Chrome User Data directory not found").await;
            };
            let bind_url = format!(
                "http://127.0.0.1:{}/bind-profile?token={}&profile_dir={}&slot_id={}",
                ctx.port,
                url_encode_component(&ctx.token),
                url_encode_component(prof_dir),
                url_encode_component(req.slot_id.as_deref().unwrap_or("")),
            );
            let target_url = req
                .target_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("https://gemini.google.com/app")
                .to_string();
            let urls = vec![bind_url.clone(), "chrome://extensions".to_string(), target_url];
            let sys = ctx.config.get().system;
            match BrowserLauncher::launch_setup_chrome(&sys, &user_data_dir, prof_dir, &urls) {
                Ok(_) => {
                    write_json_response(
                        &mut w,
                        "200 OK",
                        &json!({
                            "ok": true,
                            "extension_dir": ctx.bridge_root.join("extension"),
                            "bind_url": bind_url,
                        }),
                    )
                    .await
                }
                Err(err) => {
                    write_http_response(&mut w, "500 Internal Server Error", "text/plain", err.to_string().as_bytes()).await
                }
            }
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
        ("DELETE", p) if p.starts_with("/api/slots/") => {
            let slot_id = url_decode_component(p.trim_start_matches("/api/slots/"));
            let mut current = ctx.config.get().slots.slots;
            let before = current.len();
            current.retain(|s| s.slot_id != slot_id);
            if current.len() == before {
                return write_http_response(&mut w, "404 Not Found", "text/plain", b"Slot not found").await;
            }
            match ctx.config.save_slots(SlotsConfig { slots: current }) {
                Ok(rt) => {
                    ctx.controller.broker().sync_slots_from_config(&rt).await;
                    write_json_response(&mut w, "200 OK", &json!({ "ok": true })).await
                }
                Err(err) => {
                    write_http_response(&mut w, "400 Bad Request", "text/plain", err.to_string().as_bytes()).await
                }
            }
        }
        ("POST", p) if p.starts_with("/api/slots/") && p.ends_with("/toggle") => {
            let slot_id = url_decode_component(
                p.trim_start_matches("/api/slots/")
                    .trim_end_matches("/toggle"),
            );
            let mut current = ctx.config.get().slots.slots;
            let Some(item) = current.iter_mut().find(|s| s.slot_id == slot_id) else {
                return write_http_response(&mut w, "404 Not Found", "text/plain", b"Slot not found").await;
            };
            item.enabled = !item.enabled;
            let enabled = item.enabled;
            match ctx.config.save_slots(SlotsConfig { slots: current }) {
                Ok(rt) => {
                    ctx.controller.broker().sync_slots_from_config(&rt).await;
                    write_json_response(&mut w, "200 OK", &json!({ "ok": true, "enabled": enabled })).await
                }
                Err(err) => {
                    write_http_response(&mut w, "400 Bad Request", "text/plain", err.to_string().as_bytes()).await
                }
            }
        }
        ("POST", p) if p.starts_with("/api/slots/") && p.ends_with("/probe-quota") => {
            let slot_id = url_decode_component(
                p.trim_start_matches("/api/slots/")
                    .trim_end_matches("/probe-quota"),
            );
            match ctx.mux.request_quota_probe(&slot_id).await {
                Ok(_) => write_json_response(&mut w, "200 OK", &json!({ "ok": true })).await,
                Err(err) => {
                    write_json_response(
                        &mut w,
                        "409 Conflict",
                        &json!({ "ok": false, "error": err }),
                    )
                    .await
                }
            }
        }
        ("POST", p) if p.starts_with("/api/slots/") && p.ends_with("/release") => {
            let slot_id = url_decode_component(
                p.trim_start_matches("/api/slots/")
                    .trim_end_matches("/release"),
            );
            match ctx.controller.release_quarantine(&slot_id).await {
                Ok(_) => write_json_response(&mut w, "200 OK", &json!({ "ok": true })).await,
                Err(err) => {
                    write_http_response(&mut w, "404 Not Found", "text/plain", err.to_string().as_bytes())
                        .await
                }
            }
        }
        ("POST", "/api/setup/register") => {
            let exe_path = std::env::current_exe().unwrap_or_else(|_| ctx.bridge_root.join("Sub-Agents_Bridge.exe"));
            match provision_native_messaging(&ctx.bridge_root, &exe_path, true) {
                Ok(written) => write_json_response(
                    &mut w,
                    "200 OK",
                    &json!({
                        "ok": true,
                        "message": format!("Registered HKCU Google Chrome Native Host -> {}", written.display())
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
                &json!({ "ok": true, "message": "Removed HKCU Google Chrome Native Host key" }),
            )
            .await,
            Err(err) => {
                write_http_response(&mut w, "500 Internal Server Error", "text/plain", err.to_string().as_bytes())
                    .await
            }
        },
        ("GET", "/api/readiness") => {
            let slots = ctx.config.get().slots.slots;
            let user_data_dir = resolve_chrome_user_data_dir(&ctx);
            let readiness = check_extension_readiness_in_dir(&slots, user_data_dir.as_deref());
            let ext_dir = ctx.bridge_root.join("extension");
            write_json_response(
                &mut w,
                "200 OK",
                &json!({
                    "extension_id": PINNED_EXTENSION_ID,
                    "extension_dir": ext_dir,
                    "profiles": readiness,
                }),
            )
            .await
        }
        ("POST", "/api/setup/patch-mcp") => {
            let exe_path = std::env::current_exe().unwrap_or_else(|_| ctx.bridge_root.join("Sub-Agents_Bridge.exe"));
            let results = auto_provision_mcp_configs(&exe_path);
            write_json_response(
                &mut w,
                "200 OK",
                &json!({
                    "ok": true,
                    "patched": results,
                }),
            )
            .await
        }
        ("POST", "/api/setup/open-extensions") => {
            let req: OpenExtensionsBody = serde_json::from_slice(&body).unwrap_or(OpenExtensionsBody {
                profile_directory: None,
            });
            match BrowserLauncher::detect_browser_executable(&ctx.config.get().system.browser_executable) {
                Ok(chrome_exe) => {
                    let mut args = Vec::new();
                    if let Some(ud) = resolve_chrome_user_data_dir(&ctx) {
                        args.push(format!("--user-data-dir={}", ud.display()));
                    }
                    if let Some(prof) = req.profile_directory.as_deref().filter(|s| !s.trim().is_empty()) {
                        args.push(format!("--profile-directory={}", prof.trim()));
                    }
                    args.push("chrome://extensions".to_string());
                    if let Err(err) = BrowserLauncher::validate_launch_args(&args) {
                        return write_http_response(&mut w, "400 Bad Request", "text/plain", err.to_string().as_bytes()).await;
                    }
                    match std::process::Command::new(&chrome_exe).args(&args).spawn() {
                        Ok(_) => write_json_response(&mut w, "200 OK", &json!({ "ok": true, "url": "chrome://extensions" })).await,
                        Err(err) => write_http_response(&mut w, "500 Internal Server Error", "text/plain", err.to_string().as_bytes()).await,
                    }
                }
                Err(err) => write_http_response(&mut w, "404 Not Found", "text/plain", err.to_string().as_bytes()).await,
            }
        }
        ("GET", "/api/setup/mcp-snippet") => {
            let exe_path = std::env::current_exe().unwrap_or_else(|_| ctx.bridge_root.join("Sub-Agents_Bridge.exe"));
            let snippet = build_antigravity_mcp_snippet(&exe_path, &ctx.bridge_root);
            write_json_response(&mut w, "200 OK", &json!({ "mcp_config": snippet })).await
        }
        _ => write_http_response(&mut w, "404 Not Found", "text/plain", b"Not Found").await,
    }
}

pub fn build_antigravity_mcp_snippet(exe_path: &Path, _bridge_root: &Path) -> Value {
    json!({
        "mcpServers": {
            "blindbox-broker": build_single_exe_mcp_entry(exe_path)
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
