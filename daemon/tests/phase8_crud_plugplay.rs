use blindbox_broker::blindbox::{compute_sha256_bytes, BlindboxPackager};
use blindbox_broker::bootstrap::{
    auto_provision_mcp_configs_in, ensure_self_installed_exe, sync_global_antigravity_skill,
    sync_global_auto_mcp_rule,
};
use blindbox_broker::broker::models::{AwaitMode, DispatchTaskInput, DispatchTaskSpec, JobStatus, SlotState};
use blindbox_broker::broker::{BoxFuture, Broker, DispatchPayload, RecycleMode, WorkerTransport};
use blindbox_broker::config::{ConfigManager, SlotDefinition, SlotsConfig, SystemConfig, WorkerWriteMode};
use blindbox_broker::crud::{self, CrudOp};
use blindbox_broker::lock::FileLockManager;
use blindbox_broker::mcp::run_mcp_session_loop;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[derive(Debug, Clone)]
enum OutboundEvent {
    Dispatch(DispatchPayload),
    Followup {
        slot_id: String,
        #[allow(dead_code)]
        job_id: String,
        prompt_text: String,
        #[allow(dead_code)]
        delimiter_nonce: String,
        turn_index: u32,
    },
}

struct MultiTurnMockTransport {
    events: Mutex<Vec<OutboundEvent>>,
    tx: tokio::sync::mpsc::UnboundedSender<OutboundEvent>,
}

impl MultiTurnMockTransport {
    fn new() -> (Arc<Self>, tokio::sync::mpsc::UnboundedReceiver<OutboundEvent>) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        (
            Arc::new(Self {
                events: Mutex::new(Vec::new()),
                tx,
            }),
            rx,
        )
    }
}

impl WorkerTransport for MultiTurnMockTransport {
    fn send_wake_tab<'a>(&'a self, _slot_id: &'a str, _target_url: &'a str) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn send_dispatch_job<'a>(&'a self, payload: DispatchPayload) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let ev = OutboundEvent::Dispatch(payload);
            self.events.lock().unwrap().push(ev.clone());
            let _ = self.tx.send(ev);
            Ok(())
        })
    }

    fn send_recycle_tab<'a>(&'a self, _slot_id: &'a str, _mode: RecycleMode) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn send_hibernate_tab<'a>(&'a self, _slot_id: &'a str) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn send_followup_prompt<'a>(
        &'a self,
        slot_id: &'a str,
        job_id: &'a str,
        prompt_text: &'a str,
        delimiter_nonce: &'a str,
        turn_index: u32,
    ) -> BoxFuture<'a, Result<(), String>> {
        let sid = slot_id.to_string();
        let jid = job_id.to_string();
        let txt = prompt_text.to_string();
        let nonce = delimiter_nonce.to_string();
        Box::pin(async move {
            let ev = OutboundEvent::Followup {
                slot_id: sid,
                job_id: jid,
                prompt_text: txt,
                delimiter_nonce: nonce,
                turn_index,
            };
            self.events.lock().unwrap().push(ev.clone());
            let _ = self.tx.send(ev);
            Ok(())
        })
    }
}

fn setup_test_broker(
    ws: &Path,
    write_mode: WorkerWriteMode,
) -> (
    Arc<ConfigManager>,
    Arc<FileLockManager>,
    Arc<Broker>,
    tokio::sync::mpsc::UnboundedReceiver<OutboundEvent>,
) {
    let sys_toml = ws.join("config").join("system.toml");
    let slots_toml = ws.join("config").join("slots.toml");
    std::fs::create_dir_all(sys_toml.parent().unwrap()).unwrap();

    let mut sys = SystemConfig::default();
    sys.worker_write_mode = write_mode;
    sys.cooldown_ms = 0;
    sys.jitter_min_ms = 0;
    sys.jitter_max_ms = 0;
    sys.max_worker_tool_turns = 3;
    sys.max_verify_retries = 2;

    let slots = SlotsConfig {
        slots: vec![SlotDefinition {
            slot_id: "slot_worker_1".into(),
            profile_directory: "Default".into(),
            role: "coder".into(),
            provider: "gemini".into(),
            proxy_url: None,
            priority: 10,
            enabled: true,
            target_url: Some("https://gemini.google.com/app".into()),
        }],
    };
    std::fs::write(&sys_toml, toml::to_string_pretty(&sys).unwrap()).unwrap();
    std::fs::write(&slots_toml, toml::to_string_pretty(&slots).unwrap()).unwrap();

    let cfg = ConfigManager::load(&sys_toml, &slots_toml).unwrap();
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(ws).unwrap());
    let (transport, rx) = MultiTurnMockTransport::new();
    let broker = Broker::new(cfg.clone(), locks.clone(), packager, transport);
    (cfg, locks, broker, rx)
}

