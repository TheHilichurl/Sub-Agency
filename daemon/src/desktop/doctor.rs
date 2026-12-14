use crate::blindbox::BlindboxPackager;
use crate::broker::models::SlotState;
use crate::broker::Broker;
use crate::config::{ConfigManager, RuntimeConfig, SlotDefinition, SlotsConfig, SystemConfig};
use crate::desktop::virtual_desktop::VirtualDesktopManager;
use crate::lock::FileLockManager;
use crate::native_msg::framing::{
    read_native_frame, write_native_frame, DEFAULT_MAX_NATIVE_FRAME_BYTES,
};
use crate::native_msg::protocol::{DaemonToExtMessage, ExtToDaemonMessage};
use crate::native_msg::NativeMessagingMultiplexer;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

pub async fn run_doctor(
    args: &[String],
    workspace_root: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let sub = args.first().map(String::as_str).unwrap_or("help");
    match sub {
        "registry" => probe_registry(workspace_root),
        "framing" => probe_framing().await,
        "virtual-desktop" => probe_virtual_desktop(args),
        "mcp-probe" => probe_mcp().await,
        "check-logs" => probe_logs(args, workspace_root),
        _ => {
            println!(
                "Usage: blindbox-broker doctor <registry|framing|virtual-desktop|mcp-probe|check-logs>"
            );
            Ok(())
        }
    }
}

fn probe_registry(workspace_root: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let mut entries = Vec::new();
    #[cfg(windows)]
    {
        for (browser, subkey) in [
            (
                "chrome",
                r"Software\Google\Chrome\NativeMessagingHosts\com.blindbox.broker",
            ),
            (
                "edge",
                r"Software\Microsoft\Edge\NativeMessagingHosts\com.blindbox.broker",
            ),
        ] {
            let reg_val = read_hkcu_default_sz(subkey);
            let mut manifest_exists = false;
            let mut exe_exists = false;
            let mut has_placeholder_origin = false;
            let mut manifest_json: Option<Value> = None;
            let mut parse_error: Option<String> = None;

            if let Some(ref mpath) = reg_val {
                let mp = Path::new(mpath);
                manifest_exists = mp.is_file();
                if manifest_exists {
                    match std::fs::read_to_string(mp) {
                        Ok(txt) => match serde_json::from_str::<Value>(&txt) {
                            Ok(v) => {
                                if let Some(p) = v.get("path").and_then(Value::as_str) {
                                    exe_exists = Path::new(p).is_file();
                                }
                                if let Some(arr) = v.get("allowed_origins").and_then(Value::as_array)
                                {
                                    has_placeholder_origin = arr.iter().any(|x| {
                                        x.as_str()
                                            .map(|s| s.contains("REPLACE_WITH_UNPACKED_EXTENSION_ID"))
                                            .unwrap_or(false)
                                    });
                                }
                                manifest_json = Some(v);
                            }
                            Err(e) => parse_error = Some(e.to_string()),
                        },
                        Err(e) => parse_error = Some(e.to_string()),
                    }
                }
            }

            entries.push(json!({
                "browser": browser,
                "registry_key": format!("HKCU\\{subkey}"),
                "registered_manifest_path": reg_val,
                "manifest_exists": manifest_exists,
                "host_exe_exists": exe_exists,
                "has_placeholder_origin": has_placeholder_origin,
                "manifest": manifest_json,
                "parse_error": parse_error,
            }));
        }
    }

    let local_manifest_path = workspace_root
        .join("config")
        .join("native_host_manifest.json");
    let local_manifest = std::fs::read_to_string(&local_manifest_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let ext_manifest_path = workspace_root.join("extension").join("manifest.json");
    let ext_has_pinned_key = std::fs::read_to_string(&ext_manifest_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .map(|v| v.get("key").is_some())
        .unwrap_or(false);

    let report = json!({
        "probe": "registry",
        "hkcu_entries": entries,
        "workspace_manifest_path": local_manifest_path,
        "workspace_manifest": local_manifest,
        "extension_has_pinned_key": ext_has_pinned_key,
    });
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

#[cfg(windows)]
fn read_hkcu_default_sz(subkey: &str) -> Option<String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    };

    let subkey_wide: Vec<u16> = OsStr::new(subkey)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut hkey: HKEY = std::ptr::null_mut();
    let rc = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            subkey_wide.as_ptr(),
            0,
            KEY_READ,
            &mut hkey,
        )
    };
    if rc != 0 {
        return None;
    }

    let mut dtype: u32 = 0;
    let mut len: u32 = 0;
    let q1 = unsafe {
        RegQueryValueExW(
            hkey,
            std::ptr::null(),
            std::ptr::null(),
            &mut dtype,
            std::ptr::null_mut(),
            &mut len,
        )
    };
    if q1 != 0 || len < 2 {
        unsafe { RegCloseKey(hkey) };
        return None;
    }
    let mut buf = vec![0u16; (len as usize) / 2];
    let q2 = unsafe {
        RegQueryValueExW(
            hkey,
            std::ptr::null(),
            std::ptr::null(),
            &mut dtype,
            buf.as_mut_ptr() as *mut u8,
            &mut len,
        )
    };
    unsafe { RegCloseKey(hkey) };
    if q2 != 0 {
        return None;
    }
    while buf.last() == Some(&0) {
        buf.pop();
    }
    Some(String::from_utf16_lossy(&buf))
}

