use blindbox_broker::blindbox::{compute_sha256_bytes, BlindboxPackager};
use blindbox_broker::broker::models::{AwaitMode, DispatchTaskInput, SlotState};
use blindbox_broker::broker::{BoxFuture, Broker, DispatchPayload, RecycleMode, WorkerTransport};
use blindbox_broker::config::{ConfigManager, RuntimeConfig, SlotDefinition, SlotsConfig, SystemConfig};
use blindbox_broker::desktop::launcher::BrowserLauncher;
use blindbox_broker::desktop::virtual_desktop::VirtualDesktopManager;
use blindbox_broker::lock::FileLockManager;
use blindbox_broker::native_msg::framing::{
    read_native_frame, write_native_frame, DEFAULT_MAX_NATIVE_FRAME_BYTES,
};
use blindbox_broker::native_msg::protocol::{DaemonToExtMessage, ExtToDaemonMessage};
use blindbox_broker::native_msg::NativeMessagingMultiplexer;
use std::path::Path;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use tokio::io::BufReader;
use tokio::net::TcpStream;

struct TrackingTransport {
    wakes: Mutex<Vec<String>>,
    hibernates: Mutex<Vec<String>>,
    recycles: Mutex<Vec<(String, RecycleMode)>>,
    dispatch_tx: tokio::sync::mpsc::UnboundedSender<DispatchPayload>,
}

impl TrackingTransport {
    fn new() -> (Arc<Self>, tokio::sync::mpsc::UnboundedReceiver<DispatchPayload>) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        (
            Arc::new(Self {
                wakes: Mutex::new(Vec::new()),
                hibernates: Mutex::new(Vec::new()),
                recycles: Mutex::new(Vec::new()),
                dispatch_tx: tx,
            }),
            rx,
        )
    }
}

impl WorkerTransport for TrackingTransport {
    fn send_wake_tab<'a>(
        &'a self,
        slot_id: &'a str,
        _target_url: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        self.wakes.lock().unwrap().push(slot_id.to_string());
        Box::pin(async { Ok(()) })
    }

    fn send_dispatch_job<'a>(
        &'a self,
        payload: DispatchPayload,
    ) -> BoxFuture<'a, Result<(), String>> {
        let tx = self.dispatch_tx.clone();
        Box::pin(async move {
            let _ = tx.send(payload);
            Ok(())
        })
    }

    fn send_recycle_tab<'a>(
        &'a self,
        slot_id: &'a str,
        mode: RecycleMode,
    ) -> BoxFuture<'a, Result<(), String>> {
        self.recycles.lock().unwrap().push((slot_id.to_string(), mode));
        Box::pin(async { Ok(()) })
    }

    fn send_hibernate_tab<'a>(&'a self, slot_id: &'a str) -> BoxFuture<'a, Result<(), String>> {
        self.hibernates.lock().unwrap().push(slot_id.to_string());
        Box::pin(async { Ok(()) })
    }
}

fn make_slots_cfg(count: usize) -> Arc<ConfigManager> {
    let mut sys = SystemConfig::default();
    sys.cooldown_ms = 0;
    sys.jitter_min_ms = 0;
    sys.jitter_max_ms = 0;
    sys.idle_ttl_sec = 0;
    sys.heap_recycle_threshold_mb = 200;
    sys.zero_dom_mode = false;

    let slots = (1..=count)
        .map(|i| SlotDefinition {
            slot_id: format!("slot_worker_0{i}"),
            profile_directory: format!("Profile {i}"),
            role: "coder".into(),
            provider: "gemini".into(),
            proxy_url: None,
            priority: 10,
            enabled: true,
            target_url: Some("https://worker.local/".into()),
        })
        .collect();

    ConfigManager::from_runtime(RuntimeConfig {
        system: sys,
        slots: SlotsConfig { slots },
    })
    .unwrap()
}