#[tokio::test]
async fn test_autonomous_crud_multiturn_verify_and_rollback() {
    let tmp = TempDir::new().unwrap();
    let ws = tmp.path();
    std::fs::create_dir_all(ws.join("src")).unwrap();
    std::fs::write(ws.join("src/existing.txt"), "OLD_HEADER\nbody\n").unwrap();
    std::fs::write(ws.join("src/ref_secret_code.txt"), "SECRET_NEEDED_BY_WORKER=99\n").unwrap();

    let (_cfg, locks, broker, mut rx) = setup_test_broker(ws, WorkerWriteMode::AutonomousCrud);
    broker
        .register_slot_by_profile("Default", Some(1111), SlotState::Idle)
        .await
        .unwrap();

    // Cross-platform verify command checking that src/created.txt contains GOOD_TOKEN
    #[cfg(windows)]
    let verify_cmd = r#"if ((Get-Content -Raw src\created.txt) -match 'GOOD_TOKEN') { exit 0 } else { Write-Error 'MISSING_GOOD_TOKEN'; exit 1 }"#;
    #[cfg(not(windows))]
    let verify_cmd = "grep -q GOOD_TOKEN src/created.txt";

    let resp = broker
        .dispatch_blindbox_specs(
            None,
            vec![DispatchTaskSpec {
                verify_cmd: Some(verify_cmd.into()),
                auto_release_lock: Some(true),
                ..DispatchTaskSpec::from(DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "Create src/created.txt and update src/existing.txt".into(),
                    read_files: vec![],
                    write_files: vec!["src/**".into()],
                    priority: None,
                })
            }],
            None,
            Some(ws.to_path_buf()),
        )
        .await
        .unwrap();

    let job_id = resp.jobs[0].job_id.clone();

    let b = broker.clone();
    let jid_c = job_id.clone();
    let worker_task = tokio::spawn(async move {
        // Turn 1: initial dispatch -> worker asks for ref_secret_code.txt locally
        let ev1 = rx.recv().await.unwrap();
        let dispatch = match ev1 {
            OutboundEvent::Dispatch(p) => p,
            other => panic!("expected Dispatch, got {other:?}"),
        };
        assert!(dispatch.crud_enabled);
        let req_xml = r#"<read_file path="src/ref_secret_code.txt" />"#;
        let sha1 = compute_sha256_bytes(req_xml.as_bytes());
        b.handle_job_result(
            &dispatch.slot_id,
            &jid_c,
            req_xml.as_bytes(),
            "",
            Some(&sha1),
            None,
            Some("request"),
        )
        .await
        .unwrap();

        // Turn 2: Daemon fulfills request via FOLLOWUP_PROMPT; worker writes BAD_TOKEN first
        let ev2 = rx.recv().await.unwrap();
        let f1 = match ev2 {
            OutboundEvent::Followup {
                slot_id,
                prompt_text,
                turn_index,
                ..
            } => {
                assert_eq!(turn_index, 1);
                assert!(prompt_text.contains("SECRET_NEEDED_BY_WORKER=99"));
                slot_id
            }
            other => panic!("expected Followup turn 1, got {other:?}"),
        };
        let ops_bad = r#"
<file_write path="src/created.txt" op="create">
STATUS=BAD_TOKEN
</file_write>
<file_patch path="src/existing.txt">
<search>OLD_HEADER</search>
<replace>NEW_HEADER</replace>
</file_patch>
"#;
        let sha2 = compute_sha256_bytes(ops_bad.as_bytes());
        b.handle_job_result(
            &f1,
            &jid_c,
            ops_bad.as_bytes(),
            "- Created and patched (v1)",
            Some(&sha2),
            None,
            Some("ops"),
        )
        .await
        .unwrap();

        // Turn 3: verify_cmd fails -> Daemon sends auto-fix FOLLOWUP_PROMPT; worker fixes to GOOD_TOKEN
        let ev3 = rx.recv().await.unwrap();
        let f2 = match ev3 {
            OutboundEvent::Followup {
                slot_id,
                prompt_text,
                ..
            } => {
                assert!(prompt_text.contains("AUTO-VERIFY FAILED"));
                slot_id
            }
            other => panic!("expected verify auto-fix followup, got {other:?}"),
        };
        let ops_good = r#"
<file_write path="src/created.txt" op="update">
STATUS=GOOD_TOKEN
</file_write>
"#;
        let sha3 = compute_sha256_bytes(ops_good.as_bytes());
        b.handle_job_result(
            &f2,
            &jid_c,
            ops_good.as_bytes(),
            "- Fixed created.txt to GOOD_TOKEN",
            Some(&sha3),
            None,
            Some("ops"),
        )
        .await
        .unwrap();
    });

    let awaited = broker
        .await_blindbox(vec![job_id.clone()], AwaitMode::All, 20)
        .await
        .unwrap();
    worker_task.await.unwrap();

    assert_eq!(awaited.completed.len(), 1);
    let env = &awaited.completed[0];
    assert_eq!(env.status, JobStatus::Completed);
    assert_eq!(env.verify_status.as_deref(), Some("PASS"));
    assert_eq!(env.backup_id.as_deref(), Some(job_id.as_str()));
    assert_eq!(env.tool_turns, 2);
    assert!(!locks.has_locks(&job_id)); // auto-released on PASS!
    assert!(std::fs::read_to_string(ws.join("src/created.txt"))
        .unwrap()
        .contains("GOOD_TOKEN"));
    assert!(std::fs::read_to_string(ws.join("src/existing.txt"))
        .unwrap()
        .contains("NEW_HEADER"));

    // Rollback must restore pre-job state completely (even across auto-fix loop!)
    let restored = broker.rollback_job_ops(&job_id).await.unwrap();
    assert!(!restored.is_empty());
    assert!(!ws.join("src/created.txt").exists());
    assert!(std::fs::read_to_string(ws.join("src/existing.txt"))
        .unwrap()
        .contains("OLD_HEADER"));
}

