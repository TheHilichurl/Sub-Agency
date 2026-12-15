use blindbox_broker::blindbox::BlindboxPackager;
use blindbox_broker::broker::models::SlotState;
use blindbox_broker::broker::Broker;
use blindbox_broker::config::{ConfigManager, RuntimeConfig, SlotDefinition, SlotsConfig, SystemConfig};
use blindbox_broker::desktop::dashboard::start_dashboard_server;
use blindbox_broker::desktop::tray::{OperatorController, SingleInstanceGuard};
use blindbox_broker::lock::FileLockManager;
use blindbox_broker::native_msg::framing::{
    read_native_frame, write_native_frame, DEFAULT_MAX_NATIVE_FRAME_BYTES,
};
use blindbox_broker::native_msg::protocol::{DaemonToExtMessage, ExtToDaemonMessage};
use blindbox_broker::native_msg::NativeMessagingMultiplexer;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::Command;

async fn mcp_pipe_call(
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
    assert!(n > 0, "unexpected EOF from blindbox-mcp-shim");
    serde_json::from_str(&line).unwrap()
}

#[tokio::test]
async fn named_pipe_mcp_shim_autostart_and_abrupt_disconnect_lock_cleanup() {
    let shim_exe = PathBuf::from(env!("CARGO_BIN_EXE_blindbox-mcp-shim"));
    let bridge_exe = PathBuf::from(env!("CARGO_BIN_EXE_Sub-Agents_Bridge"));
    assert!(shim_exe.is_file(), "blindbox-mcp-shim.exe must be built");
    assert!(bridge_exe.is_file(), "Sub-Agents_Bridge.exe must be built");

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("config")).unwrap();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(
        root.join("config/system.toml"),
        "master_switch = true\narchitect_mode = \"ide_led\"\nstorage_mode = \"local_direct\"\n",
    )
    .unwrap();
    std::fs::write(
        root.join("config/slots.toml"),
        "[[slots]]\nslot_id = \"slot_worker_01\"\nprofile_directory = \"Profile 1\"\nrole = \"coder\"\npriority = 10\nenabled = true\n",
    )
    .unwrap();
    std::fs::write(root.join("src/target.rs"), b"pub fn target() -> i32 { 1 }\n").unwrap();

    let uid = ulid::Ulid::new().to_string();
    let mcp_pipe = format!(r"\\.\pipe\bbx_test_mcp_{uid}");
    let nat_pipe = format!(r"\\.\pipe\bbx_test_nat_{uid}");
    let mutex_name = format!(r"Local\BbxTestMutex_{uid}");
    let app_data_override = root.join("appdata");

    // 1. Spawn shim WITHOUT pre-starting BlindboxBridge.exe -> tests auto_start_bridge!
    let mut shim1 = Command::new(&shim_exe)
        .current_dir(root)
        .env("BLINDBOX_APP_DATA_OVERRIDE", &app_data_override)
        .env("BLINDBOX_SKIP_HOST_PROVISION", "1")
        .env("BLINDBOX_WORKSPACE", root)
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

    let mut s1_in = shim1.stdin.take().unwrap();
    let mut s1_out = BufReader::new(shim1.stdout.take().unwrap());

    let init = mcp_pipe_call(&mut s1_in, &mut s1_out, 1, "initialize", json!({})).await;
    assert_eq!(init["result"]["serverInfo"]["name"], "blindbox-broker");

    let disp1 = mcp_pipe_call(
        &mut s1_in,
        &mut s1_out,
        2,
        "tools/call",
        json!({
            "name": "dispatch_blindbox",
            "arguments": {
                "tasks": [{
                    "role": "coder",
                    "instruction": "Session 1 holds write lock",
                    "read_files": [],
                    "write_files": ["src/target.rs"]
                }]
            }
        }),
    )
    .await;
    assert_eq!(
        disp1["result"]["structuredContent"]["jobs"][0]["status"],
        "QUEUED"
    );

    // Abruptly disconnect shim1 WITHOUT release_lock or cancel_job!
    drop(s1_in);
    drop(s1_out);
    let _ = shim1.wait().await;
    tokio::time::sleep(tokio::time::Duration::from_millis(120)).await;

    // 2. Spawn shim2 -> connects to the SAME running BlindboxBridge; src/target.rs must NOT be deadlocked!
    let mut shim2 = Command::new(&shim_exe)
        .current_dir(root)
        .env("BLINDBOX_APP_DATA_OVERRIDE", &app_data_override)
        .env("BLINDBOX_SKIP_HOST_PROVISION", "1")
        .env("BLINDBOX_WORKSPACE", root)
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

    let mut s2_in = shim2.stdin.take().unwrap();
    let mut s2_out = BufReader::new(shim2.stdout.take().unwrap());

    let disp2 = mcp_pipe_call(
        &mut s2_in,
        &mut s2_out,
        1,
        "tools/call",
        json!({
            "name": "dispatch_blindbox",
            "arguments": {
                "tasks": [{
                    "role": "coder",
                    "instruction": "Session 2 acquires same file cleanly",
                    "read_files": [],
                    "write_files": ["src/target.rs"]
                }]
            }
        }),
    )
    .await;
    assert_eq!(
        disp2["result"]["structuredContent"]["jobs"][0]["status"],
        "QUEUED"
    );

    drop(s2_in);
    drop(s2_out);
    let _ = shim2.wait().await;

    // Cleanly stop ONLY the isolated BlindboxBridge.exe PID spawned by this test
    if let Ok(pid_str) = std::fs::read_to_string(app_data_override.join("bridge.pid")) {
        let pid_str = pid_str.trim();
        if !pid_str.is_empty() {
            let _ = std::process::Command::new("taskkill")
                .args(["/F", "/PID", pid_str])
                .output();
        }
    }
}