async fn probe_framing() -> Result<(), Box<dyn std::error::Error>> {
    let exe = std::env::current_exe()?;
    let tmp = std::env::temp_dir().join(format!("bbx_doctor_framing_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(tmp.join("src"))?;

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
    let cfg = ConfigManager::from_runtime(RuntimeConfig { system: sys, slots })?;
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(&tmp)?);
    let mux = NativeMessagingMultiplexer::new();
    let broker = Broker::new(cfg, locks, packager, Arc::clone(&mux) as _);
    mux.attach_broker(Arc::clone(&broker));
    let ipc_file = tmp.join(".blindbox").join("ipc.json");
    mux.start_ipc_server(0, Some(&ipc_file)).await?;

    // Check A: Real native-host binary spawned with BLINDBOX_WORKSPACE set
    let mut child = Command::new(&exe)
        .arg("chrome-extension://doctorprobeid/")
        .env("BLINDBOX_WORKSPACE", &tmp)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;

    let mut c_stdin = child.stdin.take().unwrap();
    let mut c_stdout = BufReader::new(child.stdout.take().unwrap());

    let started = std::time::Instant::now();
    let reg = serde_json::to_vec(&ExtToDaemonMessage::RegisterSlot {
        profile_dir: "Profile 1".into(),
        extension_version: "0.1.0".into(),
        browser_pid: std::process::id(),
        initial_state: Some(SlotState::Idle),
    })?;
    write_native_frame(&mut c_stdin, &reg).await?;

    let ack_bytes = tokio::time::timeout(
        tokio::time::Duration::from_secs(5),
        read_native_frame(&mut c_stdout, DEFAULT_MAX_NATIVE_FRAME_BYTES),
    )
    .await??
    .ok_or("EOF waiting for REGISTER_ACK")?;
    let ack: DaemonToExtMessage = serde_json::from_slice(&ack_bytes)?;
    let rtt_ms = started.elapsed().as_millis();

    let hb = serde_json::to_vec(&ExtToDaemonMessage::Heartbeat {
        slot_id: "slot_worker_01".into(),
        state: SlotState::Idle,
        tab_id: Some(1),
        active_job_id: None,
        heap_mb: Some(42.0),
    })?;
    write_native_frame(&mut c_stdin, &hb).await?;
    tokio::time::sleep(tokio::time::Duration::from_millis(50)).await;
    drop(c_stdin);
    let _ = child.wait().await;

    // Check B: Simulate Chrome launching host from a neutral CWD WITHOUT BLINDBOX_WORKSPACE
    let neutral_cwd = std::env::temp_dir();
    let mut chrome_sim = Command::new(&exe)
        .arg("chrome-extension://doctorprobeid/")
        .env_remove("BLINDBOX_WORKSPACE")
        .current_dir(&neutral_cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    drop(chrome_sim.stdin.take());
    let sim_out = chrome_sim.wait_with_output().await?;

    let _ = std::fs::remove_dir_all(&tmp);

    let report = json!({
        "probe": "framing",
        "with_workspace_env": {
            "ok": true,
            "register_ack": ack,
            "round_trip_ms": rtt_ms,
        },
        "chrome_launch_without_workspace_env": {
            "cwd": neutral_cwd,
            "exit_code": sim_out.status.code(),
            "stderr": String::from_utf8_lossy(&sim_out.stderr).trim(),
        }
    });
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

fn probe_virtual_desktop(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let mut pid: Option<u32> = None;
    for i in 0..args.len() {
        if args[i] == "--pid" {
            if let Some(val) = args.get(i + 1) {
                pid = val.parse::<u32>().ok();
            }
        }
    }

    let target_pid = pid.unwrap_or_else(find_any_visible_window_pid);
    let report = VirtualDesktopManager::probe_process_windows(target_pid, 1);
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

fn find_any_visible_window_pid() -> u32 {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM, TRUE};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            EnumWindows, GetWindowTextLengthW, GetWindowThreadProcessId, IsWindowVisible,
        };

        struct Search {
            self_pid: u32,
            found_pid: u32,
        }
        unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let s = &mut *(lparam as *mut Search);
            if IsWindowVisible(hwnd) != 0 && GetWindowTextLengthW(hwnd) > 0 {
                let mut pid: u32 = 0;
                GetWindowThreadProcessId(hwnd, &mut pid);
                if pid != 0 && pid != s.self_pid {
                    s.found_pid = pid;
                    return 0;
                }
            }
            TRUE
        }
        let mut s = Search {
            self_pid: std::process::id(),
            found_pid: std::process::id(),
        };
        unsafe {
            EnumWindows(Some(cb), &mut s as *mut Search as LPARAM);
        }
        s.found_pid
    }
    #[cfg(not(windows))]
    {
        std::process::id()
    }
}