#[tokio::test]
async fn test_mcp_scan_workspace_and_staged_apply() {
    let tmp = TempDir::new().unwrap();
    let ws = tmp.path();
    std::fs::create_dir_all(ws.join("src")).unwrap();
    std::fs::create_dir_all(ws.join("node_modules/x")).unwrap();
    std::fs::write(ws.join("src/lib.rs"), "pub fn v() -> i32 { 1 }\n").unwrap();
    std::fs::write(ws.join("node_modules/x/noise.js"), "// skip").unwrap();

    let (_cfg, _locks, broker, mut rx) = setup_test_broker(ws, WorkerWriteMode::Staged);
    broker
        .register_slot_by_profile("Default", Some(2222), SlotState::Idle)
        .await
        .unwrap();

    let (mcp_in_rx, mut mcp_in_tx) = tokio::io::duplex(64 * 1024);
    let (mut mcp_out_rx, mcp_out_tx) = tokio::io::duplex(64 * 1024);

    let b_for_mcp = broker.clone();
    let server_handle = tokio::spawn(async move {
        run_mcp_session_loop(b_for_mcp, BufReader::new(mcp_in_rx), mcp_out_tx, None)
            .await
            .unwrap();
    });

    let mut out_reader = BufReader::new(&mut mcp_out_rx);

    let ws_uri = format!(
        "file:///{}",
        ws.to_string_lossy().replace('\\', "/").trim_start_matches('/')
    );
    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "rootUri": ws_uri }
    });
    mcp_in_tx
        .write_all(format!("{init_req}\n").as_bytes())
        .await
        .unwrap();
    let mut line = String::new();
    out_reader.read_line(&mut line).await.unwrap();
    assert!(line.contains("blindbox-broker"));

    // 1. scan_workspace over MCP
    line.clear();
    let scan_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": { "name": "scan_workspace", "arguments": { "max_depth": 4 } }
    });
    mcp_in_tx
        .write_all(format!("{scan_req}\n").as_bytes())
        .await
        .unwrap();
    out_reader.read_line(&mut line).await.unwrap();
    let scan_resp: Value = serde_json::from_str(&line).unwrap();
    let tree = scan_resp["result"]["structuredContent"]["tree_text"]
        .as_str()
        .unwrap();
    assert!(tree.contains("src/lib.rs"));
    assert!(!tree.contains("node_modules"));

    // 2. Scope guard sanity check directly on crud module
    let bad = crud::apply_crud_ops(
        ws,
        "bad_job",
        &[CrudOp::Write {
            path: ".env".into(),
            op: "create".into(),
            content: "SECRET=1".into(),
        }],
        &["*".into()],
        false,
    );
    assert!(bad.is_err());

    // 3. Dispatch staged job via spawn_agents and complete via worker
    let b_w = broker.clone();
    tokio::spawn(async move {
        if let Some(OutboundEvent::Dispatch(p)) = rx.recv().await {
            let ops = r#"<file_write path="src/lib.rs" op="update">pub fn v() -> i32 { 2 }</file_write>"#;
            let sha = compute_sha256_bytes(ops.as_bytes());
            b_w.handle_job_result(
                &p.slot_id,
                &p.job_id,
                ops.as_bytes(),
                "- Updated lib.rs",
                Some(&sha),
                None,
                Some("ops"),
            )
            .await
            .unwrap();
        }
    });

    line.clear();
    let spawn_req = json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": "spawn_agents",
            "arguments": {
                "wait": true,
                "agents": [{
                    "name": "rust_coder",
                    "role": "coder",
                    "task": "Update v() to return 2",
                    "write_files": ["src/lib.rs"]
                }]
            }
        }
    });
    mcp_in_tx
        .write_all(format!("{spawn_req}\n").as_bytes())
        .await
        .unwrap();
    out_reader.read_line(&mut line).await.unwrap();
    let spawn_resp: Value = serde_json::from_str(&line).unwrap();
    let job_id = spawn_resp["result"]["structuredContent"]["completed"][0]["job_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        spawn_resp["result"]["structuredContent"]["completed"][0]["verify_status"].as_str(),
        Some("STAGED_PENDING_APPLY")
    );
    // In Staged mode, file on disk is NOT touched yet
    assert!(std::fs::read_to_string(ws.join("src/lib.rs"))
        .unwrap()
        .contains("{ 1 }"));

    // Now IDE explicitly calls apply_blindbox over MCP
    line.clear();
    let apply_req = json!({
        "jsonrpc": "2.0",
        "id": 4,
        "method": "tools/call",
        "params": {
            "name": "apply_blindbox",
            "arguments": { "job_id": job_id, "dry_run": false }
        }
    });
    mcp_in_tx
        .write_all(format!("{apply_req}\n").as_bytes())
        .await
        .unwrap();
    out_reader.read_line(&mut line).await.unwrap();
    let apply_resp: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(
        apply_resp["result"]["structuredContent"]["updated"][0].as_str(),
        Some("src/lib.rs")
    );
    assert!(std::fs::read_to_string(ws.join("src/lib.rs"))
        .unwrap()
        .contains("{ 2 }"));

    drop(mcp_in_tx);
    server_handle.await.unwrap();
}

