use blindbox_broker::blindbox::{compute_sha256_bytes, BlindboxPackager};
use blindbox_broker::broker::models::{AwaitMode, DispatchTaskInput, SlotState};
use blindbox_broker::broker::Broker;
use blindbox_broker::config::{ConfigManager, RuntimeConfig, SlotDefinition, SlotsConfig, SystemConfig};
use blindbox_broker::lock::FileLockManager;
use blindbox_broker::native_msg::framing::{
    read_native_frame, write_native_frame, DEFAULT_MAX_NATIVE_FRAME_BYTES,
};
use blindbox_broker::native_msg::protocol::{DaemonToExtMessage, ExtToDaemonMessage};
use blindbox_broker::native_msg::{install_native_host_manifest, NativeMessagingMultiplexer};
use std::sync::Arc;
use tempfile::TempDir;
use tokio::io::BufReader;
use tokio::net::TcpStream;

fn make_two_slot_config() -> Arc<ConfigManager> {
    let mut sys = SystemConfig::default();
    sys.cooldown_ms = 0;
    let slots = SlotsConfig {
        slots: vec![
            SlotDefinition {
                slot_id: "slot_worker_01".into(),
                profile_directory: "Profile 1".into(),
                role: "coder".into(),
                provider: "gemini".into(),
                proxy_url: Some("http://127.0.0.1:8881".into()),
                priority: 10,
                enabled: true,
                target_url: Some("https://example.invalid/w1".into()),
            },
            SlotDefinition {
                slot_id: "slot_worker_02".into(),
                profile_directory: "Profile 2".into(),
                role: "coder".into(),
                provider: "gemini".into(),
                proxy_url: None,
                priority: 10,
                enabled: true,
                target_url: Some("https://example.invalid/w2".into()),
            },
        ],
    };
    ConfigManager::from_runtime(RuntimeConfig { system: sys, slots }).unwrap()
}

