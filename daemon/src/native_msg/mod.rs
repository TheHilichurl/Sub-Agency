pub mod framing;
pub mod protocol;

use crate::broker::models::SlotState;
use crate::broker::{BoxFuture, Broker, DispatchPayload, RecycleMode, WorkerTransport};
use crate::native_msg::framing::{
    read_native_frame, write_native_frame, DEFAULT_MAX_NATIVE_FRAME_BYTES,
};
use crate::native_msg::protocol::{ContextFilePayload, DaemonToExtMessage, ExtToDaemonMessage};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::io::{AsyncRead, AsyncWrite, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Mutex, RwLock};

pub const PINNED_EXTENSION_ID: &str = "bbedopggmiinphanmhaojfgjkchhpjbn";
pub const DEFAULT_NATIVE_PIPE_NAME: &str = r"\\.\pipe\blindbox_bridge_native";
const MAX_OUTBOUND_FRAME_BYTES: usize = 600_000;
const OUTBOUND_CHUNK_B64_SIZE: usize = 450_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IpcConnectionInfo {
    pub addr: String,
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeHostManifest {
    pub name: String,
    pub description: String,
    pub path: String,
    #[serde(rename = "type")]
    pub host_type: String,
    pub allowed_origins: Vec<String>,
}

pub struct NativeMessagingMultiplexer {
    broker: StdMutex<Option<Arc<Broker>>>,
    next_conn_id: std::sync::atomic::AtomicU64,
    connections: Arc<RwLock<HashMap<String, (u64, mpsc::UnboundedSender<DaemonToExtMessage>)>>>,
    chunk_buffers: Arc<Mutex<HashMap<String, ChunkAssembly>>>,
    ipc_info: StdMutex<Option<IpcConnectionInfo>>,
    ext_dir: StdMutex<Option<PathBuf>>,
}

struct ChunkAssembly {
    slot_id: String,
    total_chunks: usize,
    parts: HashMap<usize, String>,
    summary_text: Option<String>,
    checksum_sha256: Option<String>,
    result_kind: Option<String>,
    executed_provider: Option<String>,
    executed_model: Option<String>,
    executed_lane: Option<String>,
    updated_at: std::time::Instant,
}

impl NativeMessagingMultiplexer {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            broker: StdMutex::new(None),
            next_conn_id: std::sync::atomic::AtomicU64::new(1),
            connections: Arc::new(RwLock::new(HashMap::new())),
            chunk_buffers: Arc::new(Mutex::new(HashMap::new())),
            ipc_info: StdMutex::new(None),
            ext_dir: StdMutex::new(None),
        })
    }

    /// Configures the installed unpacked extension directory so the daemon can compare
    /// connected extensions' compiled `bundle_nonce` and `extension_version` against disk.
    /// Left unset in unit/integration tests so tests never read host `C:\SubAgentsBridge`.
    pub fn set_extension_dir(&self, dir: PathBuf) {
        *self.ext_dir.lock().expect("ext_dir lock poisoned") = Some(dir);
    }

    pub fn attach_broker(&self, broker: Arc<Broker>) {
        *self.broker.lock().expect("broker lock poisoned") = Some(broker);
    }

    fn broker(&self) -> Option<Arc<Broker>> {
        self.broker.lock().expect("broker lock poisoned").clone()
    }

    pub fn ipc_info(&self) -> Option<IpcConnectionInfo> {
        self.ipc_info.lock().expect("ipc lock poisoned").clone()
    }

    pub async fn start_ipc_server(
        self: &Arc<Self>,
        port: u16,
        ipc_file_path: Option<&Path>,
    ) -> std::io::Result<IpcConnectionInfo> {
        let listener = TcpListener::bind(("127.0.0.1", port)).await?;
        let local_addr: SocketAddr = listener.local_addr()?;
        let token_bytes: [u8; 16] = rand::thread_rng().gen();
        let token = hex::encode(token_bytes);
        let info = IpcConnectionInfo {
            addr: local_addr.to_string(),
            token: token.clone(),
        };
        *self.ipc_info.lock().expect("ipc lock poisoned") = Some(info.clone());

        if let Some(path) = ipc_file_path {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let tmp = path.with_extension("json.tmp");
            std::fs::write(&tmp, serde_json::to_vec_pretty(&info)?)?;
            std::fs::rename(tmp, path)?;
        }

        let mux = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((stream, _peer)) => {
                        let m = Arc::clone(&mux);
                        let tok = token.clone();
                        tokio::spawn(async move {
                            let (r, w) = stream.into_split();
                            if let Err(err) = m.handle_stream_connection(r, w, Some(&tok)).await {
                                tracing::debug!(error = %err, "native messaging IPC connection closed");
                            }
                        });
                    }
                    Err(err) => {
                        tracing::error!(error = %err, "IPC listener accept failed");
                        break;
                    }
                }
            }
        });

        Ok(info)
    }

    #[cfg(windows)]
    pub fn start_named_pipe_server(self: &Arc<Self>, pipe_name: &str) -> std::io::Result<()> {
        use tokio::net::windows::named_pipe::ServerOptions;
        let first_server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(pipe_name)?;
        let mux = Arc::clone(self);
        let pipe = pipe_name.to_string();

        tokio::spawn(async move {
            let mut server = first_server;
            loop {
                if let Err(err) = server.connect().await {
                    tracing::error!(error = %err, pipe = %pipe, "native named pipe connect failed");
                    break;
                }
                let connected = server;
                match ServerOptions::new().create(&pipe) {
                    Ok(next) => server = next,
                    Err(err) => {
                        tracing::error!(error = %err, pipe = %pipe, "failed to create next native pipe instance");
                        break;
                    }
                }
                let m = Arc::clone(&mux);
                tokio::spawn(async move {
                    let (r, w) = tokio::io::split(connected);
                    if let Err(err) = m.handle_stream_connection(r, w, None).await {
                        tracing::debug!(error = %err, "native named pipe connection closed");
                    }
                });
            }
        });
        Ok(())
    }

    pub async fn broadcast_asset_diet(&self, enabled: bool) {
        let guard = self.connections.read().await;
        for (_, tx) in guard.values() {
            let _ = tx.send(DaemonToExtMessage::SetAssetDiet { enabled });
        }
    }

    async fn handle_stream_connection<R, W>(
        self: &Arc<Self>,
        read_half: R,
        mut write_half: W,
        expected_token: Option<&str>,
    ) -> Result<(), String>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let mut reader = BufReader::new(read_half);

        let first_bytes = read_native_frame(&mut reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
            .await
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "EOF before AUTH/REGISTER_SLOT".to_string())?;

        let first_msg: ExtToDaemonMessage =
            serde_json::from_slice(&first_bytes).map_err(|e| e.to_string())?;

        let (tx, mut rx) = mpsc::unbounded_channel::<DaemonToExtMessage>();
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = rx.recv().await {
                let bytes = match serde_json::to_vec(&msg) {
                    Ok(b) => b,
                    Err(_) => continue,
                };
                if write_native_frame(&mut write_half, &bytes).await.is_err() {
                    break;
                }
            }
        });

        let conn_id = self
            .next_conn_id
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut bound_slot_id: Option<String> = None;
        let mut reload_requested = false;

        match (first_msg, expected_token) {
            (ExtToDaemonMessage::Auth { token }, Some(exp)) => {
                if token != exp {
                    let _ = tx.send(DaemonToExtMessage::AuthAck { ok: false });
                    writer_task.abort();
                    return Err("invalid IPC auth token".into());
                }
                let _ = tx.send(DaemonToExtMessage::AuthAck { ok: true });
            }
            (ExtToDaemonMessage::Auth { .. }, None) => {
                let _ = tx.send(DaemonToExtMessage::AuthAck { ok: true });
            }
            (other, Some(exp)) if !exp.is_empty() => {
                let _ = tx.send(DaemonToExtMessage::Error {
                    message: "AUTH frame required".into(),
                });
                writer_task.abort();
                let _ = other;
                return Err("missing AUTH frame".into());
            }
            (other, _) => {
                self.process_ext_message(other, &tx, conn_id, &mut bound_slot_id, &mut reload_requested)
                    .await?;
            }
        }

        loop {
            match read_native_frame(&mut reader, DEFAULT_MAX_NATIVE_FRAME_BYTES).await {
                Ok(Some(bytes)) => {
                    let msg: ExtToDaemonMessage = match serde_json::from_slice(&bytes) {
                        Ok(m) => m,
                        Err(err) => {
                            tracing::warn!(error = %err, "invalid native message JSON from extension");
                            let _ = tx.send(DaemonToExtMessage::Error {
                                message: format!("invalid message JSON: {err}"),
                            });
                            continue;
                        }
                    };
                    if let Err(err) = self
                        .process_ext_message(msg, &tx, conn_id, &mut bound_slot_id, &mut reload_requested)
                        .await
                    {
                        tracing::warn!(error = %err, "native process_ext_message failed");
                        let _ = tx.send(DaemonToExtMessage::Error { message: err });
                    }
                }
                Ok(None) => break,
                Err(err) => {
                    tracing::warn!(error = %err, "native frame read error");
                    break;
                }
            }
        }

        // Cleanup on disconnect — ONLY remove/disconnect if this connection is still the active
        // port for `slot_id` and was NOT intentionally closed by a live extension reload!
        if let Some(slot_id) = bound_slot_id {
            let removed_current = {
                let mut map = self.connections.write().await;
                if map.get(&slot_id).map(|(id, _)| *id) == Some(conn_id) {
                    map.remove(&slot_id);
                    true
                } else {
                    false
                }
            };
            if removed_current && !reload_requested {
                {
                    let mut cbuf = self.chunk_buffers.lock().await;
                    cbuf.retain(|_, v| v.slot_id != slot_id);
                }
                if let Some(broker) = self.broker() {
                    let _ = broker.handle_slot_disconnected(&slot_id).await;
                }
            }
        }
        writer_task.abort();
        Ok(())
    }

    async fn process_ext_message(
        self: &Arc<Self>,
        msg: ExtToDaemonMessage,
        tx: &mpsc::UnboundedSender<DaemonToExtMessage>,
        conn_id: u64,
        bound_slot_id: &mut Option<String>,
        reload_requested: &mut bool,
    ) -> Result<(), String> {
        let broker = self
            .broker()
            .ok_or_else(|| "broker not attached to multiplexer".to_string())?;

        match msg {
            ExtToDaemonMessage::Auth { .. } => Ok(()),
            ExtToDaemonMessage::RegisterSlot {
                profile_dir,
                extension_version,
                browser_pid,
                initial_state,
                bundle_nonce,
            } => {
                let state = initial_state.unwrap_or(SlotState::Idle);
                let runtime = broker
                    .register_slot_by_profile_deferred(&profile_dir, Some(browser_pid), state)
                    .await
                    .map_err(|e| e.to_string())?;

                *bound_slot_id = Some(runtime.slot_id.clone());
                self.connections
                    .write()
                    .await
                    .insert(runtime.slot_id.clone(), (conn_id, tx.clone()));

                let sys = broker.config_manager().get().system;
                let slot_model = Some(sys.effective_model_for_slot(&runtime.slot_id));
                let daemon_ver = env!("CARGO_PKG_VERSION");
                let configured_ext_dir = self
                    .ext_dir
                    .lock()
                    .ok()
                    .and_then(|g| g.clone());
                let needs_ext_reload = if let Some(ext_dir) = configured_ext_dir {
                    let disk_ext_matches_daemon = std::fs::read_to_string(ext_dir.join("manifest.json"))
                        .ok()
                        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                        .and_then(|v| v.get("version").and_then(|x| x.as_str()).map(|s| s == daemon_ver))
                        .unwrap_or(false);
                    let disk_reload_nonce = std::fs::read_to_string(ext_dir.join(".reload_nonce"))
                        .ok()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    let already_matches_bundle = disk_reload_nonce
                        .as_deref()
                        .map(|n| bundle_nonce.as_deref().map(str::trim) == Some(n))
                        .unwrap_or(false);
                    let version_mismatched = !extension_version.trim().is_empty()
                        && extension_version.trim() != daemon_ver
                        && disk_ext_matches_daemon;
                    let raw_wants_reload = if already_matches_bundle && !version_mismatched {
                        false
                    } else if disk_reload_nonce.is_some() {
                        !already_matches_bundle || version_mismatched
                    } else {
                        version_mismatched
                    };
                    if raw_wants_reload {
                        // Strict once-per-(slot, daemon_ver, nonce) guard: prevents infinite reload loops
                        // even if Chrome caches an older manifest version string until full browser restart!
                        static RELOADED_NONCES: std::sync::OnceLock<
                            std::sync::Mutex<std::collections::HashSet<String>>,
                        > = std::sync::OnceLock::new();
                        let set = RELOADED_NONCES
                            .get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()));
                        let key = format!(
                            "{}:{}:{}",
                            runtime.slot_id,
                            daemon_ver,
                            disk_reload_nonce.as_deref().unwrap_or("")
                        );
                        let mut g = set.lock().unwrap();
                        if g.contains(&key) {
                            false
                        } else {
                            g.insert(key);
                            true
                        }
                    } else {
                        false
                    }
                } else {
                    false
                };
                let _ = tx.send(DaemonToExtMessage::RegisterAck {
                    slot_id: runtime.slot_id.clone(),
                    role: runtime.role,
                    proxy_url: runtime.proxy_url,
                    target_url: runtime.target_url,
                    heartbeat_interval_sec: sys.heartbeat_interval_sec,
                    asset_diet_enabled: Some(sys.asset_diet_enabled),
                    selected_model: slot_model.clone(),
                    gemini_mode: Some(sys.gemini_session_mode.as_str().to_string()),
                    zero_dom_mode: Some(sys.zero_dom_mode),
                });
                if needs_ext_reload {
                    *reload_requested = true;
                    tracing::info!(
                        slot_id = %runtime.slot_id,
                        ext_version = %extension_version,
                        daemon_version = %daemon_ver,
                        "extension version mismatch with updated disk bundle — requesting live chrome.runtime.reload()"
                    );
                    let _ = tx.send(DaemonToExtMessage::ReloadExtension {
                        slot_id: runtime.slot_id.clone(),
                    });
                    // Do NOT dispatch queued jobs onto this dying pre-reload port; wait for the
                    // freshly reloaded extension to reconnect ~500ms later!
                    return Ok(());
                }
                tracing::info!(
                    slot_id = %runtime.slot_id,
                    profile = %profile_dir,
                    ext_version = %extension_version,
                    pid = browser_pid,
                    selected_model = ?slot_model,
                    "registered worker slot via Native Messaging"
                );
                // Schedule queued jobs ONLY AFTER connection is in self.connections and RegisterAck is queued.
                broker.schedule_ready_jobs().await;
                Ok(())
            }
            ExtToDaemonMessage::Heartbeat {
                slot_id,
                state,
                tab_id,
                active_job_id: _,
                heap_mb,
                quota,
            } => {
                tracing::debug!(
                    slot_id = %slot_id,
                    state = ?state,
                    tab_id = ?tab_id,
                    active_model = ?quota.as_ref().and_then(|q| q.active_model.as_deref()),
                    raw_label = ?quota.as_ref().and_then(|q| q.raw_label.as_deref()),
                    "heartbeat from extension"
                );
                if let Some(raw_lbl) = quota.as_ref().and_then(|q| q.raw_label.as_deref()) {
                    if raw_lbl.starts_with("job_wait(")
                        || raw_lbl.starts_with("[MODEL]")
                        || raw_lbl.starts_with("model_sync:")
                        || raw_lbl.starts_with("sync_err:")
                        || raw_lbl.starts_with("auto_fallback:")
                        || raw_lbl.starts_with("[ZD]")
                    {
                        broker
                            .record_ext_console(&slot_id, "info", "keepalive", raw_lbl)
                            .await;
                    }
                }
                broker
                    .record_heartbeat_with_quota(&slot_id, state, tab_id, heap_mb, quota)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(())
            }
            ExtToDaemonMessage::QuotaUpdate { slot_id, quota } => {
                tracing::info!(
                    slot_id = %slot_id,
                    active_model = ?quota.active_model,
                    raw_label = ?quota.raw_label,
                    source = %quota.source,
                    "received quota/model update from extension"
                );
                broker
                    .record_quota_update(&slot_id, quota)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(())
            }
            ExtToDaemonMessage::JobResult {
                msg_id,
                slot_id,
                job_id,
                status,
                output_path,
                summary_path,
                checksum_sha256,
                error_code,
                artifact_text,
                summary_text,
                result_kind,
                executed_provider,
                executed_model,
                executed_lane,
            } => {
                if let Some(mid) = msg_id {
                    let _ = tx.send(DaemonToExtMessage::MsgAck { msg_id: mid });
                }
                broker
                    .record_executed_provenance(
                        &slot_id,
                        &job_id,
                        executed_provider.as_deref(),
                        executed_model.as_deref(),
                        executed_lane.as_deref(),
                    )
                    .await;
                if status.eq_ignore_ascii_case("error") || error_code.is_some() {
                    let code = error_code.unwrap_or_else(|| "WORKER_ERROR".to_string());
                    let detail = summary_text.as_deref().unwrap_or("");
                    broker
                        .handle_job_result(&slot_id, &job_id, b"", detail, None, Some(&code), None)
                        .await
                        .map_err(|e| e.to_string())?;
                    return Ok(());
                }

                let artifact_bytes = if let Some(text) = artifact_text {
                    text.into_bytes()
                } else if let Some(path) = output_path {
                    std::fs::read(&path).map_err(|e| format!("failed to read output_path '{path}': {e}"))?
                } else {
                    return Err("JOB_RESULT missing both artifact_text and output_path".into());
                };

                let summary = if let Some(s) = summary_text {
                    s
                } else if let Some(path) = summary_path {
                    std::fs::read_to_string(&path)
                        .map_err(|e| format!("failed to read summary_path '{path}': {e}"))?
                } else {
                    String::new()
                };

                broker
                    .handle_job_result(
                        &slot_id,
                        &job_id,
                        &artifact_bytes,
                        &summary,
                        checksum_sha256.as_deref(),
                        None,
                        result_kind.as_deref(),
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(())
            }
            ExtToDaemonMessage::JobResultChunk {
                msg_id,
                slot_id,
                job_id,
                chunk_index,
                total_chunks,
                data_base64,
                summary_text,
                checksum_sha256,
                result_kind,
                executed_provider,
                executed_model,
                executed_lane,
            } => {
                if let Some(mid) = msg_id {
                    let _ = tx.send(DaemonToExtMessage::MsgAck { msg_id: mid });
                }
                let complete = {
                    let mut guard = self.chunk_buffers.lock().await;
                    let now_inst = std::time::Instant::now();
                    guard.retain(|_, v| now_inst.duration_since(v.updated_at).as_secs() < 120);
                    let entry = guard.entry(job_id.clone()).or_insert_with(|| ChunkAssembly {
                        slot_id: slot_id.clone(),
                        total_chunks,
                        parts: HashMap::new(),
                        summary_text: None,
                        checksum_sha256: None,
                        result_kind: None,
                        executed_provider: None,
                        executed_model: None,
                        executed_lane: None,
                        updated_at: now_inst,
                    });
                    entry.updated_at = now_inst;
                    entry.parts.insert(chunk_index, data_base64);
                    if summary_text.is_some() {
                        entry.summary_text = summary_text;
                    }
                    if checksum_sha256.is_some() {
                        entry.checksum_sha256 = checksum_sha256;
                    }
                    if result_kind.is_some() {
                        entry.result_kind = result_kind;
                    }
                    if executed_provider.is_some() {
                        entry.executed_provider = executed_provider;
                    }
                    if executed_model.is_some() {
                        entry.executed_model = executed_model;
                    }
                    if executed_lane.is_some() {
                        entry.executed_lane = executed_lane;
                    }
                    if entry.parts.len() >= entry.total_chunks {
                        guard.remove(&job_id)
                    } else {
                        None
                    }
                };

                if let Some(assembly) = complete {
                    broker
                        .record_executed_provenance(
                            &slot_id,
                            &job_id,
                            assembly.executed_provider.as_deref(),
                            assembly.executed_model.as_deref(),
                            assembly.executed_lane.as_deref(),
                        )
                        .await;
                    let mut combined_b64 = String::new();
                    for idx in 0..assembly.total_chunks {
                        let part = assembly
                            .parts
                            .get(&idx)
                            .ok_or_else(|| format!("missing chunk {idx} for {job_id}"))?;
                        combined_b64.push_str(part);
                    }
                    let artifact_bytes = decode_base64(&combined_b64)?;
                    broker
                        .handle_job_result(
                            &slot_id,
                            &job_id,
                            &artifact_bytes,
                            &assembly.summary_text.unwrap_or_default(),
                            assembly.checksum_sha256.as_deref(),
                            None,
                            assembly.result_kind.as_deref(),
                        )
                        .await
                        .map_err(|e| e.to_string())?;
                }
                Ok(())
            }
            ExtToDaemonMessage::SlotAlert {
                msg_id,
                slot_id,
                job_id,
                reason,
                detail,
            } => {
                if let Some(mid) = msg_id {
                    let _ = tx.send(DaemonToExtMessage::MsgAck { msg_id: mid });
                }
                broker
                    .handle_slot_alert(&slot_id, job_id.as_deref(), &reason, &detail)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(())
            }
            ExtToDaemonMessage::StreamProgress {
                slot_id,
                job_id,
                text_preview,
                delta_offset,
                is_delta,
                thinking_chars,
                total_chars,
                thinking_text,
                thinking_sec,
                status_label,
            } => {
                if let Some(lbl) = status_label.as_deref() {
                    if lbl.starts_with("[ZD]") {
                        broker
                            .record_ext_console(&slot_id, "info", "zero_dom", lbl)
                            .await;
                    }
                }
                broker
                    .handle_stream_progress_delta(
                        &slot_id,
                        &job_id,
                        &text_preview,
                        delta_offset,
                        is_delta.unwrap_or(false),
                        thinking_chars,
                        total_chars,
                        thinking_text.as_deref(),
                        thinking_sec,
                        status_label.as_deref(),
                    )
                    .await;
                Ok(())
            }
        }
    }

    pub async fn request_quota_probe(
        &self,
        slot_id: &str,
        allow_open_tab: bool,
    ) -> Result<(), String> {
        self.send_to_slot(
            slot_id,
            DaemonToExtMessage::ProbeQuota {
                slot_id: slot_id.to_string(),
                allow_open_tab: Some(allow_open_tab),
            },
        )
        .await
    }

    pub async fn request_close_setup_window(&self, slot_id: &str) -> Result<(), String> {
        self.send_to_slot(
            slot_id,
            DaemonToExtMessage::CloseSetupWindow {
                slot_id: slot_id.to_string(),
            },
        )
        .await
    }

    async fn send_to_slot(&self, slot_id: &str, msg: DaemonToExtMessage) -> Result<(), String> {
        let tx = {
            let guard = self.connections.read().await;
            guard.get(slot_id).map(|(_, tx)| tx.clone())
        };
        let Some(sender) = tx else {
            return Err(format!("slot '{slot_id}' has no active Native Messaging connection"));
        };
        sender
            .send(msg)
            .map_err(|_| format!("slot '{slot_id}' channel closed"))
    }
}