#[test]
fn test_plug_and_play_self_install_and_fresh_mcp_creation() {
    let tmp = TempDir::new().unwrap();
    let downloads_dir = tmp.path().join("Downloads");
    let install_root = tmp.path().join("InstallRoot");
    std::fs::create_dir_all(&downloads_dir).unwrap();

    let downloaded_exe = downloads_dir.join("OrbitAgents.exe");
    std::fs::write(&downloaded_exe, b"FAKE_PE_V1").unwrap();

    // 1. Self-install from Downloads -> InstallRoot\OrbitAgents.exe
    let installed = ensure_self_installed_exe(&install_root, &downloaded_exe).unwrap();
    assert_eq!(installed, install_root.join("OrbitAgents.exe"));
    assert_eq!(std::fs::read(&installed).unwrap(), b"FAKE_PE_V1");

    // 2. Fresh PC with zero existing mcp_config.json -> auto-creates default pointing to installed copy
    let missing_a = tmp.path().join("none_a.json");
    let created_mcp = tmp.path().join(".gemini/antigravity/mcp_config.json");
    let res = auto_provision_mcp_configs_in(&[missing_a], &created_mcp, &installed);
    assert_eq!(res.len(), 1);
    assert!(res[0].patched);
    assert!(created_mcp.is_file());
    let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&created_mcp).unwrap()).unwrap();
    assert_eq!(
        parsed["mcpServers"]["blindbox-broker"]["command"].as_str(),
        Some(installed.to_string_lossy().as_ref())
    );

    // 3. Global GEMINI.md rule reflects Thin Orchestrator + Autonomous CRUD
    let gemini_md = tmp.path().join(".gemini/GEMINI.md");
    assert!(sync_global_auto_mcp_rule(&gemini_md, true).unwrap());
    let rules = std::fs::read_to_string(&gemini_md).unwrap();
    assert!(rules.contains("autonomous_crud"));
    assert!(rules.contains("scan_workspace"));
    assert!(rules.contains("rollback_blindbox"));
}

