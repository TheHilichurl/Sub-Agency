use blindbox_broker::blindbox::BlindboxPackager;
use blindbox_broker::bootstrap::{
    check_profile_extension_installed, patch_mcp_config_file, provision_initial_slots,
    unpatch_mcp_config_file,
};
use blindbox_broker::broker::models::{
    DispatchTaskInput, QuotaInfo, QuotaStatus, SlotRuntime, SlotState,
};
use blindbox_broker::broker::{BoxFuture, Broker, NoopTransport, SlotLauncher};
use blindbox_broker::config::{ConfigManager, RuntimeConfig, SlotDefinition, SlotsConfig, SystemConfig};
use blindbox_broker::desktop::dashboard::start_dashboard_server;
use blindbox_broker::desktop::profiles::discover_browser_profiles;
use blindbox_broker::desktop::tray::OperatorController;
use blindbox_broker::lock::FileLockManager;
use blindbox_broker::native_msg::framing::{
    read_native_frame, write_native_frame, DEFAULT_MAX_NATIVE_FRAME_BYTES,
};
use blindbox_broker::native_msg::protocol::{DaemonToExtMessage, ExtToDaemonMessage};
use blindbox_broker::native_msg::{NativeMessagingMultiplexer, PINNED_EXTENSION_ID};
use chrono::Utc;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::Command;

struct PidCleanupGuard(PathBuf);
impl Drop for PidCleanupGuard {
    fn drop(&mut self) {
        if let Ok(pid_str) = std::fs::read_to_string(&self.0) {
            let pid_str = pid_str.trim();
            if !pid_str.is_empty() {
                let _ = std::process::Command::new("taskkill")
                    .args(["/F", "/PID", pid_str])
                    .output();
            }
        }
    }
}

async fn mcp_call_line(
    stdin: &mut tokio::process::ChildStdin,
    stdout: &mut BufReader<tokio::process::ChildStdout>,
    id: u64,
    method: &str,
    params: Value,
) -> Value {
    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params
    });
    let mut bytes = serde_json::to_vec(&req).unwrap();
    bytes.push(b'\n');
    stdin.write_all(&bytes).await.unwrap();
    stdin.flush().await.unwrap();

    let mut line = String::new();
    let n = stdout.read_line(&mut line).await.unwrap();
    assert!(
        n > 0,
        "unexpected EOF reading JSON-RPC response from Sub-Agents_Bridge --mcp-shim"
    );
    serde_json::from_str(&line).unwrap()
}

async fn http_request(
    port: u16,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&str>,
) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let body_bytes = body.map(|b| b.as_bytes()).unwrap_or(&[]);
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Bridge-Token: {token}\r\nConnection: close\r\n"
    );
    if !body_bytes.is_empty() {
        req.push_str("Content-Type: application/json\r\n");
    }
    req.push_str(&format!("Content-Length: {}\r\n\r\n", body_bytes.len()));
    stream.write_all(req.as_bytes()).await.unwrap();
    if !body_bytes.is_empty() {
        stream.write_all(body_bytes).await.unwrap();
    }
    stream.flush().await.unwrap();

    let mut raw = String::new();
    stream.read_to_string(&mut raw).await.unwrap();
    let (head, resp_body) = raw.split_once("\r\n\r\n").unwrap_or((&raw, ""));
    let code = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .unwrap_or(0);
    (code, resp_body.to_string())
}