impl WorkerTransport for NativeMessagingMultiplexer {
    fn send_wake_tab<'a>(
        &'a self,
        slot_id: &'a str,
        target_url: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        let sid = slot_id.to_string();
        let url = target_url.to_string();
        Box::pin(async move {
            self.send_to_slot(
                &sid,
                DaemonToExtMessage::WakeTab {
                    slot_id: sid.clone(),
                    target_url: url,
                },
            )
            .await
        })
    }

    fn send_dispatch_job<'a>(
        &'a self,
        payload: DispatchPayload,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let instruction_text = std::fs::read_to_string(&payload.instruction_path).ok();
            let mut context_payloads = Vec::with_capacity(payload.context_files.len());
            const MAX_TEXT_INLINE_BYTES: u64 = 128 * 1024; // 128 KB per text file over Native Messaging
            const MAX_BINARY_ATTACH_BYTES: u64 = 50 * 1024 * 1024; // 50 MB binary attachment cap (v1.1.5)
            const TURN1_COMPLETE_BUDGET: usize = 140 * 1024; // 140 KB total Turn-1 complete-file budget
            let mut turn1_complete_used: usize = 0;
            for rel in &payload.context_files {
                let full_path = payload.context_dir.join(rel);
                let Ok(meta) = std::fs::metadata(&full_path) else {
                    continue;
                };
                let file_len = meta.len();
                // Hybrid Document Extraction (Zero-DOM compatible!):
                // Extract text-based PDF/DOCX/XLSX/PPTX/ODT/EPUB/RTF locally in Rust into UTF-8 Markdown
                // BEFORE hitting Chrome — cutting latency 5-10x and avoiding ProcessFile upload failures.
                // Scanned/image-only PDFs automatically fall through to native Chrome binary upload!
                if crate::crud::doc_extract::is_extractable_document(rel) {
                    match crate::crud::doc_extract::extract_document_from_path(
                        &full_path,
                        rel,
                        64 * 1024,
                    ) {
                        crate::crud::doc_extract::DocumentExtraction::ExtractedText {
                            format,
                            markdown,
                            sections,
                        } => {
                            let sec_note = sections
                                .map(|n| format!(", {n} page/section(s)"))
                                .unwrap_or_default();
                            let body = format!(
                                "[LOCALLY EXTRACTED {format} DOCUMENT: {rel}{sec_note} ({:.1} KB)]\n{markdown}",
                                file_len as f64 / 1024.0
                            );
                            context_payloads.push(ContextFilePayload {
                                path: format!("{rel}.extracted.md"),
                                content_base64: encode_base64(body.as_bytes()),
                            });
                            continue;
                        }
                        crate::crud::doc_extract::DocumentExtraction::NeedsVisualUpload { .. }
                        | crate::crud::doc_extract::DocumentExtraction::Unsupported => {}
                    }
                }
                let is_media = is_binary_media_path(rel);
                if !is_media {
                    // v1.1.4 Antigravity-Style Smart Turn-0 File Reading:
                    // - <=16 KB text: full line-numbered [COMPLETE FILE] (eliminates redundant <read_file>).
                    // - >16 KB JSON: compact [JSON SCHEMA MAP] + 20-line preview (~2–4 KB instead of 32 KB raw JSON).
                    // - >16 KB code/text: compact [SMART FILE MANIFEST] with full symbol/section outline + 30-line header.
                    if let Some(smart_preview) =
                        crate::crud::build_smart_turn0_file_preview(&full_path, rel, file_len)
                    {
                        let is_complete = smart_preview.starts_with("/* [COMPLETE FILE:");
                        if !is_complete || turn1_complete_used + smart_preview.len() <= TURN1_COMPLETE_BUDGET {
                            if is_complete {
                                turn1_complete_used += smart_preview.len();
                            }
                            context_payloads.push(ContextFilePayload {
                                path: rel.clone(),
                                content_base64: encode_base64(smart_preview.as_bytes()),
                            });
                            continue;
                        }
                        if let Ok(preview) = read_bounded_text_preview(&full_path, rel, file_len, 4 * 1024, 1 * 1024) {
                            context_payloads.push(ContextFilePayload {
                                path: rel.clone(),
                                content_base64: encode_base64(preview.as_bytes()),
                            });
                            continue;
                        }
                    }
                    if file_len > MAX_TEXT_INLINE_BYTES {
                        if let Ok(preview) = read_bounded_text_preview(&full_path, rel, file_len, 24 * 1024, 8 * 1024) {
                            context_payloads.push(ContextFilePayload {
                                path: rel.clone(),
                                content_base64: encode_base64(preview.as_bytes()),
                            });
                        }
                        continue;
                    }
                }
                if is_media && file_len > MAX_BINARY_ATTACH_BYTES {
                    let note = format!(
                        "[Binary file '{rel}' is {:.2} MB, exceeding the 50 MB browser attachment limit.]",
                        file_len as f64 / (1024.0 * 1024.0)
                    );
                    context_payloads.push(ContextFilePayload {
                        path: rel.clone(),
                        content_base64: encode_base64(note.as_bytes()),
                    });
                    continue;
                }
                if let Ok(bytes) = std::fs::read(&full_path) {
                    context_payloads.push(ContextFilePayload {
                        path: rel.clone(),
                        content_base64: encode_base64(&bytes),
                    });
                }
            }

            let sid = payload.slot_id.clone();
            let job_id = payload.job_id.clone();
            let full_msg = DaemonToExtMessage::DispatchJob {
                slot_id: sid.clone(),
                job_id: job_id.clone(),
                instruction_path: payload.instruction_path.to_string_lossy().to_string(),
                instruction_text,
                context_files: payload.context_files,
                context_payloads,
                drive_refs: payload.drive_refs,
                delimiter_nonce: payload.delimiter_nonce,
                target_url: payload.target_url,
                selected_model: payload.selected_model,
                gemini_mode: payload.gemini_mode,
                zero_dom_mode: Some(payload.zero_dom_mode),
                crud_enabled: payload.crud_enabled,
                write_files: payload.write_files,
                is_orchestrator: payload.is_orchestrator,
                available_sub_workers: payload.available_sub_workers,
                model_header_hint: payload.model_header_hint,
                model_endpoint_hint: payload.model_endpoint_hint,
            };

            let encoded_json = serde_json::to_string(&full_msg).map_err(|e| e.to_string())?;
            if encoded_json.len() <= MAX_OUTBOUND_FRAME_BYTES {
                self.send_to_slot(&sid, full_msg).await
            } else {
                // Direct UTF-8 char-boundary chunking (eliminates +33%..+78% double-base64 overhead!)
                let mut chunks: Vec<String> = Vec::new();
                let mut start = 0usize;
                let bytes_len = encoded_json.len();
                while start < bytes_len {
                    let mut end = (start + OUTBOUND_CHUNK_B64_SIZE).min(bytes_len);
                    while end > start && !encoded_json.is_char_boundary(end) {
                        end -= 1;
                    }
                    chunks.push(encoded_json[start..end].to_string());
                    start = end;
                }
                let total_chunks = chunks.len();
                for (idx, chunk_str) in chunks.into_iter().enumerate() {
                    self.send_to_slot(
                        &sid,
                        DaemonToExtMessage::DispatchJobChunk {
                            slot_id: sid.clone(),
                            job_id: job_id.clone(),
                            chunk_index: idx,
                            total_chunks,
                            data_base64: String::new(),
                            data_text: Some(chunk_str),
                        },
                    )
                    .await?;
                }
                Ok(())
            }
        })
    }

    fn send_recycle_tab<'a>(
        &'a self,
        slot_id: &'a str,
        mode: RecycleMode,
    ) -> BoxFuture<'a, Result<(), String>> {
        let sid = slot_id.to_string();
        Box::pin(async move {
            self.send_to_slot(
                &sid,
                DaemonToExtMessage::RecycleTab {
                    slot_id: sid.clone(),
                    mode,
                },
            )
            .await
        })
    }

    fn send_hibernate_tab<'a>(&'a self, slot_id: &'a str) -> BoxFuture<'a, Result<(), String>> {
        let sid = slot_id.to_string();
        Box::pin(async move {
            self.send_to_slot(&sid, DaemonToExtMessage::HibernateTab { slot_id: sid.clone() })
                .await
        })
    }

    fn send_probe_quota<'a>(
        &'a self,
        slot_id: &'a str,
        allow_open_tab: bool,
    ) -> BoxFuture<'a, Result<(), String>> {
        let sid = slot_id.to_string();
        Box::pin(async move { self.request_quota_probe(&sid, allow_open_tab).await })
    }

    fn send_discover_models<'a>(&'a self, slot_id: &'a str) -> BoxFuture<'a, Result<(), String>> {
        let sid = slot_id.to_string();
        Box::pin(async move {
            self.send_to_slot(&sid, DaemonToExtMessage::DiscoverModels { slot_id: sid.clone() })
                .await
        })
    }

    fn send_cancel_job<'a>(
        &'a self,
        slot_id: &'a str,
        job_id: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        let sid = slot_id.to_string();
        let jid = job_id.to_string();
        Box::pin(async move {
            self.send_to_slot(
                &sid,
                DaemonToExtMessage::CancelJob {
                    slot_id: sid.clone(),
                    job_id: jid,
                },
            )
            .await
        })
    }

    fn send_set_model<'a>(
        &'a self,
        slot_id: &'a str,
        model: &'a str,
        gemini_mode: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), String>> {
        let sid = slot_id.to_string();
        let mdl = model.to_string();
        let gmode = gemini_mode.map(str::to_string);
        let zdom = self
            .broker()
            .map(|b| b.config_manager().get().system.zero_dom_mode);
        Box::pin(async move {
            self.send_to_slot(
                &sid,
                DaemonToExtMessage::SetModel {
                    slot_id: sid.clone(),
                    model: mdl,
                    gemini_mode: gmode,
                    zero_dom_mode: zdom,
                },
            )
            .await
        })
    }

    fn send_close_setup_window<'a>(&'a self, slot_id: &'a str) -> BoxFuture<'a, Result<(), String>> {
        let sid = slot_id.to_string();
        Box::pin(async move { self.request_close_setup_window(&sid).await })
    }

    fn send_followup_prompt<'a>(
        &'a self,
        slot_id: &'a str,
        job_id: &'a str,
        prompt_text: &'a str,
        delimiter_nonce: &'a str,
        turn_index: u32,
    ) -> BoxFuture<'a, Result<(), String>> {
        self.send_followup_prompt_with_files(
            slot_id,
            job_id,
            prompt_text,
            delimiter_nonce,
            turn_index,
            &[],
            false,
        )
    }

    fn send_followup_prompt_with_files<'a>(
        &'a self,
        slot_id: &'a str,
        job_id: &'a str,
        prompt_text: &'a str,
        delimiter_nonce: &'a str,
        turn_index: u32,
        attachments: &'a [(String, PathBuf)],
        adaptive_low_effort: bool,
    ) -> BoxFuture<'a, Result<(), String>> {
        self.send_followup_prompt_with_route(
            slot_id,
            job_id,
            prompt_text,
            delimiter_nonce,
            turn_index,
            attachments,
            adaptive_low_effort,
            None,
            None,
            None,
        )
    }

    fn send_followup_prompt_with_route<'a>(
        &'a self,
        slot_id: &'a str,
        job_id: &'a str,
        prompt_text: &'a str,
        delimiter_nonce: &'a str,
        turn_index: u32,
        attachments: &'a [(String, PathBuf)],
        adaptive_low_effort: bool,
        target_url: Option<&'a str>,
        provider: Option<&'a str>,
        selected_model: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), String>> {
        let sid = slot_id.to_string();
        let jid = job_id.to_string();
        let txt = prompt_text.to_string();
        let nonce = delimiter_nonce.to_string();
        let att_list = attachments.to_vec();
        let turl = target_url.map(str::to_string);
        let prov = provider.map(str::to_string);
        let smodel = selected_model.map(str::to_string);
        Box::pin(async move {
            const MAX_BINARY_ATTACH_BYTES: u64 = 50 * 1024 * 1024;
            let mut context_payloads = Vec::with_capacity(att_list.len());
            for (rel, abs) in att_list {
                let Ok(meta) = std::fs::metadata(&abs) else {
                    continue;
                };
                if meta.len() > MAX_BINARY_ATTACH_BYTES {
                    continue;
                }
                if let Ok(bytes) = std::fs::read(&abs) {
                    context_payloads.push(ContextFilePayload {
                        path: rel,
                        content_base64: encode_base64(&bytes),
                    });
                }
            }

            let full_msg = DaemonToExtMessage::FollowupPrompt {
                slot_id: sid.clone(),
                job_id: jid.clone(),
                prompt_text: txt,
                delimiter_nonce: nonce,
                turn_index,
                context_payloads,
                adaptive_low_effort: if adaptive_low_effort { Some(true) } else { None },
                target_url: turl,
                provider: prov,
                selected_model: smodel,
            };
            let encoded_json = serde_json::to_string(&full_msg).map_err(|e| e.to_string())?;
            if encoded_json.len() <= MAX_OUTBOUND_FRAME_BYTES {
                self.send_to_slot(&sid, full_msg).await
            } else {
                // Direct UTF-8 char-boundary chunking (eliminates double-base64 overhead!)
                let mut chunks: Vec<String> = Vec::new();
                let mut start = 0usize;
                let bytes_len = encoded_json.len();
                while start < bytes_len {
                    let mut end = (start + OUTBOUND_CHUNK_B64_SIZE).min(bytes_len);
                    while end > start && !encoded_json.is_char_boundary(end) {
                        end -= 1;
                    }
                    chunks.push(encoded_json[start..end].to_string());
                    start = end;
                }
                let total_chunks = chunks.len();
                let chunk_key = format!("{jid}_t{turn_index}");
                for (idx, chunk_str) in chunks.into_iter().enumerate() {
                    self.send_to_slot(
                        &sid,
                        DaemonToExtMessage::DispatchJobChunk {
                            slot_id: sid.clone(),
                            job_id: chunk_key.clone(),
                            chunk_index: idx,
                            total_chunks,
                            data_base64: String::new(),
                            data_text: Some(chunk_str),
                        },
                    )
                    .await?;
                }
                Ok(())
            }
        })
    }
}