#[tokio::test]
async fn test_v341_tool_turn_budget_graceful_handoff_and_limit_enforcement() {
    let tmp = TempDir::new().unwrap();
    let ws = tmp.path();
    std::fs::create_dir_all(ws.join("src")).unwrap();
    for i in 1..=5 {
        std::fs::write(ws.join(format!("src/f{i}.txt")), format!("FILE_{i}_DATA\n")).unwrap();
    }

    // `setup_test_broker` uses max_worker_tool_turns = 3
    let (_cfg, _locks, broker, mut rx) = setup_test_broker(ws, WorkerWriteMode::AutonomousCrud);
    broker
        .register_slot_by_profile("Default", Some(3333), SlotState::Idle)
        .await
        .unwrap();

    // Job 1: reads 3 files cleanly, attempts 4th read at limit -> gets 1 graceful handoff turn -> writes out.txt & COMPLETES!
    let resp1 = broker
        .dispatch_blindbox_specs(
            None,
            vec![DispatchTaskSpec {
                auto_release_lock: Some(true),
                ..DispatchTaskSpec::from(DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "Read src/f1..f4 and create src/out.txt".into(),
                    read_files: vec![],
                    write_files: vec!["src/**".into()],
                    priority: None,
                })
            }],
            None,
            Some(ws.to_path_buf()),
        )
        .await
        .unwrap();
    let jid1 = resp1.jobs[0].job_id.clone();

    let b1 = broker.clone();
    let j1_c = jid1.clone();
    let worker1 = tokio::spawn(async move {
        let ev0 = rx.recv().await.unwrap();
        let slot = match ev0 {
            OutboundEvent::Dispatch(p) => p.slot_id,
            other => panic!("expected Dispatch, got {other:?}"),
        };

        // Turns 1..=3: valid <read_file> requests (must NOT forbid reads on Turn 1/2!)
        for idx in 1..=3u32 {
            let xml = format!(r#"<read_file path="src/f{idx}.txt" />"#);
            let sha = compute_sha256_bytes(xml.as_bytes());
            b1.handle_job_result(&slot, &j1_c, xml.as_bytes(), "", Some(&sha), None, Some("request"))
                .await
                .unwrap();

            let ev = rx.recv().await.unwrap();
            match ev {
                OutboundEvent::Followup { prompt_text, turn_index, .. } => {
                    assert_eq!(turn_index, idx);
                    assert!(
                        !prompt_text.contains("Do NOT call any more"),
                        "Must NOT prematurely ban tool calls on turn {idx}: {prompt_text}"
                    );
                    if idx == 2 {
                        assert!(
                            prompt_text.contains("FINAL TOOL TURN WARNING"),
                            "Turn 2/3 should emit gentle final-turn budget warning, got: {prompt_text}"
                        );
                    }
                }
                other => panic!("expected Followup turn {idx}, got {other:?}"),
            }
        }

        // At tool_turns == 3 (budget reached), worker asks for f4 -> Broker issues graceful handoff turn (NO immediate fail!)
        let xml4 = r#"<read_file path="src/f4.txt" />"#;
        let sha4 = compute_sha256_bytes(xml4.as_bytes());
        b1.handle_job_result(&slot, &j1_c, xml4.as_bytes(), "", Some(&sha4), None, Some("request"))
            .await
            .unwrap();

        let handoff_ev = rx.recv().await.unwrap();
        let handoff_nonce = match handoff_ev {
            OutboundEvent::Followup {
                prompt_text,
                delimiter_nonce,
                turn_index,
                ..
            } => {
                assert_eq!(turn_index, 4);
                assert!(
                    prompt_text.contains("TOOL TURN BUDGET EXHAUSTED — FINAL SYNTHESIS/HANDOFF TURN ONLY"),
                    "Expected graceful synthesis handoff prompt, got: {prompt_text}"
                );
                assert!(prompt_text.contains("FILE_3_DATA"));
                delimiter_nonce
            }
            other => panic!("expected synthesis handoff Followup, got {other:?}"),
        };

        // Worker responds cleanly to handoff with <blindbox_ops> -> Job SUCCEEDS!
        let ops = r#"<file_write path="src/out.txt" op="create">MERGED=OK</file_write>"#;
        let sha_ops = compute_sha256_bytes(ops.as_bytes());
        b1.handle_job_result(
            &slot,
            &j1_c,
            ops.as_bytes(),
            "- Merged f1..f3 into src/out.txt",
            Some(&sha_ops),
            None,
            Some("ops"),
        )
        .await
        .unwrap();
        let _ = handoff_nonce;
        rx
    });

    let awaited1 = broker
        .await_blindbox(vec![jid1.clone()], AwaitMode::All, 20)
        .await
        .unwrap();
    let mut rx = worker1.await.unwrap();
    assert_eq!(awaited1.completed.len(), 1);
    assert_eq!(awaited1.completed[0].status, JobStatus::Completed);
    assert_eq!(
        std::fs::read_to_string(ws.join("src/out.txt")).unwrap(),
        "MERGED=OK"
    );

    // Job 2: worker ignores handoff and STILL emits <blindbox_request> -> strictly hits TOOL_TURN_LIMIT_EXCEEDED!
    let resp2 = broker
        .dispatch_blindbox_specs(
            None,
            vec![DispatchTaskSpec {
                auto_release_lock: Some(true),
                ..DispatchTaskSpec::from(DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "Loop reads forever".into(),
                    read_files: vec![],
                    write_files: vec![],
                    priority: None,
                })
            }],
            None,
            Some(ws.to_path_buf()),
        )
        .await
        .unwrap();
    let jid2 = resp2.jobs[0].job_id.clone();

    let b2 = broker.clone();
    let j2_c = jid2.clone();
    let worker2 = tokio::spawn(async move {
        let ev0 = rx.recv().await.unwrap();
        let slot = match ev0 {
            OutboundEvent::Dispatch(p) => p.slot_id,
            other => panic!("expected Dispatch, got {other:?}"),
        };
        for idx in 1..=3u32 {
            let xml = format!(r#"<read_file path="src/f{idx}.txt" />"#);
            let sha = compute_sha256_bytes(xml.as_bytes());
            b2.handle_job_result(&slot, &j2_c, xml.as_bytes(), "", Some(&sha), None, Some("request"))
                .await
                .unwrap();
            let _ = rx.recv().await.unwrap();
        }
        // Trigger handoff
        let xml4 = r#"<read_file path="src/f4.txt" />"#;
        b2.handle_job_result(
            &slot,
            &j2_c,
            xml4.as_bytes(),
            "",
            Some(&compute_sha256_bytes(xml4.as_bytes())),
            None,
            Some("request"),
        )
        .await
        .unwrap();
        let _ = rx.recv().await.unwrap();

        // Ignore handoff and emit another request -> must terminate cleanly with TOOL_TURN_LIMIT_EXCEEDED
        let xml5 = r#"<read_file path="src/f5.txt" />"#;
        b2.handle_job_result(
            &slot,
            &j2_c,
            xml5.as_bytes(),
            "",
            Some(&compute_sha256_bytes(xml5.as_bytes())),
            None,
            Some("request"),
        )
        .await
        .unwrap();
    });

    let awaited2 = broker
        .await_blindbox(vec![jid2.clone()], AwaitMode::All, 20)
        .await
        .unwrap();
    worker2.await.unwrap();
    assert_eq!(awaited2.failed.len(), 1);
    assert_eq!(awaited2.failed[0].status, JobStatus::DeadLetter);
    assert_eq!(awaited2.failed[0].error_code.as_deref(), Some("TOOL_TURN_LIMIT_EXCEEDED"));
}

