use blindbox_broker::blindbox::{compute_sha256_bytes, BlindboxPackager};
use blindbox_broker::broker::models::{JobStatus, SlotState};
use blindbox_broker::broker::{BoxFuture, Broker, DispatchPayload, RecycleMode, WorkerTransport};
use blindbox_broker::config::{
    ConfigManager, RuntimeConfig, SlotDefinition, SlotsConfig, SystemConfig, WorkerWriteMode,
};
use blindbox_broker::lock::FileLockManager;
use blindbox_broker::mcp::run_mcp_stdio_loop;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

struct MockWorkerTransport {
    dispatched: Mutex<Vec<DispatchPayload>>,
    tx: tokio::sync::mpsc::UnboundedSender<DispatchPayload>,
}

impl MockWorkerTransport {
    fn new() -> (Arc<Self>, tokio::sync::mpsc::UnboundedReceiver<DispatchPayload>) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        (
            Arc::new(Self {
                dispatched: Mutex::new(Vec::new()),
                tx,
            }),
            rx,
        )
    }
}

impl WorkerTransport for MockWorkerTransport {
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
        self.dispatched.lock().unwrap().push(payload.clone());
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

fn make_test_config() -> Arc<ConfigManager> {
    let mut sys = SystemConfig::default();
    sys.cooldown_ms = 0;
    sys.worker_write_mode = WorkerWriteMode::Staged;
    let slots = SlotsConfig {
        slots: vec![
            SlotDefinition {
                slot_id: "slot_worker_01".into(),
                profile_directory: "Profile 1".into(),
                role: "coder".into(),
                provider: "gemini".into(),
                proxy_url: None,
                priority: 10,
                enabled: true,
                target_url: None,
            },
            SlotDefinition {
                slot_id: "slot_worker_02".into(),
                profile_directory: "Profile 2".into(),
                role: "coder".into(),
                provider: "gemini".into(),
                proxy_url: None,
                priority: 10,
                enabled: true,
                target_url: None,
            },
            SlotDefinition {
                slot_id: "slot_worker_03".into(),
                profile_directory: "Profile 3".into(),
                role: "coder".into(),
                provider: "gemini".into(),
                proxy_url: None,
                priority: 10,
                enabled: true,
                target_url: None,
            },
        ],
    };
    ConfigManager::from_runtime(RuntimeConfig { system: sys, slots }).unwrap()
}

async fn mcp_call(
    writer: &mut tokio::io::WriteHalf<tokio::io::DuplexStream>,
    reader: &mut BufReader<tokio::io::ReadHalf<tokio::io::DuplexStream>>,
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
    let mut line = serde_json::to_vec(&req).unwrap();
    line.push(b'\n');
    writer.write_all(&line).await.unwrap();
    writer.flush().await.unwrap();

    let mut resp_line = String::new();
    reader.read_line(&mut resp_line).await.unwrap();
    serde_json::from_str(&resp_line).unwrap()
}

#[tokio::test]
async fn phase1_five_parallel_jobs_lock_matrix_await_and_release() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("src")).unwrap();
    let shared_orig = b"pub fn shared() -> i32 { 1 }\n";
    let a_orig = b"pub fn target_a() -> i32 { 2 }\n";
    std::fs::write(root.join("src/shared.rs"), shared_orig).unwrap();
    std::fs::write(root.join("src/a.rs"), a_orig).unwrap();

    let cfg = make_test_config();
    let locks = Arc::new(FileLockManager::with_persistence(root.join(".blindbox/locks/locks.json")).unwrap());
    let packager = Arc::new(BlindboxPackager::new(root).unwrap());
    let (transport, mut rx) = MockWorkerTransport::new();
    let broker = Broker::new(cfg, locks, packager, transport);

    // Register 3 IDLE mock worker slots
    broker.register_slot_by_profile("Profile 1", Some(100), SlotState::Idle).await.unwrap();
    broker.register_slot_by_profile("Profile 2", Some(100), SlotState::Idle).await.unwrap();
    broker.register_slot_by_profile("Profile 3", Some(100), SlotState::Idle).await.unwrap();

    // Wire MCP stdio over duplex streams
    let (client_stream, server_stream) = tokio::io::duplex(65536);
    let (srv_r, srv_w) = tokio::io::split(server_stream);
    let (cli_r, mut cli_w) = tokio::io::split(client_stream);
    let mut cli_reader = BufReader::new(cli_r);

    let mcp_broker = Arc::clone(&broker);
    let server_task = tokio::spawn(async move {
        run_mcp_stdio_loop(mcp_broker, BufReader::new(srv_r), srv_w)
            .await
            .unwrap();
    });

    // Spawn mock worker loop answering dispatched jobs
    let worker_broker = Arc::clone(&broker);
    let worker_task = tokio::spawn(async move {
        while let Some(payload) = rx.recv().await {
            let b = Arc::clone(&worker_broker);
            tokio::spawn(async move {
                tokio::time::sleep(tokio::time::Duration::from_millis(25)).await;
                let artifact = format!("// artifact for {}\npub fn ok() {{}}\n", payload.job_id);
                let sha = compute_sha256_bytes(artifact.as_bytes());
                let summary = format!("- Processed {}\n- Checked context files: {}", payload.job_id, payload.context_files.len());
                b.complete_job(
                    &payload.slot_id,
                    &payload.job_id,
                    artifact.as_bytes(),
                    &summary,
                    Some(&sha),
                    None,
                )
                .await
                .unwrap();
            });
        }
    });

    // 1. Initialize & list_capabilities
    let init_resp = mcp_call(&mut cli_w, &mut cli_reader, 1, "initialize", json!({})).await;
    assert_eq!(init_resp["result"]["serverInfo"]["name"], "blindbox-broker");

    let tools_resp = mcp_call(&mut cli_w, &mut cli_reader, 2, "tools/list", json!({})).await;
    assert_eq!(tools_resp["result"]["tools"].as_array().unwrap().len(), 24);

    let cap_resp = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        3,
        "tools/call",
        json!({ "name": "list_capabilities", "arguments": { "role": "coder" } }),
    )
    .await;
    assert_eq!(cap_resp["result"]["structuredContent"]["idle"], 3);

    // 2. Dispatch 5 parallel jobs testing read_only / write_intent matrix
    let dispatch_resp = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        4,
        "tools/call",
        json!({
            "name": "dispatch_blindbox",
            "arguments": {
                "tasks": [
                    { "role": "coder", "instruction": "Job1 read shared", "read_files": ["src/shared.rs"], "write_files": [] },
                    { "role": "coder", "instruction": "Job2 read shared", "read_files": ["src/shared.rs"], "write_files": [] },
                    { "role": "coder", "instruction": "Job3 write a", "read_files": ["src/shared.rs"], "write_files": ["src/a.rs"] },
                    { "role": "coder", "instruction": "Job4 write a", "read_files": [], "write_files": ["src/a.rs"] },
                    { "role": "coder", "instruction": "Job5 read a", "read_files": ["src/a.rs"], "write_files": [] }
                ]
            }
        }),
    )
    .await;

    let jobs = dispatch_resp["result"]["structuredContent"]["jobs"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(jobs.len(), 5);
    assert_eq!(jobs[3]["status"], "LOCK_WAIT");
    assert_eq!(jobs[4]["status"], "LOCK_WAIT");

    let j1 = jobs[0]["job_id"].as_str().unwrap().to_string();
    let j2 = jobs[1]["job_id"].as_str().unwrap().to_string();
    let j3 = jobs[2]["job_id"].as_str().unwrap().to_string();
    let j4 = jobs[3]["job_id"].as_str().unwrap().to_string();
    let j5 = jobs[4]["job_id"].as_str().unwrap().to_string();

    // 3. await_blindbox(mode="any") wakes passively as soon as first job finishes
    let any_resp = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        5,
        "tools/call",
        json!({
            "name": "await_blindbox",
            "arguments": { "job_ids": [&j1, &j2, &j3], "mode": "any", "timeout_sec": 5 }
        }),
    )
    .await;
    assert!(!any_resp["result"]["structuredContent"]["completed"].as_array().unwrap().is_empty());

    // Wait for all 3 non-conflicting jobs (j1, j2, j3) to complete
    let all_first3 = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        6,
        "tools/call",
        json!({
            "name": "await_blindbox",
            "arguments": { "job_ids": [&j1, &j2, &j3], "mode": "all", "timeout_sec": 5 }
        }),
    )
    .await;
    assert_eq!(all_first3["result"]["structuredContent"]["completed"].as_array().unwrap().len(), 3);

    // Crucial gatekeeper invariant: j4 & j5 must STILL be LOCK_WAIT until IDE calls release_lock([j3])
    assert_eq!(broker.job_status(&j4).await, Some(JobStatus::LockWait));
    assert_eq!(broker.job_status(&j5).await, Some(JobStatus::LockWait));

    // 4. Inspect summary via read_summary for j3
    let sum_resp = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        7,
        "tools/call",
        json!({ "name": "read_summary", "arguments": { "job_id": &j3 } }),
    )
    .await;
    let sc = &sum_resp["result"]["structuredContent"];
    assert_eq!(sc["status"], "COMPLETED");
    assert!(sc["artifact_bytes"].as_u64().unwrap() > 0);
    assert!(sc["checksum_sha256"].as_str().unwrap().len() == 64);

    // 5. Release lock for j1, j2, j3 -> j4 should acquire write_intent on src/a.rs and complete; j5 still waits on j4
    let rel1 = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        8,
        "tools/call",
        json!({ "name": "release_lock", "arguments": { "job_ids": [&j1, &j2, &j3] } }),
    )
    .await;
    assert_eq!(rel1["result"]["structuredContent"]["released"].as_array().unwrap().len(), 3);

    let wait_j4 = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        9,
        "tools/call",
        json!({ "name": "await_blindbox", "arguments": { "job_ids": [&j4], "mode": "all", "timeout_sec": 5 } }),
    )
    .await;
    assert_eq!(wait_j4["result"]["structuredContent"]["completed"].as_array().unwrap().len(), 1);
    assert_eq!(broker.job_status(&j5).await, Some(JobStatus::LockWait));

    // 6. Release j4 -> j5 completes
    mcp_call(
        &mut cli_w,
        &mut cli_reader,
        10,
        "tools/call",
        json!({ "name": "release_lock", "arguments": { "job_ids": [&j4] } }),
    )
    .await;

    let wait_j5 = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        11,
        "tools/call",
        json!({ "name": "await_blindbox", "arguments": { "job_ids": [&j5], "mode": "all", "timeout_sec": 5 } }),
    )
    .await;
    assert_eq!(wait_j5["result"]["structuredContent"]["completed"].as_array().unwrap().len(), 1);

    mcp_call(
        &mut cli_w,
        &mut cli_reader,
        12,
        "tools/call",
        json!({ "name": "release_lock", "arguments": { "job_ids": [&j5] } }),
    )
    .await;

    // 7. Verify cancel_job releases locks and unblocks a LOCK_WAIT job
    let cancel_dispatch = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        13,
        "tools/call",
        json!({
            "name": "dispatch_blindbox",
            "arguments": {
                "tasks": [
                    { "role": "coder", "instruction": "Hold a", "read_files": [], "write_files": ["src/a.rs"] },
                    { "role": "coder", "instruction": "Wait a", "read_files": ["src/a.rs"], "write_files": [] }
                ]
            }
        }),
    )
    .await;
    let cjobs = cancel_dispatch["result"]["structuredContent"]["jobs"].as_array().unwrap();
    let cj1 = cjobs[0]["job_id"].as_str().unwrap().to_string();
    let cj2 = cjobs[1]["job_id"].as_str().unwrap().to_string();
    assert_eq!(cjobs[1]["status"], "LOCK_WAIT");

    mcp_call(
        &mut cli_w,
        &mut cli_reader,
        14,
        "tools/call",
        json!({ "name": "cancel_job", "arguments": { "job_ids": [&cj1] } }),
    )
    .await;

    let wait_cj2 = mcp_call(
        &mut cli_w,
        &mut cli_reader,
        15,
        "tools/call",
        json!({ "name": "await_blindbox", "arguments": { "job_ids": [&cj2], "mode": "all", "timeout_sec": 5 } }),
    )
    .await;
    assert_eq!(wait_cj2["result"]["structuredContent"]["completed"].as_array().unwrap().len(), 1);

    // 8. Verify original workspace files are untouched (Gatekeeper Invariant #2)
    assert_eq!(std::fs::read(root.join("src/shared.rs")).unwrap(), shared_orig);
    assert_eq!(std::fs::read(root.join("src/a.rs")).unwrap(), a_orig);

    cli_w.shutdown().await.unwrap();
    drop(cli_w);
    drop(cli_reader);
    drop(broker);
    tokio::time::timeout(tokio::time::Duration::from_secs(2), server_task)
        .await
        .expect("MCP server should exit cleanly on EOF")
        .unwrap();
    worker_task.abort();
}
