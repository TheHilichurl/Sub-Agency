use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

const OCR_IDLE_TTL_SECS: u64 = 180;
const OCR_CALL_TIMEOUT_SECS: u64 = 45;

#[derive(Debug, Clone, Default, Serialize)]
pub struct OcrRequest {
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub find: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub out_image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_conf: Option<f32>,
}

struct OcrWorker {
    child: Child,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    exe_path: PathBuf,
    last_used: Instant,
    completed_ok: bool,
}

pub struct OrbitOcrManager {
    worker: Mutex<Option<OcrWorker>>,
    unsupported_reason: std::sync::Mutex<Option<String>>,
    reaper_running: std::sync::atomic::AtomicBool,
}

static GLOBAL_OCR: OnceLock<Arc<OrbitOcrManager>> = OnceLock::new();

pub fn global_ocr_manager() -> &'static Arc<OrbitOcrManager> {
    GLOBAL_OCR.get_or_init(|| {
        Arc::new(OrbitOcrManager {
            worker: Mutex::new(None),
            unsupported_reason: std::sync::Mutex::new(None),
            reaper_running: std::sync::atomic::AtomicBool::new(false),
        })
    })
}

pub fn strip_win_extended_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    raw.strip_prefix(r"\\?\")
        .unwrap_or(raw.as_ref())
        .to_string()
}