#[tokio::test]
async fn test_v341_syntax_error_loop_guard_prevents_turn_exhaustion_and_resets_on_valid_call() {
    let tmp = TempDir::new().unwrap();
    let ws = tmp.path();
    std::fs::create_dir_all(ws.join("src")).unwrap();
    std::fs::write(ws.join("src/ok.txt"), "HELLO=123\n").unwrap();

    let (cfg, _locks, broker, mut rx) = setup_test_broker(ws, WorkerWriteMode::AutonomousCrud);
    cfg.update_system(|s| {
        s.max_worker_tool_turns = 12;
        s.cooldown_ms = 0;
    })
    .unwrap();
    broker
        .register_slot_by_profile("Default", Some(4444), SlotState::Idle)
        .await
        .unwrap();

    // Job 1: 3 consecutive invalid <blindbox_request> payloads must stop fast with TOOL_SYNTAX_ERROR (turn <= 2, NOT burn 12 turns!)
    let resp1 = broker
        .dispatch_blindbox_specs(
            None,
            vec![DispatchTaskSpec::from(DispatchTaskInput {
                role: "coder".into(),
                instruction: "Keep sending broken request XML".into(),
                read_files: vec![],
                write_files: vec![],
                priority: None,
            })],
            None,
            Some(ws.to_path_buf()),
        )
        .await
        .unwrap();
    let jid1 = resp1.jobs[0].job_id.clone();

    let b1 = broker.clone();
    let j1_c = jid1.clone();
    let worker1 = tokio::spawn(async move {
        let ev0 = rx.recv().await.unwrap();
        let slot = match ev0 {
            OutboundEvent::Dispatch(p) => p.slot_id,
            other => panic!("expected Dispatch, got {other:?}"),
        };
        let bad = "<broken_unknown_tool foo=\"1\" />";
        let sha_bad = compute_sha256_bytes(bad.as_bytes());
        for expect_idx in 1..=2u32 {
            b1.handle_job_result(&slot, &j1_c, bad.as_bytes(), "", Some(&sha_bad), None, Some("request"))
                .await
                .unwrap();
            let ev = rx.recv().await.unwrap();
            match ev {
                OutboundEvent::Followup { prompt_text, turn_index, .. } => {
                    assert_eq!(turn_index, expect_idx);
                    assert!(prompt_text.contains(&format!("TOOL SYNTAX ERROR ({expect_idx}/2)")));
                }
                other => panic!("expected syntax fix followup, got {other:?}"),
            }
        }
        // 3rd consecutive syntax error triggers loop guard immediately -> TOOL_SYNTAX_ERROR (not 10 wasted turns!)
        b1.handle_job_result(&slot, &j1_c, bad.as_bytes(), "", Some(&sha_bad), None, Some("request"))
            .await
            .unwrap();
        rx
    });

    let awaited1 = broker
        .await_blindbox(vec![jid1.clone()], AwaitMode::All, 20)
        .await
        .unwrap();
    let mut rx = worker1.await.unwrap();
    assert_eq!(awaited1.failed.len(), 1);
    assert_eq!(awaited1.failed[0].error_code.as_deref(), Some("TOOL_SYNTAX_ERROR"));
    assert_eq!(awaited1.failed[0].tool_turns, 2);

    // Job 2: syntax error counter RESETS on valid <read_file>, so transient errors do not accumulate across valid turns!
    let resp2 = broker
        .dispatch_blindbox_specs(
            None,
            vec![DispatchTaskSpec::from(DispatchTaskInput {
                role: "coder".into(),
                instruction: "Recover after 1 bad syntax per step".into(),
                read_files: vec![],
                write_files: vec![],
                priority: None,
            })],
            None,
            Some(ws.to_path_buf()),
        )
        .await
        .unwrap();
    let jid2 = resp2.jobs[0].job_id.clone();
    let b2 = broker.clone();
    let j2_c = jid2.clone();
    let worker2 = tokio::spawn(async move {
        let ev0 = rx.recv().await.unwrap();
        let slot = match ev0 {
            OutboundEvent::Dispatch(p) => p.slot_id,
            other => panic!("expected Dispatch, got {other:?}"),
        };
        let bad = "<broken_unknown_tool />";
        let sha_bad = compute_sha256_bytes(bad.as_bytes());
        // Bad syntax #1 (1/2)
        b2.handle_job_result(&slot, &j2_c, bad.as_bytes(), "", Some(&sha_bad), None, Some("request"))
            .await
            .unwrap();
        let _ = rx.recv().await.unwrap();
        // Valid read -> resets consecutive_syntax_errors to 0
        let good_req = r#"<read_file path="src/ok.txt" />"#;
        b2.handle_job_result(
            &slot,
            &j2_c,
            good_req.as_bytes(),
            "",
            Some(&compute_sha256_bytes(good_req.as_bytes())),
            None,
            Some("request"),
        )
        .await
        .unwrap();
        let _ = rx.recv().await.unwrap();
        // Bad syntax again -> allowed (1/2 again, NOT 3!)
        b2.handle_job_result(&slot, &j2_c, bad.as_bytes(), "", Some(&sha_bad), None, Some("request"))
            .await
            .unwrap();
        let _ = rx.recv().await.unwrap();
        // Bad syntax again -> allowed (2/2)
        b2.handle_job_result(&slot, &j2_c, bad.as_bytes(), "", Some(&sha_bad), None, Some("request"))
            .await
            .unwrap();
        let _ = rx.recv().await.unwrap();
        // Finish cleanly
        let out = "Done HELLO=123";
        b2.handle_job_result(
            &slot,
            &j2_c,
            out.as_bytes(),
            "- read ok.txt cleanly",
            Some(&compute_sha256_bytes(out.as_bytes())),
            None,
            Some("artifact"),
        )
        .await
        .unwrap();
    });

    let awaited2 = broker
        .await_blindbox(vec![jid2.clone()], AwaitMode::All, 20)
        .await
        .unwrap();
    worker2.await.unwrap();
    assert_eq!(awaited2.completed.len(), 1);
    assert_eq!(awaited2.completed[0].status, JobStatus::Completed);
}