/// Runs as a Chrome Native Messaging Host stdio process, bridging 4-byte LE frames
/// between browser stdin/stdout and the local daemon IPC server.
pub async fn run_native_host_bridge(ipc_file: &Path) -> std::io::Result<()> {
    let info_bytes = std::fs::read(ipc_file)?;
    let info: IpcConnectionInfo = serde_json::from_slice(&info_bytes)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;

    let stream = TcpStream::connect(&info.addr).await?;
    let (tcp_r, mut tcp_w) = stream.into_split();
    let mut tcp_reader = BufReader::new(tcp_r);

    let auth_bytes = serde_json::to_vec(&ExtToDaemonMessage::Auth { token: info.token })
        .map_err(std::io::Error::other)?;
    write_native_frame(&mut tcp_w, &auth_bytes).await?;

    let ack = read_native_frame(&mut tcp_reader, DEFAULT_MAX_NATIVE_FRAME_BYTES)
        .await?
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "no AUTH_ACK"))?;
    let ack_msg: DaemonToExtMessage = serde_json::from_slice(&ack)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    match ack_msg {
        DaemonToExtMessage::AuthAck { ok: true } => {}
        _ => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "IPC auth rejected",
            ))
        }
    }

    let mut stdin = BufReader::new(tokio::io::stdin());
    let mut stdout = tokio::io::stdout();

    let up = tokio::spawn(async move {
        while let Ok(Some(frame)) = read_native_frame(&mut stdin, DEFAULT_MAX_NATIVE_FRAME_BYTES).await {
            if write_native_frame(&mut tcp_w, &frame).await.is_err() {
                break;
            }
        }
    });

    let down = tokio::spawn(async move {
        while let Ok(Some(frame)) =
            read_native_frame(&mut tcp_reader, DEFAULT_MAX_NATIVE_FRAME_BYTES).await
        {
            if write_native_frame(&mut stdout, &frame).await.is_err() {
                break;
            }
        }
    });

    let _ = tokio::join!(up, down);
    Ok(())
}