async fn mcp_stdio_call(
    stdin: &mut tokio::process::ChildStdin,
    stdout: &mut BufReader<tokio::process::ChildStdout>,
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value, Box<dyn std::error::Error>> {
    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params
    });
    let mut bytes = serde_json::to_vec(&req)?;
    bytes.push(b'\n');
    stdin.write_all(&bytes).await?;
    stdin.flush().await?;

    let mut line = String::new();
    let n = stdout.read_line(&mut line).await?;
    if n == 0 {
        return Err("EOF reading MCP response".into());
    }
    Ok(serde_json::from_str(&line)?)
}

fn setup_probe_workspace(dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir.join("config"))?;
    std::fs::create_dir_all(dir.join("src"))?;
    std::fs::write(
        dir.join("config/system.toml"),
        "master_switch = true\narchitect_mode = \"ide_led\"\nstorage_mode = \"local_direct\"\n",
    )?;
    std::fs::write(
        dir.join("config/slots.toml"),
        "[[slots]]\nslot_id = \"slot_worker_01\"\nprofile_directory = \"Profile 1\"\nrole = \"coder\"\npriority = 10\nenabled = true\n",
    )?;
    std::fs::write(dir.join("src/probe.rs"), b"pub fn probe() -> i32 { 42 }\n")?;
    Ok(())
}