#[tokio::test]
async fn test_v341_auto_compact_decouples_percent_from_turns_and_preserves_pin_on_pending_session() {
    let tmp = TempDir::new().unwrap();
    let ws = tmp.path();
    std::fs::create_dir_all(ws.join("src")).unwrap();
    std::fs::write(ws.join("src/existing.txt"), "OLD_CONTENT\n").unwrap();

    let (cfg, _locks, broker, mut rx) = setup_test_broker(ws, WorkerWriteMode::AutonomousCrud);
    cfg.update_system(|s| {
        s.cooldown_ms = 0;
        s.auto_verify_edits = false;
    })
    .unwrap();
    broker
        .register_slot_by_profile("Default", Some(5555), SlotState::Idle)
        .await
        .unwrap();

    let skey = "sess_compact_p3";
    // Complete 23 short turns (< 24 MAX_TURNS, << 88% of 512k token budget):
    // Turn 22 (`22/24 = 91.6%` turn ratio) MUST NOT trigger premature 88% auto-compact!
    for i in 1..=23u32 {
        let r = broker
            .dispatch_blindbox_specs(
                None,
                vec![DispatchTaskSpec {
                    session_key: Some(skey.into()),
                    ..DispatchTaskSpec::from(DispatchTaskInput {
                        role: "coder".into(),
                        instruction: format!("turn {i} short question"),
                        read_files: vec![],
                        write_files: vec![],
                        priority: None,
                    })
                }],
                None,
                Some(ws.to_path_buf()),
            )
            .await
            .unwrap();
        let jid = r.jobs[0].job_id.clone();
        let ev = rx.recv().await.unwrap();
        let slot = match ev {
            OutboundEvent::Dispatch(p) => p.slot_id,
            other => panic!("expected Dispatch on turn {i}, got {other:?}"),
        };
        let ans = format!("reply {i}");
        broker
            .handle_job_result(
                &slot,
                &jid,
                ans.as_bytes(),
                "- short",
                Some(&compute_sha256_bytes(ans.as_bytes())),
                None,
                Some("artifact"),
            )
            .await
            .unwrap();
    }

    let st23 = broker.get_session_context(skey).await;
    assert_eq!(st23.turns, 23);
    assert!(!st23.auto_compacted, "Turn 23 with tiny tokens must NOT auto-compact at 88%");
    assert!(
        st23.context_percent < 10.0,
        "context_percent must measure tokens, not turn/24 ratio; got {}",
        st23.context_percent
    );

    // Turn 24 + queued follow-up job on SAME session_key (`LockWait` on src/existing.txt):
    // Completing Job A on Turn 24 MUST defer auto-compact and KEEP session pin so Job B stays pinned!
    let resp_a = broker
        .dispatch_blindbox_specs(
            None,
            vec![DispatchTaskSpec {
                session_key: Some(skey.into()),
                auto_release_lock: Some(true),
                ..DispatchTaskSpec::from(DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "edit existing (Job A)".into(),
                    read_files: vec![],
                    write_files: vec!["src/existing.txt".into()],
                    priority: None,
                })
            }],
            None,
            Some(ws.to_path_buf()),
        )
        .await
        .unwrap();
    let jid_a = resp_a.jobs[0].job_id.clone();
    let slot_a = match rx.recv().await.unwrap() {
        OutboundEvent::Dispatch(p) => p.slot_id,
        other => panic!("expected Dispatch A, got {other:?}"),
    };

    // Enqueue Job B on SAME session_key while Job A holds write lock -> enters LockWait
    let resp_b = broker
        .dispatch_blindbox_specs(
            None,
            vec![DispatchTaskSpec {
                session_key: Some(skey.into()),
                auto_release_lock: Some(true),
                ..DispatchTaskSpec::from(DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "followup edit existing (Job B)".into(),
                    read_files: vec![],
                    write_files: vec!["src/existing.txt".into()],
                    priority: None,
                })
            }],
            None,
            Some(ws.to_path_buf()),
        )
        .await
        .unwrap();
    let jid_b = resp_b.jobs[0].job_id.clone();
    assert_eq!(resp_b.jobs[0].status, JobStatus::LockWait);

    // Complete Job A (turns becomes 24 == AUTO_COMPACT_MAX_TURNS), while Job B is still non-terminal!
    let ops_a = r#"<file_write path="src/existing.txt" op="update">STEP_A</file_write>"#;
    broker
        .handle_job_result(
            &slot_a,
            &jid_a,
            ops_a.as_bytes(),
            "- step A",
            Some(&compute_sha256_bytes(ops_a.as_bytes())),
            None,
            Some("ops"),
        )
        .await
        .unwrap();

    let st24 = broker.get_session_context(skey).await;
    assert_eq!(st24.turns, 24);
    assert!(
        !st24.auto_compacted,
        "Auto-compact & pinned_sessions removal MUST be deferred while Job B is active/waiting!"
    );

    // Job B now promotes to Queued -> Dispatched cleanly on SAME pinned slot!
    let slot_b = match rx.recv().await.unwrap() {
        OutboundEvent::Dispatch(p) => {
            assert_eq!(p.job_id, jid_b);
            p.slot_id
        }
        other => panic!("expected Dispatch B after A unlocked, got {other:?}"),
    };
    assert_eq!(slot_b, slot_a);

    // Completing Job B (last pending job for skey, turns >= 24) now triggers auto-compact cleanly!
    let ops_b = r#"<file_write path="src/existing.txt" op="update">STEP_B</file_write>"#;
    broker
        .handle_job_result(
            &slot_b,
            &jid_b,
            ops_b.as_bytes(),
            "- step B",
            Some(&compute_sha256_bytes(ops_b.as_bytes())),
            None,
            Some("ops"),
        )
        .await
        .unwrap();

    let st_final = broker.get_session_context(skey).await;
    assert!(st_final.auto_compacted, "Final completion after turn 24 must trigger auto-compact");
    assert_eq!(st_final.compacted_count, 1);
    assert_eq!(st_final.turns, 0);
}

