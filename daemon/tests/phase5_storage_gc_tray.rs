use blindbox_broker::blindbox::gc::BlindboxGc;
use blindbox_broker::blindbox::{compute_sha256_bytes, BlindboxPackager};
use blindbox_broker::broker::models::{AwaitMode, DispatchTaskInput, JobStatus, SlotState};
use blindbox_broker::broker::{BoxFuture, Broker, DispatchPayload, RecycleMode, WorkerTransport};
use blindbox_broker::config::{
    ArchitectMode, ConfigManager, RuntimeConfig, SlotDefinition, SlotsConfig, StorageMode,
    SystemConfig,
};
use blindbox_broker::desktop::tray::{OperatorController, SystemTrayHandle};
use blindbox_broker::lock::FileLockManager;
use chrono::{Duration, Utc};
use std::sync::Arc;
use tempfile::TempDir;

struct ChannelTransport {
    tx: tokio::sync::mpsc::UnboundedSender<DispatchPayload>,
}

impl ChannelTransport {
    fn new() -> (Arc<Self>, tokio::sync::mpsc::UnboundedReceiver<DispatchPayload>) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        (Arc::new(Self { tx }), rx)
    }
}

impl WorkerTransport for ChannelTransport {
    fn send_wake_tab<'a>(
        &'a self,
        _slot_id: &'a str,
        _target_url: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn send_dispatch_job<'a>(
        &'a self,
        payload: DispatchPayload,
    ) -> BoxFuture<'a, Result<(), String>> {
        let tx = self.tx.clone();
        Box::pin(async move {
            let _ = tx.send(payload);
            Ok(())
        })
    }

    fn send_recycle_tab<'a>(
        &'a self,
        _slot_id: &'a str,
        _mode: RecycleMode,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn send_hibernate_tab<'a>(&'a self, _slot_id: &'a str) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
}

fn make_phase5_config(drive_dir: &std::path::Path) -> Arc<ConfigManager> {
    let mut sys = SystemConfig::default();
    sys.cooldown_ms = 0;
    sys.drive_sync_dir = drive_dir.to_string_lossy().to_string();
    sys.drive_sync_stability_ms = 120;
    sys.drive_sync_timeout_sec = 5;

    let slots = SlotsConfig {
        slots: vec![SlotDefinition {
            slot_id: "slot_worker_01".into(),
            profile_directory: "Profile 1".into(),
            role: "coder".into(),
            provider: "gemini".into(),
            proxy_url: None,
            priority: 10,
            enabled: true,
            target_url: Some("https://worker.local/".into()),
        }],
    };
    ConfigManager::from_runtime(RuntimeConfig { system: sys, slots }).unwrap()
}

#[tokio::test]
async fn drive_sync_barrier_live_mode_switch_and_master_switch() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let drive_dir = root.join("google_drive_mock");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::create_dir_all(&drive_dir).unwrap();
    std::fs::write(root.join("src/main.rs"), b"fn main() {}\n").unwrap();

    let cfg = make_phase5_config(&drive_dir);
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(root).unwrap());
    let (transport, mut rx) = ChannelTransport::new();
    let broker = Broker::new(
        Arc::clone(&cfg),
        Arc::clone(&locks),
        Arc::clone(&packager),
        transport,
    );
    let ctrl = OperatorController::new(Arc::clone(&broker), Arc::clone(&cfg));

    broker
        .register_slot_by_profile("Profile 1", Some(111), SlotState::Idle)
        .await
        .unwrap();

    // 1. Master switch OFF pauses dispatch; turning ON immediately drains queue
    assert_eq!(ctrl.toggle_master_switch().await.unwrap(), false);
    let paused_disp = broker
        .dispatch_blindbox(
            None,
            vec![DispatchTaskInput {
                role: "coder".into(),
                instruction: "paused job".into(),
                read_files: vec!["src/main.rs".into()],
                write_files: vec![],
                priority: None,
            }],
        )
        .await
        .unwrap();
    let j_paused = paused_disp.jobs[0].job_id.clone();
    tokio::time::sleep(tokio::time::Duration::from_millis(60)).await;
    assert_eq!(broker.job_status(&j_paused).await, Some(JobStatus::Queued));
    assert!(rx.try_recv().is_err());

    // Turn Master Switch back ON -> dispatches in local_direct mode (drive_folder_id == None)
    assert_eq!(ctrl.toggle_master_switch().await.unwrap(), true);
    let p1 = rx.recv().await.unwrap();
    assert!(p1.drive_refs.is_empty());
    let sha1 = compute_sha256_bytes(b"local ok");
    broker
        .complete_job(&p1.slot_id, &p1.job_id, b"local ok", "- local", Some(&sha1), None)
        .await
        .unwrap();
    let res1 = broker
        .await_blindbox(vec![j_paused.clone()], AwaitMode::All, 5)
        .await
        .unwrap();
    assert_eq!(res1.completed.len(), 1);
    assert_eq!(res1.completed[0].drive_folder_id, None);
    broker.release_lock(vec![j_paused]).await.unwrap();

    // 2. Toggle Architect & Storage mode live to DriveSyncBridge
    assert_eq!(ctrl.toggle_architect_mode().unwrap(), ArchitectMode::WebLed);
    assert_eq!(ctrl.toggle_storage_mode().unwrap(), StorageMode::DriveSyncBridge);

    // Pre-create a temp sibling file inside drive_dir/blindbox_jobs/<next_job> isn't known beforehand,
    // so test DriveSyncBridge::prepare directly with a .tmp sibling removed after 150ms!
    let job_probe = "job_sync_barrier_test";
    let local_ctx = root.join(".blindbox/jobs").join(job_probe).join("context");
    std::fs::create_dir_all(&local_ctx).unwrap();
    std::fs::write(local_ctx.join("data.txt"), b"sync payload").unwrap();
    let drive_job_dir = drive_dir.join("blindbox_jobs").join(job_probe);
    std::fs::create_dir_all(&drive_job_dir).unwrap();
    let tmp_marker = drive_job_dir.join("data.txt.tmp");
    std::fs::write(&tmp_marker, b"partial").unwrap();

    let marker_clone = tmp_marker.clone();
    tokio::spawn(async move {
        tokio::time::sleep(tokio::time::Duration::from_millis(160)).await;
        let _ = std::fs::remove_file(marker_clone);
    });

    let barrier_start = std::time::Instant::now();
    let prep = blindbox_broker::storage::DriveSyncBridge::prepare(
        job_probe,
        &local_ctx,
        &drive_dir,
        100,
        5,
    )
    .await
    .unwrap();
    assert!(barrier_start.elapsed() >= std::time::Duration::from_millis(240));
    assert_eq!(prep.drive_folder_id.as_deref(), Some("blindbox_jobs/job_sync_barrier_test"));
    assert_eq!(prep.drive_refs.len(), 1);

    // 3. Dispatch a real job through Broker in DriveSyncBridge mode
    let drive_disp = broker
        .dispatch_blindbox(
            None,
            vec![DispatchTaskInput {
                role: "coder".into(),
                instruction: "drive mode job".into(),
                read_files: vec!["src/main.rs".into()],
                write_files: vec![],
                priority: None,
            }],
        )
        .await
        .unwrap();
    let j_drive = drive_disp.jobs[0].job_id.clone();
    let p2 = rx.recv().await.unwrap();
    assert_eq!(p2.drive_refs.len(), 1);
    let sha2 = compute_sha256_bytes(b"drive ok");
    broker
        .complete_job(&p2.slot_id, &p2.job_id, b"drive ok", "- drive", Some(&sha2), None)
        .await
        .unwrap();
    let res2 = broker
        .await_blindbox(vec![j_drive.clone()], AwaitMode::All, 5)
        .await
        .unwrap();
    assert_eq!(res2.completed.len(), 1);
    assert_eq!(
        res2.completed[0].drive_folder_id.as_deref(),
        Some(format!("blindbox_jobs/{j_drive}").as_str())
    );
    broker.release_lock(vec![j_drive]).await.unwrap();
}