async fn probe_mcp() -> Result<(), Box<dyn std::error::Error>> {
    let exe = std::env::current_exe()?;
    let tmp = std::env::temp_dir().join(format!("bbx_doctor_mcp_{}", std::process::id()));
    setup_probe_workspace(&tmp)?;

    // 1. Clean lifecycle probe over real stdio
    let mut child = Command::new(&exe)
        .arg("mcp")
        .env("BLINDBOX_WORKSPACE", &tmp)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    let caps = mcp_stdio_call(
        &mut stdin,
        &mut stdout,
        1,
        "tools/call",
        json!({ "name": "list_capabilities", "arguments": {} }),
    )
    .await?;
    let disp = mcp_stdio_call(
        &mut stdin,
        &mut stdout,
        2,
        "tools/call",
        json!({
            "name": "dispatch_blindbox",
            "arguments": {
                "tasks": [{
                    "role": "coder",
                    "instruction": "Live MCP probe",
                    "read_files": [],
                    "write_files": ["src/probe.rs"]
                }]
            }
        }),
    )
    .await?;
    let job_id = disp["result"]["structuredContent"]["jobs"][0]["job_id"]
        .as_str()
        .unwrap()
        .to_string();
    let awaited = mcp_stdio_call(
        &mut stdin,
        &mut stdout,
        3,
        "tools/call",
        json!({ "name": "await_blindbox", "arguments": { "job_ids": [&job_id], "mode": "all", "timeout_sec": 1 } }),
    )
    .await?;
    let summary = mcp_stdio_call(
        &mut stdin,
        &mut stdout,
        4,
        "tools/call",
        json!({ "name": "read_summary", "arguments": { "job_id": &job_id } }),
    )
    .await?;
    let cancel = mcp_stdio_call(
        &mut stdin,
        &mut stdout,
        5,
        "tools/call",
        json!({ "name": "cancel_job", "arguments": { "job_ids": [&job_id] } }),
    )
    .await?;
    let release = mcp_stdio_call(
        &mut stdin,
        &mut stdout,
        6,
        "tools/call",
        json!({ "name": "release_lock", "arguments": { "job_ids": [&job_id] } }),
    )
    .await?;

    drop(stdin);
    let exit1 = child.wait().await?;
    let locks_after_clean = std::fs::read_to_string(tmp.join(".blindbox/locks/locks.json"))?;

    // 2. Abrupt disconnect / restart lock-leak probe
    let mut child2 = Command::new(&exe)
        .arg("mcp")
        .env("BLINDBOX_WORKSPACE", &tmp)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin2 = child2.stdin.take().unwrap();
    let mut stdout2 = BufReader::new(child2.stdout.take().unwrap());
    let disp2 = mcp_stdio_call(
        &mut stdin2,
        &mut stdout2,
        1,
        "tools/call",
        json!({
            "name": "dispatch_blindbox",
            "arguments": {
                "tasks": [{
                    "role": "coder",
                    "instruction": "Simulate IDE crash before release_lock",
                    "read_files": [],
                    "write_files": ["src/probe.rs"]
                }]
            }
        }),
    )
    .await?;
    let leaked_job_id = disp2["result"]["structuredContent"]["jobs"][0]["job_id"]
        .as_str()
        .unwrap()
        .to_string();
    drop(stdin2); // Abrupt EOF without release_lock/cancel_job
    let _ = child2.wait().await?;

    // Restart MCP and try to use src/probe.rs OR release_lock(leaked_job_id)
    let mut child3 = Command::new(&exe)
        .arg("mcp")
        .env("BLINDBOX_WORKSPACE", &tmp)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin3 = child3.stdin.take().unwrap();
    let mut stdout3 = BufReader::new(child3.stdout.take().unwrap());
    let disp_after_restart = mcp_stdio_call(
        &mut stdin3,
        &mut stdout3,
        1,
        "tools/call",
        json!({
            "name": "dispatch_blindbox",
            "arguments": {
                "tasks": [{
                    "role": "coder",
                    "instruction": "Try touching locked file after restart",
                    "read_files": [],
                    "write_files": ["src/probe.rs"]
                }]
            }
        }),
    )
    .await?;
    let release_after_restart = mcp_stdio_call(
        &mut stdin3,
        &mut stdout3,
        2,
        "tools/call",
        json!({ "name": "release_lock", "arguments": { "job_ids": [&leaked_job_id] } }),
    )
    .await?;
    drop(stdin3);
    let _ = child3.wait().await?;

    let persisted_locks: Value = serde_json::from_str(&std::fs::read_to_string(
        tmp.join(".blindbox/locks/locks.json"),
    )?)?;
    let _ = std::fs::remove_dir_all(&tmp);

    let report = json!({
        "probe": "mcp-probe",
        "clean_lifecycle": {
            "exit_code": exit1.code(),
            "capabilities": caps["result"]["structuredContent"],
            "dispatched": disp["result"]["structuredContent"],
            "awaited_pending": awaited["result"]["structuredContent"]["pending"],
            "summary": summary["result"]["structuredContent"],
            "cancelled": cancel["result"]["structuredContent"],
            "released": release["result"]["structuredContent"],
            "locks_json_after_clean_exit": serde_json::from_str::<Value>(&locks_after_clean)?,
        },
        "abrupt_restart_lock_leak_probe": {
            "leaked_job_id": leaked_job_id,
            "new_job_after_restart": disp_after_restart["result"]["structuredContent"],
            "release_old_job_after_restart": release_after_restart["result"],
            "persisted_locks_still_held": persisted_locks,
        }
    });
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

fn probe_logs(args: &[String], default_workspace: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let mut ws = PathBuf::from(default_workspace);
    for i in 0..args.len() {
        if args[i] == "--workspace" {
            if let Some(val) = args.get(i + 1) {
                ws = PathBuf::from(val);
            }
        }
    }
    let log_path = ws.join(".blindbox").join("logs").join("daemon.jsonl");
    if !log_path.exists() {
        let report = json!({
            "probe": "check-logs",
            "log_path": log_path,
            "exists": false,
            "register_slot_events": 0,
            "heartbeat_events": 0,
            "slot_alert_events": 0,
        });
        println!("{}", serde_json::to_string_pretty(&report)?);
        return Ok(());
    }
    let content = std::fs::read_to_string(&log_path)?;
    let mut registers = 0usize;
    let mut alerts = 0usize;
    let mut lines = 0usize;
    for line in content.lines() {
        if line.trim().is_empty() {
            continue;
        }
        lines += 1;
        if line.contains("registered worker slot via Native Messaging") {
            registers += 1;
        }
        if line.contains("SLOT_ALERT") || line.contains("quarantined") {
            alerts += 1;
        }
    }
    let report = json!({
        "probe": "check-logs",
        "log_path": log_path,
        "exists": true,
        "total_lines": lines,
        "register_slot_events": registers,
        "slot_alert_events": alerts,
    });
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}