#[test]
fn launcher_enforces_shared_profile_size_and_zero_cdp() {
    let sys = SystemConfig::default();
    let slot1 = SlotDefinition {
        slot_id: "s1".into(),
        profile_directory: "Profile 1".into(),
        role: "coder".into(),
        provider: "gemini".into(),
        proxy_url: None,
        priority: 10,
        enabled: true,
        target_url: Some("https://worker.local/".into()),
    };
    let args = BrowserLauncher::build_launch_args(
        &sys,
        Path::new("C:\\Users\\Test\\UserData"),
        Path::new("C:\\ext"),
        &slot1,
    )
    .unwrap();
    assert!(args.iter().any(|a| a == "--window-size=1280,800"));
    assert!(args.iter().any(|a| a == "--profile-directory=Profile 1"));
    assert!(args.iter().any(|a| a.starts_with("--user-data-dir=")));

    assert!(BrowserLauncher::validate_launch_args(&[
        "--remote-debugging-port=9222".into()
    ])
    .is_err());
    assert!(BrowserLauncher::validate_launch_args(&["--enable-automation".into()]).is_err());

    let raw_guids = vec![0x11u8; 32];
    let parsed = VirtualDesktopManager::parse_virtual_desktop_guids(&raw_guids);
    assert_eq!(parsed.len(), 2);
}