#[tokio::test]
async fn ttl_gc_preserves_locked_and_fresh_jobs_and_deletes_expired_unlocked() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/x.rs"), b"fn x() {}").unwrap();

    let cfg = make_phase5_config(root);
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(root).unwrap());
    let (transport, mut rx) = ChannelTransport::new();
    let broker = Broker::new(
        Arc::clone(&cfg),
        Arc::clone(&locks),
        Arc::clone(&packager),
        transport,
    );
    broker
        .register_slot_by_profile("Profile 1", Some(1), SlotState::Idle)
        .await
        .unwrap();

    let disp = broker
        .dispatch_blindbox(
            None,
            vec![
                DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "expired unlocked".into(),
                    read_files: vec!["src/x.rs".into()],
                    write_files: vec![],
                    priority: None,
                },
                DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "expired locked".into(),
                    read_files: vec!["src/x.rs".into()],
                    write_files: vec![],
                    priority: None,
                },
            ],
        )
        .await
        .unwrap();

    let j_unlocked = disp.jobs[0].job_id.clone();
    let j_locked = disp.jobs[1].job_id.clone();

    for _ in 0..2 {
        let p = rx.recv().await.unwrap();
        let sha = compute_sha256_bytes(b"ok");
        broker
            .complete_job(&p.slot_id, &p.job_id, b"ok", "- ok", Some(&sha), None)
            .await
            .unwrap();
    }
    broker
        .await_blindbox(vec![j_unlocked.clone(), j_locked.clone()], AwaitMode::All, 5)
        .await
        .unwrap();

    // Release ONLY j_unlocked; keep j_locked holding its lock
    broker.release_lock(vec![j_unlocked.clone()]).await.unwrap();

    // With future timestamp (+48h), only j_unlocked is deleted; j_locked is preserved
    let stats_future =
        BlindboxGc::run_once(&packager, &locks, 24, Utc::now() + Duration::hours(48)).unwrap();
    assert_eq!(stats_future.deleted, 1);
    assert_eq!(stats_future.skipped_locked, 1);
    assert!(!packager.job_dir(&j_unlocked).exists());
    assert!(packager.job_dir(&j_locked).exists());
}

#[tokio::test]
async fn system_tray_starts_and_shuts_down_cleanly() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let cfg = make_phase5_config(root);
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(root).unwrap());
    let (transport, _rx) = ChannelTransport::new();
    let broker = Broker::new(Arc::clone(&cfg), locks, packager, transport);
    let ctrl = OperatorController::new(broker, cfg);
    let (shutdown_tx, _rx) = tokio::sync::watch::channel(false);

    let tray = SystemTrayHandle::start(ctrl, shutdown_tx).unwrap();
    tokio::time::sleep(tokio::time::Duration::from_millis(80)).await;
    tray.shutdown();
}
