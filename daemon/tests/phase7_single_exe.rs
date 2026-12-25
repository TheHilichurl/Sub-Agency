use blindbox_broker::blindbox::{compute_sha256_bytes, BlindboxPackager};
use blindbox_broker::bootstrap::{
    check_profile_extension_installed, patch_mcp_config_file, provision_initial_slots,
    sync_global_auto_mcp_rule, unpatch_mcp_config_file, validate_c_drive_folder,
};
use blindbox_broker::broker::models::{
    AwaitMode, DispatchTaskInput, QuotaInfo, QuotaStatus, SlotRuntime, SlotState,
};
use blindbox_broker::broker::{BoxFuture, Broker, NoopTransport, SlotLauncher};
use blindbox_broker::config::{
    ConfigManager, LoadBalancingMode, RuntimeConfig, SlotDefinition, SlotsConfig, SystemConfig,
};
use blindbox_broker::desktop::native_ui::{AddProfileParams, BridgeUiService, AVAILABLE_MODELS};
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
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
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

#[tokio::test]
async fn single_exe_isolated_bootstrap_multirepo_mcp_and_native_host() {
    let src_exe = PathBuf::from(env!("CARGO_BIN_EXE_OrbitAgents"));
    assert!(src_exe.is_file(), "OrbitAgents.exe must exist");

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    let exe_only_dir = root.join("standalone_exe_dir");
    std::fs::create_dir_all(&exe_only_dir).unwrap();
    let single_exe = exe_only_dir.join("OrbitAgents.exe");
    std::fs::copy(&src_exe, &single_exe).unwrap();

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

    let mut shim_a = Command::new(&single_exe)
        .arg("--mcp-shim")
        .current_dir(&repo_a)
        .env("BLINDBOX_APP_DATA_OVERRIDE", &app_data)
        .env("BLINDBOX_SKIP_HOST_PROVISION", "1")
        .env("BLINDBOX_AUTO_START_BRIDGE", "1")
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

    assert!(app_data.join("extension/manifest.json").is_file());
    assert!(app_data.join("extension/dist/background.js").is_file());
    assert!(app_data.join("extension/dist/content.js").is_file());
    assert!(app_data.join("extension/selectors.json").is_file());
    assert!(app_data.join("extension/rules/asset_diet.json").is_file());
    assert!(app_data.join("native_host_manifest.json").is_file());

    let initial_slots: SlotsConfig =
        toml::from_str(&std::fs::read_to_string(app_data.join("config/slots.toml")).unwrap())
            .unwrap();
    assert!(initial_slots.slots.is_empty());

    let nh_manifest: Value =
        serde_json::from_str(&std::fs::read_to_string(app_data.join("native_host_manifest.json")).unwrap())
            .unwrap();
    assert_eq!(
        PathBuf::from(nh_manifest["path"].as_str().unwrap()),
        single_exe
    );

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

    let snap_a = std::fs::read_to_string(
        repo_a
            .join("agent-workspace/jobs")
            .join(&job_a)
            .join("context/src/shared.rs"),
    )
    .unwrap();
    assert!(snap_a.contains("\"A\""));
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        let attrs = std::fs::metadata(repo_a.join("agent-workspace"))
            .unwrap()
            .file_attributes();
        assert_ne!(attrs & 0x2, 0, "agent-workspace must be marked hidden");
    }

    let mut shim_b = Command::new(&single_exe)
        .arg("--mcp-shim")
        .current_dir(&repo_b)
        .env("BLINDBOX_APP_DATA_OVERRIDE", &app_data)
        .env("BLINDBOX_SKIP_HOST_PROVISION", "1")
        .env("BLINDBOX_AUTO_START_BRIDGE", "1")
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
        repo_b
            .join("agent-workspace/jobs")
            .join(&job_b)
            .join("context/src/shared.rs"),
    )
    .unwrap();
    assert!(snap_b.contains("\"B\""));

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
        .env("BLINDBOX_AUTO_START_BRIDGE", "1")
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
        bundle_nonce: None,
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_ui_service_add_profile_model_select_quota_refresh_and_idle_offline() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("config")).unwrap();
    std::fs::write(
        root.join("config/system.toml"),
        "master_switch = true\nauto_launch_chrome = true\ndefault_slot_quota_limit = 50\nload_balancing_mode = \"round_robin\"\nselected_model = \"Auto\"\nquota_refresh_interval_sec = 30\n",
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
    let (shutdown_tx, _shutdown_rx) = tokio::sync::watch::channel(false);

    let svc = BridgeUiService {
        bridge_root: root.to_path_buf(),
        runtime: tokio::runtime::Handle::current(),
        controller: ctrl,
        config: Arc::clone(&cfg),
        mux: Arc::clone(&mux),
        shutdown_tx,
    };

    // Use spawn_blocking for sync methods that call runtime.block_on
    let svc_add = svc.clone();
    let added = tokio::task::spawn_blocking(move || {
        svc_add.add_chrome_profile(AddProfileParams {
            profile_directory: "Worker_Alpha".into(),
            slot_id: None,
            role: "coder".into(),
            priority: 15,
            proxy_url: None,
            target_url: "https://gemini.google.com/app".into(),
            preferred_model: None,
        })
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(added.slot_id, "slot_chrome_worker_alpha");

    // Connect slot via Native Pipe
    let pipe_name = format!(r"\\.\pipe\bbx_ui_nat_{}", ulid::Ulid::new());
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
        bundle_nonce: None,
    })
    .unwrap();
    write_native_frame(&mut pw, &reg).await.unwrap();
    let _ = read_native_frame(&mut pr_reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();

    // Test Model Selection broadcast from UI service -> SET_MODEL frame arrives at Extension
    let svc_mdl = svc.clone();
    tokio::task::spawn_blocking(move || {
        svc_mdl.set_selected_model("Gemini 2.5 Pro").unwrap();
    })
    .await
    .unwrap();

    let model_frame = read_native_frame(&mut pr_reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    match serde_json::from_slice::<DaemonToExtMessage>(&model_frame).unwrap() {
        DaemonToExtMessage::SetModel { slot_id, model, .. } => {
            assert_eq!(slot_id, "slot_chrome_worker_alpha");
            assert_eq!(model, "Gemini 2.5 Pro (Medium)");
        }
        other => panic!("expected SetModel, got {other:?}"),
    }

    // Test Auto Quota Refresh -> PROBE_QUOTA frame arrives at Extension & QUOTA_UPDATE updates snapshot
    let svc_probe = svc.clone();
    let probed_cnt = tokio::task::spawn_blocking(move || svc_probe.refresh_all_quotas())
        .await
        .unwrap();
    assert_eq!(probed_cnt, 1);

    let probe_frame = read_native_frame(&mut pr_reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        serde_json::from_slice::<DaemonToExtMessage>(&probe_frame).unwrap(),
        DaemonToExtMessage::ProbeQuota { .. }
    ));

    let q_upd = serde_json::to_vec(&ExtToDaemonMessage::QuotaUpdate {
        slot_id: added.slot_id.clone(),
        quota: QuotaInfo {
            status: QuotaStatus::Low,
            remaining_percent: Some(18.0),
            weekly_remaining_percent: None,
            remaining_requests: Some(9),
            limit_requests: Some(50),
            used_in_window: 41,
            reset_at: Some("18:00".into()),
            weekly_reset_at: None,
            plan_tier: Some("Gemini Pro".into()),
            active_model: Some("2.5 Pro".into()),
            provider: Some("gemini".into()),
            available_models: None,
            source: "dom_signal".into(),
            raw_label: Some("9/50 remaining".into()),
            learned_model_header: None,
            learned_model_endpoint: None,
            auth_status: None,
            updated_at: Utc::now(),
        },
    })
    .unwrap();
    write_native_frame(&mut pw, &q_upd).await.unwrap();
    tokio::time::sleep(tokio::time::Duration::from_millis(80)).await;

    let svc_snap = svc.clone();
    let snap = tokio::task::spawn_blocking(move || svc_snap.snapshot())
        .await
        .unwrap();
    assert_eq!(snap.selected_model, "Gemini 2.5 Pro");
    let q = snap.slots[0].quota.as_ref().unwrap();
    assert_eq!(q.status, QuotaStatus::Low);
    assert_eq!(q.remaining_percent, Some(18.0));
    assert_eq!(q.active_model.as_deref(), Some("2.5 Pro"));

    assert!(AVAILABLE_MODELS.contains(&"Neon"));
    let svc_neon = svc.clone();
    tokio::task::spawn_blocking(move || {
        svc_neon
            .set_selected_model_and_effort("4 Neon", "High")
            .unwrap();
    })
    .await
    .unwrap();
    let neon_frame = read_native_frame(&mut pr_reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    match serde_json::from_slice::<DaemonToExtMessage>(&neon_frame).unwrap() {
        DaemonToExtMessage::SetModel { model, .. } => assert_eq!(model, "4 Neon (High)"),
        other => panic!("expected SetModel 4 Neon (High), got {other:?}"),
    }

    // Close IDLE Chrome pipe -> transitions to OFFLINE (NOT QUARANTINED)
    drop(pr_reader);
    drop(pw);
    tokio::time::sleep(tokio::time::Duration::from_millis(80)).await;

    let svc_snap2 = svc.clone();
    let snap2 = tokio::task::spawn_blocking(move || svc_snap2.snapshot())
        .await
        .unwrap();
    assert_eq!(snap2.slots[0].state, SlotState::Offline);

    // Delete profile via UI service
    let svc_del = svc.clone();
    let sid_del = added.slot_id.clone();
    tokio::task::spawn_blocking(move || svc_del.delete_slot(&sid_del).unwrap())
        .await
        .unwrap();

    let svc_snap3 = svc;
    let snap3 = tokio::task::spawn_blocking(move || svc_snap3.snapshot())
        .await
        .unwrap();
    assert!(snap3.slots.is_empty());
}

#[tokio::test]
async fn fair_round_robin_distributes_jobs_equally_across_all_accounts() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/item.rs"), b"pub fn x() -> i32 { 1 }\n").unwrap();

    let mut sys = SystemConfig::default();
    sys.cooldown_ms = 0;
    sys.load_balancing_mode = LoadBalancingMode::RoundRobin;
    sys.selected_model = "Gemini 2.5 Flash".into();
    sys.worker_model = "Gemini 2.5 Flash".into();

    let slots = SlotsConfig {
        slots: (1..=3)
            .map(|i| SlotDefinition {
                slot_id: format!("slot_rr_{i}"),
                profile_directory: format!("Profile {i}"),
                role: "coder".into(),
                provider: "gemini".into(),
                proxy_url: None,
                priority: if i == 1 { 100 } else { 10 }, // Even with different priorities, RoundRobin must balance!
                enabled: true,
                target_url: Some("https://gemini.google.com/app".into()),
            })
            .collect(),
    };

    let cfg = ConfigManager::from_runtime(RuntimeConfig { system: sys, slots }).unwrap();
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(root).unwrap());
    let mux = NativeMessagingMultiplexer::new();
    let broker = Broker::new(cfg, locks, packager, Arc::clone(&mux) as _);
    mux.attach_broker(Arc::clone(&broker));

    let pipe_name = format!(r"\\.\pipe\bbx_rr_nat_{}", ulid::Ulid::new());
    mux.start_named_pipe_server(&pipe_name).unwrap();

    let counts = Arc::new(StdMutex::new(HashMap::<String, usize>::new()));
    let mut worker_tasks = Vec::new();

    for i in 1..=3 {
        let client = tokio::net::windows::named_pipe::ClientOptions::new()
            .open(&pipe_name)
            .unwrap();
        let (pr, mut pw) = tokio::io::split(client);
        let mut reader = BufReader::new(pr);
        let prof = format!("Profile {i}");

        let reg = serde_json::to_vec(&ExtToDaemonMessage::RegisterSlot {
            profile_dir: prof,
            extension_version: "0.2.0".into(),
            browser_pid: 5000 + i as u32,
            initial_state: Some(SlotState::Idle),
            bundle_nonce: None,
        })
        .unwrap();
        write_native_frame(&mut pw, &reg).await.unwrap();
        let _ = read_native_frame(&mut reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();

        let counts_c = Arc::clone(&counts);
        worker_tasks.push(tokio::spawn(async move {
            while let Ok(Some(frame)) =
                read_native_frame(&mut reader, DEFAULT_MAX_NATIVE_FRAME_BYTES).await
            {
                let msg: DaemonToExtMessage = serde_json::from_slice(&frame).unwrap();
                if let DaemonToExtMessage::DispatchJob {
                    slot_id,
                    job_id,
                    selected_model,
                    ..
                } = msg
                {
                    assert_eq!(selected_model.as_deref(), Some("Gemini 2.5 Flash"));
                    *counts_c.lock().unwrap().entry(slot_id.clone()).or_insert(0) += 1;

                    let art = format!("done {job_id}");
                    let sha = compute_sha256_bytes(art.as_bytes());
                    let res = serde_json::to_vec(&ExtToDaemonMessage::JobResult {
                        slot_id: slot_id.clone(),
                        job_id,
                        status: "ok".into(),
                        output_path: None,
                        summary_path: None,
                        checksum_sha256: Some(sha),
                        error_code: None,
                        artifact_text: Some(art),
                        summary_text: Some("- done".into()),
                        result_kind: None,
                        executed_provider: None,
                        executed_model: None,
                        executed_lane: None,
                        msg_id: None,
                    })
                    .unwrap();
                    write_native_frame(&mut pw, &res).await.unwrap();
                }
            }
        }));
    }

    // Dispatch 6 sequential jobs -> 3 accounts must receive EXACTLY 2 jobs each!
    for idx in 1..=6 {
        let d = broker
            .dispatch_blindbox(
                None,
                vec![DispatchTaskInput {
                    role: "coder".into(),
                    instruction: format!("Task {idx}"),
                    read_files: vec!["src/item.rs".into()],
                    write_files: vec![],
                    priority: None,
                }],
            )
            .await
            .unwrap();
        let jid = d.jobs[0].job_id.clone();
        let res = broker.await_blindbox(vec![jid], AwaitMode::All, 5).await.unwrap();
        assert_eq!(res.completed.len(), 1);
        tokio::time::sleep(tokio::time::Duration::from_millis(15)).await;
    }

    let final_counts = counts.lock().unwrap().clone();
    assert_eq!(final_counts.get("slot_rr_1"), Some(&2));
    assert_eq!(final_counts.get("slot_rr_2"), Some(&2));
    assert_eq!(final_counts.get("slot_rr_3"), Some(&2));

    for t in worker_tasks {
        t.abort();
    }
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
            provider: "gemini".into(),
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

#[tokio::test]
async fn mcp_shim_standby_when_app_closed_and_auto_connects_when_app_opens() {
    let exe = PathBuf::from(env!("CARGO_BIN_EXE_OrbitAgents"));
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    let repo = root.join("Repo");
    std::fs::create_dir_all(repo.join("src")).unwrap();
    std::fs::write(repo.join("src/a.rs"), b"pub fn a() {}\n").unwrap();
    std::fs::write(repo.join("src/b.rs"), b"pub fn b() {}\n").unwrap();

    let app_data = root.join("app_data");
    let _cleanup = PidCleanupGuard(app_data.join("bridge.pid"));
    let uid = ulid::Ulid::new().to_string();
    let mcp_pipe = format!(r"\\.\pipe\bbx_standby_mcp_{uid}");
    let nat_pipe = format!(r"\\.\pipe\bbx_standby_nat_{uid}");
    let mutex_name = format!(r"Local\BbxStandby_{uid}");

    let mut shim = Command::new(&exe)
        .arg("--mcp-shim")
        .current_dir(&repo)
        .env("BLINDBOX_APP_DATA_OVERRIDE", &app_data)
        .env("BLINDBOX_SKIP_HOST_PROVISION", "1")
        .env("BLINDBOX_STANDBY_ONLY", "1")
        .env("BLINDBOX_MCP_PIPE", &mcp_pipe)
        .env("BLINDBOX_NATIVE_PIPE", &nat_pipe)
        .env("BLINDBOX_NO_TRAY", "1")
        .env("BLINDBOX_NO_AUTO_LAUNCH", "1")
        .env_remove("BLINDBOX_AUTO_START_BRIDGE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let mut s_in = shim.stdin.take().unwrap();
    let mut s_out = BufReader::new(shim.stdout.take().unwrap());

    let init = mcp_call_line(&mut s_in, &mut s_out, 1, "initialize", json!({})).await;
    assert_eq!(init["result"]["serverInfo"]["name"], "blindbox-broker");
    assert!(init["result"]["instructions"]
        .as_str()
        .unwrap()
        .contains("spawn_agents"));

    let tools = mcp_call_line(&mut s_in, &mut s_out, 2, "tools/list", json!({})).await;
    let tool_names: Vec<&str> = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(tool_names.contains(&"spawn_agents"));
    assert!(tool_names.contains(&"scan_workspace"));
    assert!(tool_names.contains(&"apply_blindbox"));
    assert!(tool_names.contains(&"rollback_blindbox"));
    assert_eq!(tool_names.len(), 24);

    let caps_off = mcp_call_line(
        &mut s_in,
        &mut s_out,
        3,
        "tools/call",
        json!({ "name": "list_capabilities", "arguments": {} }),
    )
    .await;
    assert_eq!(caps_off["result"]["structuredContent"]["app_active"], false);
    assert_eq!(caps_off["result"]["structuredContent"]["total_slots"], 0);
    // Crucial: Standby must NOT auto-spawn any background ghost process when closed.
    assert!(!app_data.join("bridge.pid").exists());

    // Now simulate the user launching Sub-Agents_Bridge.exe!
    let mut app = Command::new(&exe)
        .arg("--no-tray")
        .arg("--mutex")
        .arg(&mutex_name)
        .env("BLINDBOX_APP_DATA_OVERRIDE", &app_data)
        .env("BLINDBOX_SKIP_HOST_PROVISION", "1")
        .env("BLINDBOX_STANDBY_ONLY", "1")
        .env("BLINDBOX_MCP_PIPE", &mcp_pipe)
        .env("BLINDBOX_NATIVE_PIPE", &nat_pipe)
        .env("BLINDBOX_NO_TRAY", "1")
        .env("BLINDBOX_NO_AUTO_LAUNCH", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    for _ in 0..80 {
        if app_data.join("bridge.pid").is_file() {
            break;
        }
        tokio::time::sleep(tokio::time::Duration::from_millis(50)).await;
    }
    assert!(app_data.join("bridge.pid").is_file());
    tokio::time::sleep(tokio::time::Duration::from_millis(150)).await;

    // On the exact same open --mcp-shim session, the next request lazily switches to live pipe!
    let caps_on = mcp_call_line(
        &mut s_in,
        &mut s_out,
        4,
        "tools/call",
        json!({ "name": "list_capabilities", "arguments": {} }),
    )
    .await;
    assert_eq!(caps_on["result"]["structuredContent"]["app_active"], true);
    assert_eq!(
        caps_on["result"]["structuredContent"]["auto_mcp_delegation"],
        true
    );

    let spawned = mcp_call_line(
        &mut s_in,
        &mut s_out,
        5,
        "tools/call",
        json!({
            "name": "spawn_agents",
            "arguments": {
                "wait": false,
                "agents": [
                    { "name": "agent_a", "role": "coder", "task": "Inspect a.rs", "read_files": ["src/a.rs"] },
                    { "name": "agent_b", "role": "reviewer", "task": "Review b.rs", "read_files": ["src/b.rs"] }
                ]
            }
        }),
    )
    .await;
    assert_eq!(
        spawned["result"]["structuredContent"]["spawned_count"],
        2
    );
    assert_eq!(
        spawned["result"]["structuredContent"]["agents"][0]["name"],
        "agent_a"
    );
    assert_eq!(
        spawned["result"]["structuredContent"]["agents"][1]["name"],
        "agent_b"
    );

    let _ = shim.kill().await;
    let _ = app.kill().await;
}

#[test]
fn sync_global_auto_mcp_rule_preserves_user_rules_and_cleans_up() {
    let tmp = TempDir::new().unwrap();
    let rules = tmp.path().join("GEMINI.md");
    std::fs::write(&rules, "# My Custom Rule\nAlways write tests.\n").unwrap();

    assert!(sync_global_auto_mcp_rule(&rules, true).unwrap());
    let first = std::fs::read_to_string(&rules).unwrap();
    assert!(first.contains("# My Custom Rule\nAlways write tests."));
    assert!(first.contains("SUB_AGENTS_BRIDGE_AUTO_MCP_START"));
    assert!(first.contains("spawn_agents"));

    // Idempotent second call
    assert!(!sync_global_auto_mcp_rule(&rules, true).unwrap());

    // Disable cleans up only our block
    assert!(sync_global_auto_mcp_rule(&rules, false).unwrap());
    let after = std::fs::read_to_string(&rules).unwrap();
    assert_eq!(after.trim(), "# My Custom Rule\nAlways write tests.");
}

#[test]
fn validate_c_drive_folder_enforces_c_drive_subdir() {
    assert_eq!(
        validate_c_drive_folder(r" C:\SubAgentsBridge\ ").unwrap(),
        PathBuf::from(r"C:\SubAgentsBridge")
    );
    assert_eq!(
        validate_c_drive_folder("c:/Work/Bridge").unwrap(),
        PathBuf::from(r"C:\Work\Bridge")
    );
    assert!(validate_c_drive_folder(r"D:\Bridge").is_err());
    assert!(validate_c_drive_folder(r"C:\").is_err());
    assert!(validate_c_drive_folder(r"C:\..\Escape").is_err());
    assert!(validate_c_drive_folder("").is_err());
}

#[tokio::test]
async fn register_slot_with_queued_job_sends_ack_before_wake_without_quarantine() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/demo.rs"), b"pub fn demo() {}\n").unwrap();

    let sys = SystemConfig {
        master_switch: true,
        auto_launch_chrome: false,
        zero_dom_mode: false,
        ..SystemConfig::default()
    };
    let slots = SlotsConfig {
        slots: vec![SlotDefinition {
            slot_id: "slot_race_01".into(),
            profile_directory: "Profile 1".into(),
            role: "coder".into(),
            provider: "gemini".into(),
            proxy_url: None,
            priority: 10,
            enabled: true,
            target_url: Some("https://gemini.google.com/app".into()),
        }],
    };
    let cfg = ConfigManager::from_runtime(RuntimeConfig { system: sys, slots }).unwrap();
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(root).unwrap());
    let mux = NativeMessagingMultiplexer::new();
    let broker = Broker::new(cfg, locks, packager, Arc::clone(&mux) as _);
    mux.attach_broker(Arc::clone(&broker));

    // Queue job while slot is Offline (reproduces on-demand auto-launch flow)
    let _ = broker
        .dispatch_blindbox(
            None,
            vec![DispatchTaskInput {
                role: "coder".into(),
                instruction: "Inspect demo".into(),
                read_files: vec!["src/demo.rs".into()],
                write_files: vec![],
                priority: None,
            }],
        )
        .await
        .unwrap();

    let pipe_name = format!(r"\\.\pipe\bbx_race_nat_{}", ulid::Ulid::new());
    mux.start_named_pipe_server(&pipe_name).unwrap();
    let client = tokio::net::windows::named_pipe::ClientOptions::new()
        .open(&pipe_name)
        .unwrap();
    let (pr, mut pw) = tokio::io::split(client);
    let mut pr_reader = BufReader::new(pr);

    // Extension connects with initial_state = Hibernated -> must receive RegisterAck FIRST, then WakeTab!
    let reg = serde_json::to_vec(&ExtToDaemonMessage::RegisterSlot {
        profile_dir: "Profile 1".into(),
        extension_version: "0.2.0".into(),
        browser_pid: 9999,
        initial_state: Some(SlotState::Hibernated),
        bundle_nonce: None,
    })
    .unwrap();
    write_native_frame(&mut pw, &reg).await.unwrap();

    let f1 = read_native_frame(&mut pr_reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(
            serde_json::from_slice::<DaemonToExtMessage>(&f1).unwrap(),
            DaemonToExtMessage::RegisterAck { .. }
        ),
        "first frame must be RegisterAck"
    );

    let f2 = read_native_frame(&mut pr_reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(
            serde_json::from_slice::<DaemonToExtMessage>(&f2).unwrap(),
            DaemonToExtMessage::WakeTab { .. }
        ),
        "second frame must be WakeTab after connection is registered"
    );

    let states = broker.list_slots().await;
    assert_ne!(
        states[0].state,
        SlotState::Quarantined,
        "slot must NOT be quarantined when RegisterSlot arrives with queued jobs"
    );
}

#[test]
fn round_robin_prioritizes_highest_remaining_usage_first() {
    use blindbox_broker::broker::lifecycle::select_fair_slot;

    let make_slot = |id: &str, pct: f64, rem: u32, dispatched: u64| SlotRuntime {
        slot_id: id.into(),
        profile_directory: id.into(),
        role: "coder".into(),
        priority: 10,
        enabled: true,
        proxy_url: None,
        target_url: "https://gemini.google.com/app".into(),
        state: SlotState::Idle,
        active_job_id: None,
        active_role_label: None,
        active_job_started_at: None,
        tab_id: Some(1),
        heap_mb: None,
        browser_pid: Some(1),
        last_heartbeat: Some(Utc::now()),
        idle_since: Some(Utc::now()),
        quarantine_reason: None,
        jobs_dispatched: dispatched,
        last_dispatched_at: None,
        last_completed_at: None,
        recent_turn_timestamps: Default::default(),
        consecutive_failures: 0,
        total_failures: 0,
        total_successes: 0,
        health_cooldown_until: None,
        quota: Some(QuotaInfo {
            status: QuotaStatus::Ok,
            remaining_percent: Some(pct),
            weekly_remaining_percent: None,
            remaining_requests: Some(rem),
            limit_requests: Some(50),
            used_in_window: 50 - rem,
            reset_at: None,
            weekly_reset_at: None,
            plan_tier: None,
            active_model: None,
            provider: None,
            available_models: None,
            source: "usage_estimate".into(),
            raw_label: None,
            learned_model_header: None,
            learned_model_endpoint: None,
            auth_status: None,
            updated_at: Utc::now(),
        }),
        provider_accounts: Default::default(),
    };

    let s_40 = make_slot("slot_low", 40.0, 20, 0);
    let s_95 = make_slot("slot_high", 95.0, 48, 0);
    let s_92 = make_slot("slot_mid", 92.0, 46, 0);

    // Job 1 goes to highest remaining usage within top 90% band (95%)
    let first = select_fair_slot([&s_40, &s_95, &s_92].into_iter(), "coder", LoadBalancingMode::PriorityFirst, false)
        .unwrap()
        .slot_id
        .clone();
    assert_eq!(first, "slot_high");

    // Once slot_high has 1 dispatched job, Job 2 rotates intra-band to slot_mid (92%, same 90% band)
    let s_95_used = make_slot("slot_high", 95.0, 48, 1);
    let second = select_fair_slot([&s_40, &s_95_used, &s_92].into_iter(), "coder", LoadBalancingMode::RoundRobin, false)
        .unwrap()
        .slot_id
        .clone();
    assert_eq!(second, "slot_mid");

    // Once both top-band slots have 1 dispatched job, lower 40% slot stays protected and top-band slot_high (95%) runs again
    let s_92_used = make_slot("slot_mid", 92.0, 46, 1);
    let third = select_fair_slot([&s_40, &s_95_used, &s_92_used].into_iter(), "coder", LoadBalancingMode::RoundRobin, false)
        .unwrap()
        .slot_id
        .clone();
    assert_eq!(third, "slot_high");
}