pub fn build_native_host_manifest(
    exe_path: &Path,
    extension_id: &str,
) -> NativeHostManifest {
    NativeHostManifest {
        name: "com.blindbox.broker".to_string(),
        description: "Sub-Agents Bridge Local Native Messaging Host".to_string(),
        path: exe_path.to_string_lossy().to_string(),
        host_type: "stdio".to_string(),
        allowed_origins: vec![format!("chrome-extension://{extension_id}/")],
    }
}

pub fn install_native_host_manifest(
    manifest_path: &Path,
    exe_path: &Path,
    extension_id: &str,
    register_windows_registry: bool,
) -> Result<PathBuf, std::io::Error> {
    if let Some(parent) = manifest_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let manifest = build_native_host_manifest(exe_path, extension_id);
    let abs_manifest = if manifest_path.is_absolute() {
        manifest_path.to_path_buf()
    } else {
        std::env::current_dir()?.join(manifest_path)
    };
    std::fs::write(&abs_manifest, serde_json::to_vec_pretty(&manifest)?)?;

    if register_windows_registry {
        #[cfg(windows)]
        register_host_in_windows_registry(&abs_manifest)?;
    }

    Ok(abs_manifest)
}

#[cfg(windows)]
pub fn uninstall_native_host_registry() -> std::io::Result<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{RegDeleteKeyW, HKEY_CURRENT_USER};

    let subkeys = [r"Software\Google\Chrome\NativeMessagingHosts\com.blindbox.broker"];
    for subkey in subkeys {
        let subkey_wide: Vec<u16> = OsStr::new(subkey)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            let _ = RegDeleteKeyW(HKEY_CURRENT_USER, subkey_wide.as_ptr());
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn uninstall_native_host_registry() -> std::io::Result<()> {
    Ok(())
}

#[cfg(windows)]
fn register_host_in_windows_registry(manifest_path: &Path) -> std::io::Result<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, REG_SZ,
    };

    let subkeys = [r"Software\Google\Chrome\NativeMessagingHosts\com.blindbox.broker"];
    let value_wide: Vec<u16> = manifest_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    for subkey in subkeys {
        let subkey_wide: Vec<u16> = OsStr::new(subkey)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut hkey: HKEY = std::ptr::null_mut();
        let status = unsafe {
            RegCreateKeyW(
                HKEY_CURRENT_USER,
                subkey_wide.as_ptr(),
                &mut hkey,
            )
        };
        if status != 0 {
            return Err(std::io::Error::from_raw_os_error(status as i32));
        }
        let set_status = unsafe {
            RegSetValueExW(
                hkey,
                std::ptr::null(),
                0,
                REG_SZ,
                value_wide.as_ptr() as *const u8,
                (value_wide.len() * 2) as u32,
            )
        };
        unsafe {
            RegCloseKey(hkey);
        }
        if set_status != 0 {
            return Err(std::io::Error::from_raw_os_error(set_status as i32));
        }
    }
    Ok(())
}

pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.len() % 4 != 0 {
        return Err("invalid base64 length".into());
    }
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.chunks(4) {
        let mut vals = [0u32; 4];
        let mut pad = 0usize;
        for (i, &b) in chunk.iter().enumerate() {
            if b == b'=' {
                pad += 1;
                vals[i] = 0;
            } else {
                vals[i] = match b {
                    b'A'..=b'Z' => (b - b'A') as u32,
                    b'a'..=b'z' => (b - b'a' + 26) as u32,
                    b'0'..=b'9' => (b - b'0' + 52) as u32,
                    b'+' => 62,
                    b'/' => 63,
                    _ => return Err(format!("invalid base64 byte {b}")),
                };
            }
        }
        let triple = (vals[0] << 18) | (vals[1] << 12) | (vals[2] << 6) | vals[3];
        out.push(((triple >> 16) & 0xff) as u8);
        if pad < 2 {
            out.push(((triple >> 8) & 0xff) as u8);
        }
        if pad < 1 {
            out.push((triple & 0xff) as u8);
        }
    }
    Ok(out)
}

fn is_binary_media_path(rel: &str) -> bool {
    let ext = rel.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "ico" | "pdf" | "doc" | "docx"
            | "xls" | "xlsx" | "ppt" | "pptx" | "mp3" | "wav" | "ogg" | "m4a" | "mp4"
            | "webm" | "mov" | "zip" | "7z" | "rar" | "tar" | "gz" | "exe" | "dll"
            | "wasm" | "bin"
    )
}