#[tokio::test]
async fn lazy_scaling_hibernation_and_heap_recycling() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/f1.rs"), b"fn f1() {}").unwrap();
    std::fs::write(root.join("src/f2.rs"), b"fn f2() {}").unwrap();

    let cfg = make_slots_cfg(3);
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(root).unwrap());
    let (transport, mut rx) = TrackingTransport::new();
    let broker = Broker::new(cfg, locks, packager, Arc::clone(&transport) as _);

    // Register 3 HIBERNATED slots
    for i in 1..=3 {
        broker
            .register_slot_by_profile(&format!("Profile {i}"), Some(100), SlotState::Hibernated)
            .await
            .unwrap();
    }

    // Dispatch 2 jobs -> should wake ONLY 2 slots (K = min(2, 3))
    let disp = broker
        .dispatch_blindbox(
            None,
            vec![
                DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "j1".into(),
                    read_files: vec!["src/f1.rs".into()],
                    write_files: vec![],
                    priority: None,
                },
                DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "j2".into(),
                    read_files: vec!["src/f2.rs".into()],
                    write_files: vec![],
                    priority: None,
                },
            ],
        )
        .await
        .unwrap();

    assert_eq!(transport.wakes.lock().unwrap().len(), 2);
    let woken = transport.wakes.lock().unwrap().clone();

    // Simulate tabs reporting IDLE via heartbeat
    for sid in &woken {
        broker
            .record_heartbeat(sid, SlotState::Idle, Some(10), Some(90.0))
            .await
            .unwrap();
    }

    // Complete the 2 dispatched jobs
    for _ in 0..2 {
        let p = rx.recv().await.unwrap();
        let art = b"ok";
        let sha = compute_sha256_bytes(art);
        broker
            .complete_job(&p.slot_id, &p.job_id, art, "- ok", Some(&sha), None)
            .await
            .unwrap();
    }

    let jids: Vec<String> = disp.jobs.iter().map(|j| j.job_id.clone()).collect();
    let awaited = broker.await_blindbox(jids, AwaitMode::All, 3).await.unwrap();
    assert_eq!(awaited.completed.len(), 2);
    assert_eq!(transport.recycles.lock().unwrap().len(), 2);

    // High heap heartbeat triggers Reload recycle
    broker
        .record_heartbeat(&woken[0], SlotState::Idle, Some(10), Some(350.0))
        .await
        .unwrap();
    assert!(transport
        .recycles
        .lock()
        .unwrap()
        .iter()
        .any(|(s, mode)| s == &woken[0] && *mode == RecycleMode::Reload));

    // idle_ttl_sec == 0 triggers HIBERNATE_TAB on idle slots
    broker.check_idle_hibernation().await;
    assert_eq!(transport.hibernates.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn circuit_breaker_slot_alert_and_connection_drop_requeue_seamlessly() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/a.rs"), b"fn a() {}").unwrap();
    std::fs::write(root.join("src/b.rs"), b"fn b() {}").unwrap();

    // Part A: Explicit SLOT_ALERT(NEEDS_HUMAN) mid-batch
    {
        let cfg = make_slots_cfg(2);
        let locks = Arc::new(FileLockManager::in_memory());
        let packager = Arc::new(BlindboxPackager::new(root).unwrap());
        let (transport, mut rx) = TrackingTransport::new();
        let broker = Broker::new(cfg, locks, packager, Arc::clone(&transport) as _);

        broker
            .register_slot_by_profile("Profile 1", Some(200), SlotState::Idle)
            .await
            .unwrap();
        broker
            .register_slot_by_profile("Profile 2", Some(200), SlotState::Idle)
            .await
            .unwrap();

        let disp = broker
            .dispatch_blindbox(
                None,
                vec![
                    DispatchTaskInput {
                        role: "coder".into(),
                        instruction: "task 1".into(),
                        read_files: vec!["src/a.rs".into()],
                        write_files: vec![],
                        priority: None,
                    },
                    DispatchTaskInput {
                        role: "coder".into(),
                        instruction: "task 2".into(),
                        read_files: vec!["src/b.rs".into()],
                        write_files: vec![],
                        priority: None,
                    },
                ],
            )
            .await
            .unwrap();

        let worker_broker = Arc::clone(&broker);
        let mut alert_sent = false;
        let worker = tokio::spawn(async move {
            let mut completed_count = 0usize;
            while let Some(p) = rx.recv().await {
                if p.slot_id == "slot_worker_01" && !alert_sent {
                    alert_sent = true;
                    worker_broker
                        .handle_slot_alert(
                            &p.slot_id,
                            Some(&p.job_id),
                            "NEEDS_HUMAN",
                            "Turnstile detected",
                        )
                        .await
                        .unwrap();
                    continue;
                }
                let art = format!("done {}", p.job_id);
                let sha = compute_sha256_bytes(art.as_bytes());
                worker_broker
                    .complete_job(&p.slot_id, &p.job_id, art.as_bytes(), "- ok", Some(&sha), None)
                    .await
                    .unwrap();
                completed_count += 1;
                if completed_count == 2 {
                    break;
                }
            }
        });

        let jids: Vec<String> = disp.jobs.iter().map(|j| j.job_id.clone()).collect();
        let res = broker
            .await_blindbox(jids.clone(), AwaitMode::All, 5)
            .await
            .unwrap();
        assert_eq!(res.completed.len(), 2);
        assert!(res.failed.is_empty());
        assert!(res.completed.iter().any(|e| e.attempt == 2));

        let caps = broker.list_capabilities(Some("coder")).await;
        assert_eq!(caps.quarantined, 1);

        // Release quarantine restores slot_worker_01 to IDLE
        broker.release_quarantine("slot_worker_01").await.unwrap();
        let caps2 = broker.list_capabilities(Some("coder")).await;
        assert_eq!(caps2.quarantined, 0);
        assert_eq!(caps2.idle, 2);

        worker.await.unwrap();
    }

    // Part B: Abrupt Native Messaging socket disconnect mid-job
    {
        let cfg = make_slots_cfg(2);
        let locks = Arc::new(FileLockManager::in_memory());
        let packager = Arc::new(BlindboxPackager::new(root).unwrap());
        let mux = NativeMessagingMultiplexer::new();
        let broker = Broker::new(cfg, locks, packager, Arc::clone(&mux) as _);
        mux.attach_broker(Arc::clone(&broker));
        let info = mux.start_ipc_server(0, None).await.unwrap();

        async fn open_slot(addr: &str, token: &str, profile: &str) -> (
            BufReader<tokio::net::tcp::OwnedReadHalf>,
            tokio::net::tcp::OwnedWriteHalf,
        ) {
            let s = TcpStream::connect(addr).await.unwrap();
            let (r, mut w) = s.into_split();
            let mut reader = BufReader::new(r);
            write_native_frame(
                &mut w,
                &serde_json::to_vec(&ExtToDaemonMessage::Auth {
                    token: token.into(),
                })
                .unwrap(),
            )
            .await
            .unwrap();
            let _ = read_native_frame(&mut reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap();
            write_native_frame(
                &mut w,
                &serde_json::to_vec(&ExtToDaemonMessage::RegisterSlot {
                    profile_dir: profile.into(),
                    extension_version: "0.1.0".into(),
                    browser_pid: 5555,
                    initial_state: Some(SlotState::Idle),
                    bundle_nonce: None,
                })
                .unwrap(),
            )
            .await
            .unwrap();
            let _ = read_native_frame(&mut reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap();
            (reader, w)
        }

        let (mut r1, w1) = open_slot(&info.addr, &info.token, "Profile 1").await;
        let (mut r2, mut w2) = open_slot(&info.addr, &info.token, "Profile 2").await;

        let disp = broker
            .dispatch_blindbox(
                None,
                vec![
                    DispatchTaskInput {
                        role: "coder".into(),
                        instruction: "drop test 1".into(),
                        read_files: vec!["src/a.rs".into()],
                        write_files: vec![],
                        priority: None,
                    },
                    DispatchTaskInput {
                        role: "coder".into(),
                        instruction: "drop test 2".into(),
                        read_files: vec!["src/b.rs".into()],
                        write_files: vec![],
                        priority: None,
                    },
                ],
            )
            .await
            .unwrap();

        // Slot 1 receives first job and abruptly drops TCP connection
        let f1 = read_native_frame(&mut r1, DEFAULT_MAX_NATIVE_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(
            serde_json::from_slice::<DaemonToExtMessage>(&f1).unwrap(),
            DaemonToExtMessage::DispatchJob { .. }
        ));
        drop(r1);
        drop(w1);

        // Slot 2 processes BOTH jobs (its initial job + re-queued job from Slot 1)
        let t2 = tokio::spawn(async move {
            let mut done = 0usize;
            while let Ok(Some(frame)) =
                read_native_frame(&mut r2, DEFAULT_MAX_NATIVE_FRAME_BYTES).await
            {
                let msg: DaemonToExtMessage = serde_json::from_slice(&frame).unwrap();
                if let DaemonToExtMessage::DispatchJob {
                    slot_id, job_id, ..
                } = msg
                {
                    let art = format!("recovered {job_id}");
                    let sha = compute_sha256_bytes(art.as_bytes());
                    let res = serde_json::to_vec(&ExtToDaemonMessage::JobResult {
                        slot_id,
                        job_id,
                        status: "ok".into(),
                        output_path: None,
                        summary_path: None,
                        checksum_sha256: Some(sha),
                        error_code: None,
                        artifact_text: Some(art),
                        summary_text: Some("- recovered".into()),
                        result_kind: None,
                        executed_provider: None,
                        executed_model: None,
                        executed_lane: None,
                        msg_id: None,
                    })
                    .unwrap();
                    write_native_frame(&mut w2, &res).await.unwrap();
                    done += 1;
                    if done == 2 {
                        break;
                    }
                }
            }
            (r2, w2)
        });

        let jids: Vec<String> = disp.jobs.iter().map(|j| j.job_id.clone()).collect();
        let awaited = broker
            .await_blindbox(jids, AwaitMode::All, 5)
            .await
            .unwrap();
        assert_eq!(awaited.completed.len(), 2);
        assert_eq!(broker.list_capabilities(Some("coder")).await.quarantined, 1);
        let (_r2, _w2) = t2.await.unwrap();
    }
}