#[tokio::test]
async fn single_exe_isolated_bootstrap_multirepo_mcp_and_native_host() {
    let src_exe = PathBuf::from(env!("CARGO_BIN_EXE_Sub-Agents_Bridge"));
    assert!(src_exe.is_file(), "Sub-Agents_Bridge.exe must exist");

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    // 1. Copy ONLY the single Sub-Agents_Bridge.exe into an empty directory (no extension/ or config/ beside it!)
    let exe_only_dir = root.join("standalone_exe_dir");
    std::fs::create_dir_all(&exe_only_dir).unwrap();
    let single_exe = exe_only_dir.join("Sub-Agents_Bridge.exe");
    std::fs::copy(&src_exe, &single_exe).unwrap();

    // 2. Create two separate simulated target repositories (FakeRepoA & FakeRepoB) with same relative filename!
    let repo_a = root.join("FakeRepoA");
    let repo_b = root.join("FakeRepoB");
    std::fs::create_dir_all(repo_a.join("src")).unwrap();
    std::fs::create_dir_all(repo_b.join("src")).unwrap();
    std::fs::write(repo_a.join("src/shared.rs"), b"pub const REPO: &str = \"A\";\n").unwrap();
    std::fs::write(repo_b.join("src/shared.rs"), b"pub const REPO: &str = \"B\";\n").unwrap();

    let app_data = root.join("app_data");
    let _cleanup = PidCleanupGuard(app_data.join("bridge.pid"));
    let uid = ulid::Ulid::new().to_string();
    let mcp_pipe = format!(r"\\.\pipe\bbx_single_mcp_{uid}");
    let nat_pipe = format!(r"\\.\pipe\bbx_single_nat_{uid}");
    let mutex_name = format!(r"Local\BbxSingleExe_{uid}");

    // 3. Spawn Sub-Agents_Bridge.exe --mcp-shim from FakeRepoA (with redirected stdio on WINDOWS_GUI binary!)
    let mut shim_a = Command::new(&single_exe)
        .arg("--mcp-shim")
        .current_dir(&repo_a)
        .env("BLINDBOX_APP_DATA_OVERRIDE", &app_data)
        .env("BLINDBOX_SKIP_HOST_PROVISION", "1")
        .env("BLINDBOX_MCP_PIPE", &mcp_pipe)
        .env("BLINDBOX_NATIVE_PIPE", &nat_pipe)
        .env("BLINDBOX_MUTEX_NAME", &mutex_name)
        .env("BLINDBOX_NO_TRAY", "1")
        .env("BLINDBOX_NO_AUTO_LAUNCH", "1")
        .env_remove("BLINDBOX_WORKSPACE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let mut a_in = shim_a.stdin.take().unwrap();
    let mut a_out = BufReader::new(shim_a.stdout.take().unwrap());

    let init_a = mcp_call_line(&mut a_in, &mut a_out, 1, "initialize", json!({})).await;
    assert_eq!(init_a["result"]["serverInfo"]["name"], "blindbox-broker");

    // Verify embedded extension assets were auto-extracted into app_data/extension!
    assert!(app_data.join("extension/manifest.json").is_file());
    assert!(app_data.join("extension/dist/background.js").is_file());
    assert!(app_data.join("extension/dist/content.js").is_file());
    assert!(app_data.join("extension/selectors.json").is_file());
    assert!(app_data.join("extension/rules/asset_diet.json").is_file());
    assert!(app_data.join("native_host_manifest.json").is_file());

    // Initial bootstrap MUST create empty slots.toml (guided 1-by-1 flow, zero bulk profile dump!)
    let initial_slots: SlotsConfig =
        toml::from_str(&std::fs::read_to_string(app_data.join("config/slots.toml")).unwrap())
            .unwrap();
    assert!(initial_slots.slots.is_empty());

    // Verify native_host_manifest.json points to single_exe directly with zero args
    let nh_manifest: Value =
        serde_json::from_str(&std::fs::read_to_string(app_data.join("native_host_manifest.json")).unwrap())
            .unwrap();
    assert_eq!(
        PathBuf::from(nh_manifest["path"].as_str().unwrap()),
        single_exe
    );

    // Dispatch job in FakeRepoA for relative path "src/shared.rs"
    let disp_a = mcp_call_line(
        &mut a_in,
        &mut a_out,
        2,
        "tools/call",
        json!({
            "name": "dispatch_blindbox",
            "arguments": {
                "tasks": [{
                    "role": "coder",
                    "instruction": "Read Repo A shared.rs",
                    "read_files": [],
                    "write_files": ["src/shared.rs"]
                }]
            }
        }),
    )
    .await;
    let job_a = disp_a["result"]["structuredContent"]["jobs"][0]["job_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        disp_a["result"]["structuredContent"]["jobs"][0]["status"],
        "QUEUED"
    );

    // Verify snapshot copied FakeRepoA's exact content
    let snap_a = std::fs::read_to_string(
        app_data
            .join("blindbox/jobs")
            .join(&job_a)
            .join("context/src/shared.rs"),
    )
    .unwrap();
    assert!(snap_a.contains("\"A\""));

    // 4. Spawn second MCP shim concurrently from FakeRepoB -> locking "src/shared.rs" MUST NOT conflict with FakeRepoA!
    let mut shim_b = Command::new(&single_exe)
        .arg("--mcp-shim")
        .current_dir(&repo_b)
        .env("BLINDBOX_APP_DATA_OVERRIDE", &app_data)
        .env("BLINDBOX_SKIP_HOST_PROVISION", "1")
        .env("BLINDBOX_MCP_PIPE", &mcp_pipe)
        .env("BLINDBOX_NATIVE_PIPE", &nat_pipe)
        .env("BLINDBOX_MUTEX_NAME", &mutex_name)
        .env("BLINDBOX_NO_TRAY", "1")
        .env("BLINDBOX_NO_AUTO_LAUNCH", "1")
        .env_remove("BLINDBOX_WORKSPACE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let mut b_in = shim_b.stdin.take().unwrap();
    let mut b_out = BufReader::new(shim_b.stdout.take().unwrap());

    let disp_b = mcp_call_line(
        &mut b_in,
        &mut b_out,
        1,
        "tools/call",
        json!({
            "name": "dispatch_blindbox",
            "arguments": {
                "tasks": [{
                    "role": "coder",
                    "instruction": "Read Repo B shared.rs",
                    "read_files": [],
                    "write_files": ["src/shared.rs"]
                }]
            }
        }),
    )
    .await;
    assert_eq!(
        disp_b["result"]["structuredContent"]["jobs"][0]["status"],
        "QUEUED"
    );
    let job_b = disp_b["result"]["structuredContent"]["jobs"][0]["job_id"]
        .as_str()
        .unwrap()
        .to_string();
    let snap_b = std::fs::read_to_string(
        app_data
            .join("blindbox/jobs")
            .join(&job_b)
            .join("context/src/shared.rs"),
    )
    .unwrap();
    assert!(snap_b.contains("\"B\""));

    // 5. Add a slot config via slots.toml (wait briefly for hot-reload) and connect Native Messaging Host
    std::fs::write(
        app_data.join("config/slots.toml"),
        "[[slots]]\nslot_id = \"slot_single_01\"\nprofile_directory = \"Profile 1\"\nrole = \"coder\"\npriority = 10\nenabled = true\n",
    )
    .unwrap();
    tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;

    let mut nh = Command::new(&single_exe)
        .arg(format!("chrome-extension://{PINNED_EXTENSION_ID}/"))
        .env("BLINDBOX_APP_DATA_OVERRIDE", &app_data)
        .env("BLINDBOX_SKIP_HOST_PROVISION", "1")
        .env("BLINDBOX_MCP_PIPE", &mcp_pipe)
        .env("BLINDBOX_NATIVE_PIPE", &nat_pipe)
        .env("BLINDBOX_MUTEX_NAME", &mutex_name)
        .env("BLINDBOX_NO_TRAY", "1")
        .env("BLINDBOX_NO_AUTO_LAUNCH", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let mut nh_in = nh.stdin.take().unwrap();
    let mut nh_out = BufReader::new(nh.stdout.take().unwrap());

    let reg = serde_json::to_vec(&ExtToDaemonMessage::RegisterSlot {
        profile_dir: "Profile 1".into(),
        extension_version: "0.2.0".into(),
        browser_pid: 8888,
        initial_state: Some(SlotState::Idle),
    })
    .unwrap();
    write_native_frame(&mut nh_in, &reg).await.unwrap();

    let ack_bytes = read_native_frame(&mut nh_out, DEFAULT_MAX_NATIVE_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    match serde_json::from_slice::<DaemonToExtMessage>(&ack_bytes).unwrap() {
        DaemonToExtMessage::RegisterAck { slot_id, .. } => {
            assert_eq!(slot_id, "slot_single_01");
        }
        other => panic!("expected RegisterAck, got {other:?}"),
    }

    drop(nh_in);
    drop(nh_out);
    let _ = nh.wait().await;
    drop(a_in);
    drop(a_out);
    let _ = shim_a.wait().await;
    drop(b_in);
    drop(b_out);
    let _ = shim_b.wait().await;
}

#[test]
fn chrome_only_discovery_and_empty_initial_slots() {
    let profiles = discover_browser_profiles();
    assert!(profiles.iter().all(|p| p.browser == "chrome"));

    let tmp = TempDir::new().unwrap();
    let cfg_dir = tmp.path().join("config");
    let count = provision_initial_slots(&cfg_dir).unwrap();
    assert_eq!(count, 0);
    let parsed: SlotsConfig =
        toml::from_str(&std::fs::read_to_string(cfg_dir.join("slots.toml")).unwrap()).unwrap();
    assert!(parsed.slots.is_empty());
}

#[tokio::test]
async fn guided_add_profile_quota_propagation_and_idle_close_offline() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("config")).unwrap();
    std::fs::write(
        root.join("config/system.toml"),
        "master_switch = true\nauto_launch_chrome = true\ndefault_slot_quota_limit = 50\n",
    )
    .unwrap();
    std::fs::write(root.join("config/slots.toml"), "slots = []\n").unwrap();

    let cfg = ConfigManager::load(
        root.join("config/system.toml"),
        root.join("config/slots.toml"),
    )
    .unwrap();
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(root).unwrap());
    let mux = NativeMessagingMultiplexer::new();
    let broker = Broker::new(
        Arc::clone(&cfg),
        locks,
        packager,
        Arc::clone(&mux) as _,
    );
    mux.attach_broker(Arc::clone(&broker));
    let ctrl = OperatorController::new(Arc::clone(&broker), Arc::clone(&cfg));
    let info = start_dashboard_server(0, root.to_path_buf(), ctrl, cfg, Arc::clone(&mux))
        .await
        .unwrap();

    // 1. Add one profile via guided POST /api/profiles/add
    let add_body = json!({
        "profile_directory": "Worker_Alpha",
        "role": "coder",
        "priority": 15
    })
    .to_string();
    let (code, resp) = http_request(
        info.port,
        "POST",
        "/api/profiles/add",
        &info.token,
        Some(&add_body),
    )
    .await;
    assert_eq!(code, 200, "add profile failed: {resp}");
    let add_val: Value = serde_json::from_str(&resp).unwrap();
    let slot_id = add_val["slot"]["slot_id"].as_str().unwrap().to_string();
    assert_eq!(slot_id, "slot_chrome_worker_alpha");

    // 2. Register slot via Native Pipe & report HEARTBEAT with QuotaInfo
    let pipe_name = format!(r"\\.\pipe\bbx_quota_nat_{}", ulid::Ulid::new());
    mux.start_named_pipe_server(&pipe_name).unwrap();
    let client = tokio::net::windows::named_pipe::ClientOptions::new()
        .open(&pipe_name)
        .unwrap();
    let (pr, mut pw) = tokio::io::split(client);
    let mut pr_reader = BufReader::new(pr);

    let reg = serde_json::to_vec(&ExtToDaemonMessage::RegisterSlot {
        profile_dir: "Worker_Alpha".into(),
        extension_version: "0.2.0".into(),
        browser_pid: 4321,
        initial_state: Some(SlotState::Idle),
    })
    .unwrap();
    write_native_frame(&mut pw, &reg).await.unwrap();
    let _ = read_native_frame(&mut pr_reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();

    let hb = serde_json::to_vec(&ExtToDaemonMessage::Heartbeat {
        slot_id: slot_id.clone(),
        state: SlotState::Idle,
        tab_id: Some(99),
        active_job_id: None,
        heap_mb: Some(64.5),
        quota: Some(QuotaInfo {
            status: QuotaStatus::Low,
            remaining_percent: Some(18.0),
            remaining_requests: Some(9),
            limit_requests: Some(50),
            used_in_window: 41,
            reset_at: Some("18:00".into()),
            plan_tier: Some("Gemini Pro".into()),
            source: "dom_signal".into(),
            raw_label: Some("9/50 remaining".into()),
            updated_at: Utc::now(),
        }),
    })
    .unwrap();
    write_native_frame(&mut pw, &hb).await.unwrap();
    tokio::time::sleep(tokio::time::Duration::from_millis(80)).await;

    let (st_code, st_resp) = http_request(info.port, "GET", "/api/status", &info.token, None).await;
    assert_eq!(st_code, 200);
    let st_val: Value = serde_json::from_str(&st_resp).unwrap();
    assert_eq!(st_val["slots"][0]["quota"]["status"], "LOW");
    assert_eq!(st_val["slots"][0]["quota"]["remaining_percent"], 18.0);
    assert_eq!(st_val["slots"][0]["quota"]["plan_tier"], "Gemini Pro");

    // 3. Close IDLE Chrome pipe -> slot MUST move to OFFLINE (NOT QUARANTINED!)
    drop(pr_reader);
    drop(pw);
    tokio::time::sleep(tokio::time::Duration::from_millis(80)).await;

    let (st_code2, st_resp2) = http_request(info.port, "GET", "/api/status", &info.token, None).await;
    assert_eq!(st_code2, 200);
    let st_val2: Value = serde_json::from_str(&st_resp2).unwrap();
    assert_eq!(st_val2["slots"][0]["state"], "OFFLINE");
    assert_eq!(st_val2["slots"][0]["quota"]["status"], "LOW");

    // 4. Delete profile cleanly
    let (del_code, _) = http_request(
        info.port,
        "DELETE",
        &format!("/api/slots/{slot_id}"),
        &info.token,
        None,
    )
    .await;
    assert_eq!(del_code, 200);
    let (st_code3, st_resp3) = http_request(info.port, "GET", "/api/status", &info.token, None).await;
    assert_eq!(st_code3, 200);
    let st_val3: Value = serde_json::from_str(&st_resp3).unwrap();
    assert!(st_val3["slots"].as_array().unwrap().is_empty());
}

struct MockRecordingLauncher {
    launched: StdMutex<Vec<String>>,
}

impl SlotLauncher for MockRecordingLauncher {
    fn can_launch(&self) -> bool {
        true
    }
    fn launch_slot<'a>(&'a self, slot: &'a SlotRuntime) -> BoxFuture<'a, Result<(), String>> {
        self.launched.lock().unwrap().push(slot.profile_directory.clone());
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn on_demand_auto_launch_triggers_for_offline_slot() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/a.rs"), b"fn a() {}").unwrap();

    let mut sys = SystemConfig::default();
    sys.auto_launch_chrome = true;
    let slots = SlotsConfig {
        slots: vec![SlotDefinition {
            slot_id: "slot_auto_1".into(),
            profile_directory: "Worker_Auto".into(),
            role: "coder".into(),
            proxy_url: None,
            priority: 10,
            enabled: true,
            target_url: Some("https://gemini.google.com/app".into()),
        }],
    };
    let cfg = ConfigManager::from_runtime(RuntimeConfig { system: sys, slots }).unwrap();
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(root).unwrap());
    let broker = Broker::new(cfg, locks, packager, Arc::new(NoopTransport));
    let launcher = Arc::new(MockRecordingLauncher {
        launched: StdMutex::new(Vec::new()),
    });
    broker.set_launcher(launcher.clone());

    // Dispatch job while slot is OFFLINE -> triggers SlotLauncher::launch_slot & sets slot to WAKING
    let _ = broker
        .dispatch_blindbox(
            None,
            vec![DispatchTaskInput {
                role: "coder".into(),
                instruction: "Run task".into(),
                read_files: vec!["src/a.rs".into()],
                write_files: vec![],
                priority: None,
            }],
        )
        .await
        .unwrap();

    assert_eq!(launcher.launched.lock().unwrap().as_slice(), &["Worker_Auto"]);
    let current = broker.list_slots().await;
    assert_eq!(current[0].state, SlotState::Waking);
}

#[test]
fn auto_patch_mcp_config_preserves_existing_servers_and_creates_backup() {
    let tmp = TempDir::new().unwrap();
    let mcp_path = tmp.path().join("mcp_config.json");
    let orig = json!({
        "mcpServers": {
            "other-tool": {
                "command": "npx",
                "args": ["-y", "other-server"]
            }
        },
        "customSetting": true
    });
    std::fs::write(&mcp_path, serde_json::to_vec_pretty(&orig).unwrap()).unwrap();

    let exe = PathBuf::from(r"C:\Apps\Sub-Agents_Bridge.exe");
    let res = patch_mcp_config_file(&mcp_path, &exe);
    assert!(res.patched);
    assert!(res.error.is_none());
    assert!(tmp.path().join("mcp_config.json.bak").is_file());

    let updated: Value = serde_json::from_str(&std::fs::read_to_string(&mcp_path).unwrap()).unwrap();
    assert_eq!(updated["customSetting"], true);
    assert_eq!(updated["mcpServers"]["other-tool"]["command"], "npx");
    assert_eq!(
        updated["mcpServers"]["blindbox-broker"]["command"],
        r"C:\Apps\Sub-Agents_Bridge.exe"
    );
    assert_eq!(
        updated["mcpServers"]["blindbox-broker"]["args"][0],
        "--mcp-shim"
    );

    assert!(unpatch_mcp_config_file(&mcp_path).unwrap());
    let after_unpatch: Value =
        serde_json::from_str(&std::fs::read_to_string(&mcp_path).unwrap()).unwrap();
    assert!(after_unpatch["mcpServers"].get("blindbox-broker").is_none());
    assert_eq!(after_unpatch["mcpServers"]["other-tool"]["command"], "npx");
}

#[test]
fn extension_readiness_detects_installed_id_in_chrome_preferences() {
    let tmp = TempDir::new().unwrap();
    let prof_dir = tmp.path().join("Profile 1");
    std::fs::create_dir_all(&prof_dir).unwrap();
    std::fs::write(
        prof_dir.join("Preferences"),
        json!({
            "extensions": {
                "settings": {
                    PINNED_EXTENSION_ID: { "state": 1 }
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    assert!(check_profile_extension_installed(
        tmp.path(),
        "Profile 1",
        PINNED_EXTENSION_ID
    ));
    assert!(!check_profile_extension_installed(
        tmp.path(),
        "Profile 2",
        PINNED_EXTENSION_ID
    ));
}
