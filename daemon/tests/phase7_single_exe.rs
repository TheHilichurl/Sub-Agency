use blindbox_broker::bootstrap::{
    check_profile_extension_installed, patch_mcp_config_file, unpatch_mcp_config_file,
};
use blindbox_broker::native_msg::framing::{
    read_native_frame, write_native_frame, DEFAULT_MAX_NATIVE_FRAME_BYTES,
};
use blindbox_broker::native_msg::protocol::{DaemonToExtMessage, ExtToDaemonMessage};
use blindbox_broker::native_msg::PINNED_EXTENSION_ID;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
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
    assert!(n > 0, "unexpected EOF reading JSON-RPC response from BlindboxBridge --mcp-shim");
    serde_json::from_str(&line).unwrap()
}

#[tokio::test]
async fn single_exe_isolated_bootstrap_multirepo_mcp_and_native_host() {
    let src_exe = PathBuf::from(env!("CARGO_BIN_EXE_BlindboxBridge"));
    assert!(src_exe.is_file(), "BlindboxBridge.exe must exist");

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    // 1. Copy ONLY the single BlindboxBridge.exe into an empty directory (no extension/ or config/ beside it!)
    let exe_only_dir = root.join("standalone_exe_dir");
    std::fs::create_dir_all(&exe_only_dir).unwrap();
    let single_exe = exe_only_dir.join("BlindboxBridge.exe");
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

    // 3. Spawn BlindboxBridge.exe --mcp-shim from FakeRepoA (with redirected stdio on WINDOWS_GUI binary!)
    let mut shim_a = Command::new(&single_exe)
        .arg("--mcp-shim")
        .current_dir(&repo_a)
        .env("BLINDBOX_APP_DATA_OVERRIDE", &app_data)
        .env("BLINDBOX_SKIP_HOST_PROVISION", "1")
        .env("BLINDBOX_MCP_PIPE", &mcp_pipe)
        .env("BLINDBOX_NATIVE_PIPE", &nat_pipe)
        .env("BLINDBOX_MUTEX_NAME", &mutex_name)
        .env("BLINDBOX_NO_TRAY", "1")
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

    // 5. Write a custom slot config (wait up to 1s for hot-reload) and spawn Native Messaging Host mode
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
        initial_state: None,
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

    let exe = PathBuf::from(r"C:\Apps\BlindboxBridge.exe");
    let res = patch_mcp_config_file(&mcp_path, &exe);
    assert!(res.patched);
    assert!(res.error.is_none());
    assert!(tmp.path().join("mcp_config.json.bak").is_file());

    let updated: Value = serde_json::from_str(&std::fs::read_to_string(&mcp_path).unwrap()).unwrap();
    assert_eq!(updated["customSetting"], true);
    assert_eq!(updated["mcpServers"]["other-tool"]["command"], "npx");
    assert_eq!(
        updated["mcpServers"]["blindbox-broker"]["command"],
        r"C:\Apps\BlindboxBridge.exe"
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