#[tokio::test]
async fn named_pipe_native_host_shim_roundtrip_and_chunked_dispatch() {
    let native_exe = PathBuf::from(env!("CARGO_BIN_EXE_blindbox-native-host"));
    assert!(native_exe.is_file(), "blindbox-native-host.exe must be built");

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("src")).unwrap();
    // Create >700KB file so Daemon->Ext DISPATCH_JOB must use DISPATCH_JOB_CHUNK!
    let large_payload = vec![b'X'; 720_000];
    std::fs::write(root.join("src/large.txt"), &large_payload).unwrap();

    let mut sys = SystemConfig::default();
    sys.cooldown_ms = 0;
    let slots = SlotsConfig {
        slots: vec![SlotDefinition {
            slot_id: "slot_worker_01".into(),
            profile_directory: "Profile 1".into(),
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
    let mux = NativeMessagingMultiplexer::new();
    let broker = Broker::new(cfg, locks, packager, Arc::clone(&mux) as _);
    mux.attach_broker(Arc::clone(&broker));

    let pipe_name = format!(r"\\.\pipe\bbx_test_nat_direct_{}", ulid::Ulid::new());
    mux.start_named_pipe_server(&pipe_name).unwrap();

    let mut child = Command::new(&native_exe)
        .env("BLINDBOX_NATIVE_PIPE", &pipe_name)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let mut c_in = child.stdin.take().unwrap();
    let mut c_out = BufReader::new(child.stdout.take().unwrap());

    let reg = serde_json::to_vec(&ExtToDaemonMessage::RegisterSlot {
        profile_dir: "Profile 1".into(),
        extension_version: "0.2.0".into(),
        browser_pid: 7777,
        initial_state: Some(SlotState::Idle),
    })
    .unwrap();
    write_native_frame(&mut c_in, &reg).await.unwrap();

    let ack_bytes = read_native_frame(&mut c_out, DEFAULT_MAX_NATIVE_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    match serde_json::from_slice::<DaemonToExtMessage>(&ack_bytes).unwrap() {
        DaemonToExtMessage::RegisterAck { slot_id, .. } => {
            assert_eq!(slot_id, "slot_worker_01");
        }
        other => panic!("expected RegisterAck, got {other:?}"),
    }

    // Dispatch large job -> must arrive as multiple DISPATCH_JOB_CHUNK frames (<600KB each)
    let _disp = broker
        .dispatch_blindbox(
            None,
            vec![blindbox_broker::broker::models::DispatchTaskInput {
                role: "coder".into(),
                instruction: "Inspect large file".into(),
                read_files: vec!["src/large.txt".into()],
                write_files: vec![],
                priority: None,
            }],
        )
        .await
        .unwrap();

    let mut chunk_count = 0usize;
    let mut expected_total: usize;
    loop {
        let frame = read_native_frame(&mut c_out, DEFAULT_MAX_NATIVE_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
        assert!(frame.len() <= DEFAULT_MAX_NATIVE_FRAME_BYTES);
        match serde_json::from_slice::<DaemonToExtMessage>(&frame).unwrap() {
            DaemonToExtMessage::DispatchJobChunk {
                total_chunks,
                chunk_index,
                ..
            } => {
                assert_eq!(chunk_index, chunk_count);
                expected_total = total_chunks;
                chunk_count += 1;
                if chunk_count == expected_total {
                    break;
                }
            }
            other => panic!("expected DispatchJobChunk for >700KB payload, got {other:?}"),
        }
    }
    assert!(expected_total >= 2);

    drop(c_in);
    let _ = child.wait().await;
}

#[tokio::test]
async fn dashboard_http_auth_and_single_instance_mutex() {
    let mname = format!(r"Local\BbxSingleTest_{}", ulid::Ulid::new());
    let g1 = SingleInstanceGuard::acquire(&mname).unwrap();
    assert!(g1.is_some());
    let g2 = SingleInstanceGuard::acquire(&mname).unwrap();
    assert!(g2.is_none());
    drop(g1);
    let g3 = SingleInstanceGuard::acquire(&mname).unwrap();
    assert!(g3.is_some());

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("config")).unwrap();
    let cfg = ConfigManager::from_runtime(RuntimeConfig {
        system: SystemConfig::default(),
        slots: SlotsConfig::default(),
    })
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
    let ctrl = OperatorController::new(broker, Arc::clone(&cfg));
    let info = start_dashboard_server(0, root.to_path_buf(), ctrl, cfg, mux)
        .await
        .unwrap();

    // Unauthenticated request -> 401
    let mut s1 = TcpStream::connect(("127.0.0.1", info.port)).await.unwrap();
    s1.write_all(b"GET /api/status HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .unwrap();
    let mut resp1 = String::new();
    s1.read_to_string(&mut resp1).await.unwrap();
    assert!(resp1.starts_with("HTTP/1.1 401"));

    // Authenticated request -> 200
    let mut s2 = TcpStream::connect(("127.0.0.1", info.port)).await.unwrap();
    let req2 = format!(
        "GET /api/status HTTP/1.1\r\nHost: localhost\r\nX-Bridge-Token: {}\r\n\r\n",
        info.token
    );
    s2.write_all(req2.as_bytes()).await.unwrap();
    let mut resp2 = String::new();
    s2.read_to_string(&mut resp2).await.unwrap();
    assert!(resp2.starts_with("HTTP/1.1 200"));
    assert!(resp2.contains("bbedopggmiinphanmhaojfgjkchhpjbn"));
}