pub fn find_ocr_exe_near_exe(exe_path: &Path) -> Option<PathBuf> {
    let exe_dir = exe_path.parent()?;
    for rel in ["ocr\\OrbitOCR.exe", "OCR\\OrbitOCR.exe", "OrbitOCR.exe"] {
        let p = exe_dir.join(rel);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(parent_dir) = exe_dir.parent() {
        for rel in ["OCR\\OrbitOCR.exe", "ocr\\OrbitOCR.exe"] {
            let p = parent_dir.join(rel);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

pub fn resolve_orbit_ocr_exe(workspace_root: Option<&Path>) -> Option<PathBuf> {
    if let Some(exe_env) = std::env::var_os("ORBIT_OCR_EXE") {
        let p = PathBuf::from(exe_env);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(dir_env) = std::env::var_os("ORBIT_OCR_DIR") {
        let base = PathBuf::from(dir_env);
        for sub in ["OrbitOCR.exe", "ocr\\OrbitOCR.exe"] {
            let p = base.join(sub);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Ok(cur_exe) = std::env::current_exe() {
        if let Some(found) = find_ocr_exe_near_exe(&cur_exe) {
            return Some(found);
        }
    }
    if let Some(ws) = workspace_root {
        for rel in ["OCR\\OrbitOCR.exe", "ocr\\OrbitOCR.exe"] {
            let p = ws.join(rel);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(saved_root) = crate::bootstrap::read_saved_install_root() {
            for rel in ["ocr\\OrbitOCR.exe", "OCR\\OrbitOCR.exe"] {
                let p = saved_root.join(rel);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
        for p_str in [
            r"C:\OrbitAgents\ocr\OrbitOCR.exe",
            r"C:\SubAgentsBridge\ocr\OrbitOCR.exe",
            r"C:\Program Files\OrbitAgents\ocr\OrbitOCR.exe",
        ] {
            let p = PathBuf::from(p_str);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

pub fn is_ocr_available(workspace_root: Option<&Path>) -> bool {
    let mgr = global_ocr_manager();
    if mgr
        .unsupported_reason
        .lock()
        .map(|g| g.is_some())
        .unwrap_or(false)
    {
        return false;
    }
    resolve_orbit_ocr_exe(workspace_root).is_some()
}

pub fn ocr_engine_label(workspace_root: Option<&Path>) -> Option<String> {
    if is_ocr_available(workspace_root) {
        Some("OrbitOCR 1.0.0 (PP-OCRv6 + ZaloRec CPU AVX2)".to_string())
    } else {
        None
    }
}

fn spawn_worker(exe_path: &Path) -> Result<OcrWorker, String> {
    let exe_dir = exe_path
        .parent()
        .ok_or_else(|| "OrbitOCR.exe missing parent directory".to_string())?;
    let clean_dir = strip_win_extended_prefix(exe_dir);
    let clean_exe = strip_win_extended_prefix(exe_path);

    let mut cmd = Command::new(&clean_exe);
    cmd.arg("--serve")
        .current_dir(&clean_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn OrbitOCR worker: {e}"))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "OrbitOCR stdin unavailable".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "OrbitOCR stdout unavailable".to_string())?;

    Ok(OcrWorker {
        child,
        stdin,
        lines: BufReader::new(stdout).lines(),
        exe_path: exe_path.to_path_buf(),
        last_used: Instant::now(),
        completed_ok: false,
    })
}

fn ensure_idle_reaper_started(mgr: &Arc<OrbitOcrManager>) {
    use std::sync::atomic::Ordering;
    if mgr
        .reaper_running
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    let mgr_bg = Arc::clone(mgr);
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                let mut guard = mgr_bg.worker.lock().await;
                let should_drop = guard
                    .as_ref()
                    .map(|w| w.last_used.elapsed() >= Duration::from_secs(OCR_IDLE_TTL_SECS))
                    .unwrap_or(false);
                if should_drop {
                    if let Some(mut w) = guard.take() {
                        let _ = w.child.kill().await;
                        tracing::info!("stopped idle OrbitOCR --serve worker to reclaim RAM");
                    }
                }
                if guard.is_none() {
                    mgr_bg.reaper_running.store(false, Ordering::Release);
                    break;
                }
            }
        });
    } else {
        mgr.reaper_running.store(false, Ordering::Release);
    }
}

fn classify_illegal_instruction(code: Option<i32>) -> bool {
    matches!(code, Some(-1073741795)) // 0xC000001D STATUS_ILLEGAL_INSTRUCTION (e.g. non-AVX2 CPU)
}

impl OrbitOcrManager {
    pub async fn call(
        self: &Arc<Self>,
        workspace_root: Option<&Path>,
        req: &OcrRequest,
    ) -> Result<Value, String> {
        if let Ok(guard) = self.unsupported_reason.lock() {
            if let Some(reason) = guard.as_ref() {
                return Err(reason.clone());
            }
        }
        let exe_path = resolve_orbit_ocr_exe(workspace_root)
            .ok_or_else(|| "OrbitOCR.exe not found in local ocr directory".to_string())?;
        let payload =
            serde_json::to_string(req).map_err(|e| format!("serialize OCR request failed: {e}"))?;

        let mut last_err = String::new();
        for attempt in 0..2 {
            let mut guard = self.worker.lock().await;
            if let Some(existing) = guard.as_mut() {
                if existing.exe_path != exe_path || matches!(existing.child.try_wait(), Ok(Some(_)))
                {
                    if let Some(mut stale) = guard.take() {
                        let _ = stale.child.kill().await;
                    }
                }
            }
            if guard.is_none() {
                match spawn_worker(&exe_path) {
                    Ok(w) => {
                        *guard = Some(w);
                        ensure_idle_reaper_started(self);
                    }
                    Err(e) => return Err(e),
                }
            }

            let worker = guard.as_mut().unwrap();
            let line_bytes = format!("{payload}\n");
            let write_res = worker.stdin.write_all(line_bytes.as_bytes()).await;
            let flush_res = if write_res.is_ok() {
                worker.stdin.flush().await
            } else {
                write_res
            };
            if let Err(e) = flush_res {
                last_err = format!("OrbitOCR write failed: {e}");
                if let Some(mut broken) = guard.take() {
                    if let Ok(Some(st)) = broken.child.try_wait() {
                        if !broken.completed_ok && classify_illegal_instruction(st.code()) {
                            let msg = "OrbitOCR requires AVX2 CPU support on this host (falling back to PowerShell capture)".to_string();
                            if let Ok(mut u) = self.unsupported_reason.lock() {
                                *u = Some(msg.clone());
                            }
                            let _ = broken.child.kill().await;
                            return Err(msg);
                        }
                    }
                    let _ = broken.child.kill().await;
                }
                if attempt == 0 {
                    continue;
                }
                return Err(last_err);
            }

            let read_res = tokio::time::timeout(
                Duration::from_secs(OCR_CALL_TIMEOUT_SECS),
                worker.lines.next_line(),
            )
            .await;
            match read_res {
                Ok(Ok(Some(line))) => {
                    worker.last_used = Instant::now();
                    worker.completed_ok = true;
                    return serde_json::from_str::<Value>(&line)
                        .map_err(|e| format!("invalid OrbitOCR JSON response: {e}"));
                }
                Ok(Ok(None)) => {
                    let was_cold = !worker.completed_ok;
                    let exit_code = worker
                        .child
                        .try_wait()
                        .ok()
                        .flatten()
                        .and_then(|s| s.code());
                    if let Some(mut exited) = guard.take() {
                        let _ = exited.child.kill().await;
                    }
                    if was_cold && classify_illegal_instruction(exit_code) {
                        let msg = "OrbitOCR requires AVX2 CPU support on this host (falling back to PowerShell capture)".to_string();
                        if let Ok(mut u) = self.unsupported_reason.lock() {
                            *u = Some(msg.clone());
                        }
                        return Err(msg);
                    }
                    last_err = match exit_code {
                        Some(code) => format!("OrbitOCR exited unexpectedly (code {code})"),
                        None => "OrbitOCR closed stdout unexpectedly".to_string(),
                    };
                    if attempt == 0 {
                        continue;
                    }
                }
                Ok(Err(e)) => {
                    last_err = format!("OrbitOCR stdout read failed: {e}");
                    if let Some(mut broken) = guard.take() {
                        let _ = broken.child.kill().await;
                    }
                    if attempt == 0 {
                        continue;
                    }
                }
                Err(_) => {
                    last_err = format!("OrbitOCR timed out after {OCR_CALL_TIMEOUT_SECS}s");
                    if let Some(mut hung) = guard.take() {
                        let _ = hung.child.kill().await;
                    }
                    return Err(last_err);
                }
            }
        }
        Err(last_err)
    }

    pub async fn shutdown(&self) -> bool {
        let mut guard = self.worker.lock().await;
        if let Some(mut w) = guard.take() {
            let _ = w.child.kill().await;
            true
        } else {
            false
        }
    }
}

pub async fn call_ocr(workspace_root: Option<&Path>, req: &OcrRequest) -> Result<Value, String> {
    global_ocr_manager().call(workspace_root, req).await
}

pub async fn shutdown_global_ocr() -> bool {
    global_ocr_manager().shutdown().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn write_test_bmp_24(path: &Path, width: u32, height: u32) {
        let row_stride = (width * 3).div_ceil(4) * 4;
        let pixel_bytes = row_stride * height;
        let file_size = 54 + pixel_bytes;
        let mut buf = vec![0u8; file_size as usize];
        buf[0..2].copy_from_slice(b"BM");
        buf[2..6].copy_from_slice(&file_size.to_le_bytes());
        buf[10..14].copy_from_slice(&54u32.to_le_bytes());
        buf[14..18].copy_from_slice(&40u32.to_le_bytes());
        buf[18..22].copy_from_slice(&width.to_le_bytes());
        buf[22..26].copy_from_slice(&height.to_le_bytes());
        buf[26..28].copy_from_slice(&1u16.to_le_bytes());
        buf[28..30].copy_from_slice(&24u16.to_le_bytes());
        buf[34..38].copy_from_slice(&pixel_bytes.to_le_bytes());
        // Light gray background with darker contrast rectangle inside
        for y in 0..height {
            for x in 0..width {
                let off = (54 + y * row_stride + x * 3) as usize;
                let v = if (20..80).contains(&x) && (12..36).contains(&y) {
                    20u8
                } else {
                    235u8
                };
                buf[off] = v;
                buf[off + 1] = v;
                buf[off + 2] = v;
            }
        }
        std::fs::write(path, buf).unwrap();
    }

    #[test]
    fn resolves_local_ocr_binary_and_strips_extended_prefix() {
        let p = Path::new(r"\\?\C:\SubAgentsBridge\ocr\OrbitOCR.exe");
        assert_eq!(
            strip_win_extended_prefix(p),
            r"C:\SubAgentsBridge\ocr\OrbitOCR.exe"
        );

        let dir = TempDir::new().unwrap();
        let ocr_dir = dir.path().join("OCR");
        std::fs::create_dir_all(&ocr_dir).unwrap();
        let fake_exe = ocr_dir.join("OrbitOCR.exe");
        std::fs::write(&fake_exe, b"MZ").unwrap();
        let resolved = resolve_orbit_ocr_exe(Some(dir.path()));
        // Either resolved via ORBIT_OCR_* / exe_dir if present globally, or workspace OCR
        assert!(resolved.is_some());

        // Verify sibling <repo>/dist/OrbitAgents.exe -> <repo>/OCR/OrbitOCR.exe resolution
        let dist_dir = dir.path().join("dist");
        std::fs::create_dir_all(&dist_dir).unwrap();
        let fake_app = dist_dir.join("OrbitAgents_v2.4.0.exe");
        std::fs::write(&fake_app, b"MZ").unwrap();
        assert_eq!(find_ocr_exe_near_exe(&fake_app).as_deref(), Some(fake_exe.as_path()));
    }

    #[tokio::test]
    async fn live_orbit_ocr_serve_and_shutdown_when_installed() {
        let ws_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .to_path_buf();
        let Some(exe) = resolve_orbit_ocr_exe(Some(&ws_root)) else {
            // Gracefully skip on machines without local OCR sidecar folder.
            return;
        };
        let mgr = Arc::new(OrbitOcrManager {
            worker: Mutex::new(None),
            unsupported_reason: std::sync::Mutex::new(None),
            reaper_running: std::sync::atomic::AtomicBool::new(false),
        });
        let tmp = TempDir::new().unwrap();
        let bmp_path = tmp.path().join("sample.bmp");
        write_test_bmp_24(&bmp_path, 160, 64);

        let req = OcrRequest {
            mode: "ocr".to_string(),
            image: Some(strip_win_extended_prefix(&bmp_path)),
            lang: Some("vie+eng".to_string()),
            format: Some("blocks".to_string()),
            find: Some("hello".to_string()),
            ..Default::default()
        };
        let resp = mgr.call(Some(&ws_root), &req).await.expect("OrbitOCR --serve call should succeed");
        assert_eq!(resp.get("ok").and_then(|v| v.as_bool()), Some(true), "resp={resp} exe={exe:?}");
        assert!(
            resp.get("engine")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .starts_with("OrbitOCR"),
            "unexpected engine: {resp}"
        );
        assert!(mgr.shutdown().await, "expected live worker shutdown to return true");
        assert!(!mgr.shutdown().await, "second shutdown should be no-op");
    }
}
