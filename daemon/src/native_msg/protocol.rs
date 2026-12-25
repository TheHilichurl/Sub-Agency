use crate::broker::models::{QuotaInfo, SlotState};
use crate::broker::RecycleMode;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextFilePayload {
    pub path: String,
    pub content_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ExtToDaemonMessage {
    #[serde(rename = "AUTH")]
    Auth { token: String },
    #[serde(rename = "REGISTER_SLOT")]
    RegisterSlot {
        profile_dir: String,
        extension_version: String,
        browser_pid: u32,
        #[serde(default)]
        initial_state: Option<SlotState>,
        #[serde(default)]
        bundle_nonce: Option<String>,
    },
    #[serde(rename = "HEARTBEAT")]
    Heartbeat {
        slot_id: String,
        state: SlotState,
        tab_id: Option<i64>,
        active_job_id: Option<String>,
        heap_mb: Option<f64>,
        #[serde(default)]
        quota: Option<QuotaInfo>,
    },
    #[serde(rename = "QUOTA_UPDATE")]
    QuotaUpdate {
        slot_id: String,
        quota: QuotaInfo,
    },
    #[serde(rename = "JOB_RESULT")]
    JobResult {
        #[serde(default)]
        msg_id: Option<String>,
        slot_id: String,
        job_id: String,
        status: String,
        output_path: Option<String>,
        summary_path: Option<String>,
        checksum_sha256: Option<String>,
        error_code: Option<String>,
        #[serde(default)]
        artifact_text: Option<String>,
        #[serde(default)]
        summary_text: Option<String>,
        #[serde(default)]
        result_kind: Option<String>,
        #[serde(default)]
        executed_provider: Option<String>,
        #[serde(default)]
        executed_model: Option<String>,
        #[serde(default)]
        executed_lane: Option<String>,
    },
    #[serde(rename = "JOB_RESULT_CHUNK")]
    JobResultChunk {
        #[serde(default)]
        msg_id: Option<String>,
        slot_id: String,
        job_id: String,
        chunk_index: usize,
        total_chunks: usize,
        data_base64: String,
        summary_text: Option<String>,
        checksum_sha256: Option<String>,
        #[serde(default)]
        result_kind: Option<String>,
        #[serde(default)]
        executed_provider: Option<String>,
        #[serde(default)]
        executed_model: Option<String>,
        #[serde(default)]
        executed_lane: Option<String>,
    },
    #[serde(rename = "SLOT_ALERT")]
    SlotAlert {
        #[serde(default)]
        msg_id: Option<String>,
        slot_id: String,
        job_id: Option<String>,
        reason: String,
        detail: String,
    },
    #[serde(rename = "STREAM_PROGRESS")]
    StreamProgress {
        slot_id: String,
        job_id: String,
        #[serde(default)]
        text_preview: String,
        #[serde(default)]
        delta_offset: Option<usize>,
        #[serde(default)]
        is_delta: Option<bool>,
        #[serde(default)]
        thinking_chars: usize,
        #[serde(default)]
        total_chars: usize,
        #[serde(default)]
        thinking_text: Option<String>,
        #[serde(default)]
        thinking_sec: Option<u32>,
        #[serde(default)]
        status_label: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum DaemonToExtMessage {
    #[serde(rename = "AUTH_ACK")]
    AuthAck { ok: bool },
    #[serde(rename = "REGISTER_ACK")]
    RegisterAck {
        slot_id: String,
        role: String,
        proxy_url: Option<String>,
        target_url: String,
        heartbeat_interval_sec: u64,
        #[serde(default)]
        asset_diet_enabled: Option<bool>,
        #[serde(default)]
        selected_model: Option<String>,
        #[serde(default)]
        gemini_mode: Option<String>,
        #[serde(default)]
        zero_dom_mode: Option<bool>,
    },
    #[serde(rename = "MSG_ACK")]
    MsgAck { msg_id: String },
    #[serde(rename = "WAKE_TAB")]
    WakeTab { slot_id: String, target_url: String },
    #[serde(rename = "DISPATCH_JOB")]
    DispatchJob {
        slot_id: String,
        job_id: String,
        instruction_path: String,
        #[serde(default)]
        instruction_text: Option<String>,
        context_files: Vec<String>,
        #[serde(default)]
        context_payloads: Vec<ContextFilePayload>,
        drive_refs: Vec<String>,
        delimiter_nonce: String,
        target_url: String,
        #[serde(default)]
        selected_model: Option<String>,
        #[serde(default)]
        gemini_mode: Option<String>,
        #[serde(default)]
        zero_dom_mode: Option<bool>,
        #[serde(default)]
        crud_enabled: bool,
        #[serde(default)]
        write_files: Vec<String>,
        #[serde(default)]
        is_orchestrator: bool,
        #[serde(default)]
        available_sub_workers: usize,
        #[serde(default)]
        model_header_hint: Option<String>,
        #[serde(default)]
        model_endpoint_hint: Option<String>,
    },
    #[serde(rename = "FOLLOWUP_PROMPT")]
    FollowupPrompt {
        slot_id: String,
        job_id: String,
        prompt_text: String,
        delimiter_nonce: String,
        turn_index: u32,
        #[serde(default)]
        context_payloads: Vec<ContextFilePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        adaptive_low_effort: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selected_model: Option<String>,
    },
    #[serde(rename = "DISPATCH_JOB_CHUNK")]
    DispatchJobChunk {
        slot_id: String,
        job_id: String,
        chunk_index: usize,
        total_chunks: usize,
        data_base64: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data_text: Option<String>,
    },
    #[serde(rename = "SET_ASSET_DIET")]
    SetAssetDiet { enabled: bool },
    #[serde(rename = "RECYCLE_TAB")]
    RecycleTab { slot_id: String, mode: RecycleMode },
    #[serde(rename = "HIBERNATE_TAB")]
    HibernateTab { slot_id: String },
    #[serde(rename = "RELOAD_EXTENSION")]
    ReloadExtension { slot_id: String },
    #[serde(rename = "PROBE_QUOTA")]
    ProbeQuota {
        slot_id: String,
        #[serde(default)]
        allow_open_tab: Option<bool>,
    },
    #[serde(rename = "DISCOVER_MODELS")]
    DiscoverModels { slot_id: String },
    #[serde(rename = "CANCEL_JOB")]
    CancelJob { slot_id: String, job_id: String },
    #[serde(rename = "SET_MODEL")]
    SetModel {
        slot_id: String,
        model: String,
        #[serde(default)]
        gemini_mode: Option<String>,
        #[serde(default)]
        zero_dom_mode: Option<bool>,
    },
    #[serde(rename = "CLOSE_SETUP_WINDOW")]
    CloseSetupWindow { slot_id: String },
    #[serde(rename = "ERROR")]
    Error { message: String },
}