fn read_bounded_text_preview(
    path: &Path,
    rel: &str,
    file_len: u64,
    head_bytes: usize,
    tail_bytes: usize,
) -> std::io::Result<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path)?;
    let mut head_buf = vec![0u8; head_bytes.min(file_len as usize)];
    let hn = f.read(&mut head_buf)?;
    head_buf.truncate(hn);
    if head_buf.iter().take(1024).any(|b| *b == 0) {
        return Ok(format!(
            "[Binary file '{rel}' ({:.2} MB) omitted]",
            file_len as f64 / (1024.0 * 1024.0)
        ));
    }
    let head_str = String::from_utf8_lossy(&head_buf);
    let tail_str = if file_len as usize > head_bytes + tail_bytes {
        let mut tail_buf = vec![0u8; tail_bytes];
        let _ = f.seek(SeekFrom::End(-(tail_bytes as i64)));
        let tn = f.read(&mut tail_buf)?;
        tail_buf.truncate(tn);
        String::from_utf8_lossy(&tail_buf).into_owned()
    } else {
        String::new()
    };
    let kb = file_len as f64 / 1024.0;
    Ok(format!(
        "/* [SMART PREVIEW: '{rel}' is {kb:.1} KB ({file_len} bytes). Showing head ({} KB) + tail ({} KB). Use <read_file path=\"{rel}\" start_line=\"...\" end_line=\"...\" /> or <grep_search query=\"...\" path=\"{rel}\" /> if you need deeper sections.] */\n\
        {head_str}\n\n\
        /* ... [OMITTED MIDDLE OF {rel}] ... */\n\n\
        {tail_str}\n",
        head_bytes / 1024,
        tail_bytes / 1024
    ))
}