async fn connect_and_register_profile(
    addr: &str,
    token: &str,
    profile_dir: &str,
    browser_pid: u32,
) -> (
    BufReader<tokio::net::tcp::OwnedReadHalf>,
    tokio::net::tcp::OwnedWriteHalf,
    String,
) {
    let stream = TcpStream::connect(addr).await.unwrap();
    let (r, mut w) = stream.into_split();
    let mut reader = BufReader::new(r);

    let auth = serde_json::to_vec(&ExtToDaemonMessage::Auth {
        token: token.to_string(),
    })
    .unwrap();
    write_native_frame(&mut w, &auth).await.unwrap();

    let ack_bytes = read_native_frame(&mut reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    match serde_json::from_slice::<DaemonToExtMessage>(&ack_bytes).unwrap() {
        DaemonToExtMessage::AuthAck { ok: true } => {}
        other => panic!("expected AuthAck(true), got {other:?}"),
    }

    let reg = serde_json::to_vec(&ExtToDaemonMessage::RegisterSlot {
        profile_dir: profile_dir.to_string(),
        extension_version: "0.1.0".to_string(),
        browser_pid,
        initial_state: Some(SlotState::Idle),
        bundle_nonce: None,
    })
    .unwrap();
    write_native_frame(&mut w, &reg).await.unwrap();

    let reg_ack = read_native_frame(&mut reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    let slot_id = match serde_json::from_slice::<DaemonToExtMessage>(&reg_ack).unwrap() {
        DaemonToExtMessage::RegisterAck { slot_id, .. } => slot_id,
        other => panic!("expected RegisterAck, got {other:?}"),
    };

    (reader, w, slot_id)
}

#[tokio::test]
async fn phase2_two_profiles_shared_pid_native_messaging_and_manifest() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/a.rs"), b"pub fn a() {}\n").unwrap();
    std::fs::write(root.join("src/b.rs"), b"pub fn b() {}\n").unwrap();

    // 1. Validate native_host_manifest.json generation
    let manifest_out = root.join("config/native_host_manifest.json");
    let written = install_native_host_manifest(
        &manifest_out,
        &root.join("blindbox-broker.exe"),
        "abcdefghijklmnopabcdefghijklmnop",
        false,
    )
    .unwrap();
    let manifest_json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(written).unwrap()).unwrap();
    assert_eq!(manifest_json["name"], "com.blindbox.broker");
    assert_eq!(manifest_json["type"], "stdio");
    assert_eq!(
        manifest_json["allowed_origins"][0],
        "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
    );

    // 2. Start Broker + NativeMessagingMultiplexer
    let cfg = make_two_slot_config();
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(root).unwrap());
    let mux = NativeMessagingMultiplexer::new();
    let broker = Broker::new(cfg, locks, packager, Arc::clone(&mux) as _);
    mux.attach_broker(Arc::clone(&broker));
    let info = mux
        .start_ipc_server(0, Some(&root.join(".blindbox/ipc.json")))
        .await
        .unwrap();

    // 3. Connect 2 profiles sharing the SAME browser_pid = 4242
    let shared_pid = 4242u32;
    let (r1, mut w1, sid1) =
        connect_and_register_profile(&info.addr, &info.token, "Profile 1", shared_pid).await;
    let (r2, mut w2, sid2) =
        connect_and_register_profile(&info.addr, &info.token, "Profile 2", shared_pid).await;

    assert_eq!(sid1, "slot_worker_01");
    assert_eq!(sid2, "slot_worker_02");

    let caps = broker.list_capabilities(Some("coder")).await;
    assert_eq!(caps.total_slots, 2);
    assert_eq!(caps.idle, 2);

    // 4. Send HEARTBEAT from both profiles
    for (w, sid, tid) in [(&mut w1, &sid1, 101i64), (&mut w2, &sid2, 202i64)] {
        let hb = serde_json::to_vec(&ExtToDaemonMessage::Heartbeat {
            slot_id: sid.clone(),
            state: SlotState::Idle,
            tab_id: Some(tid),
            active_job_id: None,
            heap_mb: Some(64.5),
            quota: None,
        })
        .unwrap();
        write_native_frame(w, &hb).await.unwrap();
    }
    tokio::time::sleep(tokio::time::Duration::from_millis(50)).await;

    // 5. Dispatch 2 jobs and verify each profile receives DISPATCH_JOB over 4-byte LE framing and completes
    let dispatch = broker
        .dispatch_blindbox(
            None,
            vec![
                DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "Inspect a.rs".into(),
                    read_files: vec!["src/a.rs".into()],
                    write_files: vec![],
                    priority: None,
                },
                DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "Inspect b.rs".into(),
                    read_files: vec!["src/b.rs".into()],
                    write_files: vec![],
                    priority: None,
                },
            ],
        )
        .await
        .unwrap();
    assert_eq!(dispatch.jobs.len(), 2);

    let handle_slot = |mut reader: BufReader<tokio::net::tcp::OwnedReadHalf>,
                       mut writer: tokio::net::tcp::OwnedWriteHalf,
                       sid: String| async move {
        let frame = read_native_frame(&mut reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
        let cmd: DaemonToExtMessage = serde_json::from_slice(&frame).unwrap();
        let job_id = match cmd {
            DaemonToExtMessage::DispatchJob {
                job_id,
                context_payloads,
                ..
            } => {
                assert_eq!(context_payloads.len(), 1);
                job_id
            }
            other => panic!("expected DispatchJob on {sid}, got {other:?}"),
        };

        let artifact = format!("ok from {sid} for {job_id}");
        let sha = compute_sha256_bytes(artifact.as_bytes());
        let res = serde_json::to_vec(&ExtToDaemonMessage::JobResult {
            slot_id: sid,
            job_id,
            status: "ok".into(),
            output_path: None,
            summary_path: None,
            checksum_sha256: Some(sha),
            error_code: None,
            artifact_text: Some(artifact),
            summary_text: Some("- Done".into()),
            result_kind: None,
            executed_provider: None,
            executed_model: None,
            executed_lane: None,
            msg_id: None,
        })
        .unwrap();
        write_native_frame(&mut writer, &res).await.unwrap();
        // Wait for RECYCLE_TAB frame
        let recycle = read_native_frame(&mut reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
        match serde_json::from_slice::<DaemonToExtMessage>(&recycle).unwrap() {
            DaemonToExtMessage::RecycleTab { .. } => {}
            other => panic!("expected RecycleTab, got {other:?}"),
        }
    };

    let t1 = tokio::spawn(handle_slot(r1, w1, sid1));
    let t2 = tokio::spawn(handle_slot(r2, w2, sid2));

    let jids: Vec<String> = dispatch.jobs.iter().map(|j| j.job_id.clone()).collect();
    let awaited = broker
        .await_blindbox(jids, AwaitMode::All, 5)
        .await
        .unwrap();
    assert_eq!(awaited.completed.len(), 2);
    assert!(awaited.failed.is_empty());

    t1.await.unwrap();
    t2.await.unwrap();
}