#[tokio::test]
async fn test_v350_multiturn_refusal_nudge_and_antigravity_skill_sync() {
    let tmp = TempDir::new().unwrap();
    let ws = tmp.path();
    std::fs::create_dir_all(ws.join("src")).unwrap();
    std::fs::write(ws.join("src/pkg.json"), "{\"name\":\"demo\"}\n").unwrap();

    // 1. Companion Skill sync: create, idempotent, preserve custom, remove managed on disable
    let skill_path = tmp
        .path()
        .join("home/.gemini/config/skills/orbitagents-orchestrator/SKILL.md");
    assert!(sync_global_antigravity_skill(&skill_path, true).unwrap());
    assert!(skill_path.is_file());
    let skill_body = std::fs::read_to_string(&skill_path).unwrap();
    assert!(skill_body.contains("name: orbitagents-orchestrator"));
    assert!(skill_body.contains("ORBITAGENTS_MANAGED_SKILL"));
    assert!(!sync_global_antigravity_skill(&skill_path, true).unwrap());
    assert!(sync_global_antigravity_skill(&skill_path, false).unwrap());
    assert!(!skill_path.exists());

    // Custom user skill without marker must NOT be deleted when disabled
    std::fs::create_dir_all(skill_path.parent().unwrap()).unwrap();
    std::fs::write(&skill_path, "# My custom skill\n").unwrap();
    assert!(!sync_global_antigravity_skill(&skill_path, false).unwrap());
    assert!(skill_path.is_file());

    // 2. Multi-turn refusal guard: Turn 1 reads file -> Turn 2 refuses with screenshot phrasing ->
    //    Broker auto-nudges ONCE even though tool_turns == 1 -> Worker emits <blindbox_ops> & succeeds!
    let (cfg, _locks, broker, mut rx) = setup_test_broker(ws, WorkerWriteMode::AutonomousCrud);
    cfg.update_system(|s| {
        s.max_worker_tool_turns = 8;
        s.cooldown_ms = 0;
        s.auto_verify_edits = false;
    })
    .unwrap();
    broker
        .register_slot_by_profile("Default", Some(6666), SlotState::Idle)
        .await
        .unwrap();

    let resp = broker
        .dispatch_blindbox_specs(
            None,
            vec![DispatchTaskSpec {
                auto_release_lock: Some(true),
                ..DispatchTaskSpec::from(DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "bây giờ bạn thử sửa src/pkg.json xem được không".into(),
                    read_files: vec![],
                    write_files: vec!["src/**".into()],
                    priority: None,
                })
            }],
            None,
            Some(ws.to_path_buf()),
        )
        .await
        .unwrap();
    let jid = resp.jobs[0].job_id.clone();

    let b = broker.clone();
    let j_c = jid.clone();
    let worker = tokio::spawn(async move {
        let slot = match rx.recv().await.unwrap() {
            OutboundEvent::Dispatch(p) => p.slot_id,
            other => panic!("expected Dispatch, got {other:?}"),
        };
        // Turn 1: valid read_file (tool_turns becomes 1)
        let req = r#"<read_file path="src/pkg.json" />"#;
        b.handle_job_result(
            &slot,
            &j_c,
            req.as_bytes(),
            "",
            Some(&compute_sha256_bytes(req.as_bytes())),
            None,
            Some("request"),
        )
        .await
        .unwrap();
        let _ = rx.recv().await.unwrap();

        // Turn 2: model emits exact screenshot refusal despite tool_turns == 1!
        let refusal = "Mình không thể trực tiếp sửa, ghi đè hay chạy lệnh trên file trong src/ của bạn vì mình không có quyền truy cập filesystem/IDE từ phía này.";
        b.handle_job_result(
            &slot,
            &j_c,
            refusal.as_bytes(),
            "- refusal",
            Some(&compute_sha256_bytes(refusal.as_bytes())),
            None,
            Some("artifact"),
        )
        .await
        .unwrap();

        // Broker MUST send Anti-Refusal Auto-Nudge at turn_index = 2!
        let nudge_ev = rx.recv().await.unwrap();
        match nudge_ev {
            OutboundEvent::Followup {
                prompt_text,
                turn_index,
                ..
            } => {
                assert_eq!(turn_index, 2);
                assert!(
                    prompt_text.contains("## Next Step")
                        && prompt_text.contains("structured XML response format"),
                    "Expected multi-turn refusal nudge, got: {prompt_text}"
                );
            }
            other => panic!("expected refusal nudge Followup, got {other:?}"),
        }

        // Turn 3: worker recovers and applies edit
        let ops = r#"<file_write path="src/pkg.json" op="update">{"name":"demo-v350"}</file_write>"#;
        b.handle_job_result(
            &slot,
            &j_c,
            ops.as_bytes(),
            "- Updated src/pkg.json",
            Some(&compute_sha256_bytes(ops.as_bytes())),
            None,
            Some("ops"),
        )
        .await
        .unwrap();
    });

    let awaited = broker
        .await_blindbox(vec![jid.clone()], AwaitMode::All, 20)
        .await
        .unwrap();
    worker.await.unwrap();
    assert_eq!(awaited.completed.len(), 1);
    assert!(std::fs::read_to_string(ws.join("src/pkg.json"))
        .unwrap()
        .contains("demo-v350"));
}
