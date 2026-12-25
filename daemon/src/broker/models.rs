use crate::config::{LoadBalancingMode, WorkerWriteMode};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyMode {
    Auto,
    Staged,
}

impl From<WorkerWriteMode> for ApplyMode {
    fn from(m: WorkerWriteMode) -> Self {
        match m {
            WorkerWriteMode::AutonomousCrud => ApplyMode::Auto,
            WorkerWriteMode::Staged => ApplyMode::Staged,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct TargetFiles {
    pub read_only: Vec<String>,
    pub write_intent: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum JobStatus {
    Queued,
    LockWait,
    Packaging,
    Syncing,
    Dispatched,
    Running,
    Extracting,
    Completed,
    Retrying,
    DeadLetter,
    Cancelled,
}

impl JobStatus {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::DeadLetter | Self::Cancelled)
    }

    pub fn is_failed_terminal(self) -> bool {
        matches!(self, Self::DeadLetter | Self::Cancelled)
    }

    pub fn can_transition_to(self, next: Self) -> bool {
        if self == next {
            return true;
        }
        use JobStatus::*;
        match (self, next) {
            (_, Cancelled) if !self.is_terminal() => true,
            (Queued, LockWait | Packaging | Syncing | Dispatched | Running) => true,
            (LockWait, Queued | Packaging | Syncing | Dispatched) => true,
            (Packaging, Syncing | Dispatched | Retrying) => true,
            (Syncing, Dispatched | Retrying) => true,
            (Dispatched, Running | Extracting | Completed | Retrying) => true,
            (Running, Extracting | Completed | Retrying) => true,
            (Extracting, Completed | Retrying) => true,
            (Retrying, Queued | DeadLetter) => true,
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Envelope {
    pub job_id: String,
    pub batch_id: String,
    pub role_required: String,
    pub assigned_slot_id: Option<String>,
    pub status: JobStatus,
    pub target_files: TargetFiles,
    pub input_ref: String,
    pub drive_folder_id: Option<String>,
    pub output_ref: String,
    pub summary_ref: String,
    pub delimiter_nonce: String,
    pub attempt: u32,
    pub max_retries: u32,
    pub checksum_sha256: Option<String>,
    pub error_code: Option<String>,
    #[serde(default)]
    pub error_detail: Option<String>,
    #[serde(default)]
    pub applied_files: Vec<String>,
    #[serde(default)]
    pub backup_id: Option<String>,
    #[serde(default)]
    pub backup_ids: Vec<String>,
    #[serde(default)]
    pub verify_status: Option<String>,
    #[serde(default)]
    pub tool_turns: u32,
    #[serde(default)]
    pub summary_preview: Option<String>,
    #[serde(default)]
    pub executed_provider: Option<String>,
    #[serde(default)]
    pub executed_model: Option<String>,
    #[serde(default)]
    pub executed_lane: Option<String>,
    #[serde(default)]
    pub executed_slot_label: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SlotState {
    Offline,
    Hibernated,
    Waking,
    Idle,
    Busy,
    Recycling,
    Cooldown,
    Quarantined,
}

impl SlotState {
    pub fn can_transition_to(self, next: Self) -> bool {
        if self == next {
            return true;
        }
        use SlotState::*;
        match (self, next) {
            (_, Quarantined) => true,
            (Quarantined, Idle | Offline) => true,
            (Offline, Hibernated | Idle | Waking) => true,
            (Hibernated, Waking | Idle | Offline) => true,
            (Waking, Idle | Busy | Hibernated | Offline) => true,
            (Idle, Busy | Hibernated | Recycling | Offline) => true,
            (Busy, Recycling | Cooldown | Idle | Offline) => true,
            (Recycling, Cooldown | Idle | Hibernated | Offline) => true,
            (Cooldown, Idle | Hibernated | Offline) => true,
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum QuotaStatus {
    Ok,
    Low,
    Exhausted,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveredModel {
    pub id: String,
    #[serde(default = "default_provider_label")]
    pub provider: String,
    pub name: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub tier: Option<String>,
    #[serde(default)]
    pub supports_effort: bool,
    #[serde(default)]
    pub efforts: Vec<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub locked: bool,
    #[serde(default)]
    pub selected: bool,
}

fn default_provider_label() -> String {
    "gemini".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderSummary {
    pub id: String,
    pub display_name: String,
    pub enabled_slots: usize,
    pub online_slots: usize,
    pub models_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaInfo {
    pub status: QuotaStatus,
    #[serde(default)]
    pub remaining_percent: Option<f64>,
    #[serde(default)]
    pub weekly_remaining_percent: Option<f64>,
    #[serde(default)]
    pub remaining_requests: Option<u32>,
    #[serde(default)]
    pub limit_requests: Option<u32>,
    #[serde(default)]
    pub used_in_window: u32,
    #[serde(default)]
    pub reset_at: Option<String>,
    #[serde(default)]
    pub weekly_reset_at: Option<String>,
    #[serde(default)]
    pub plan_tier: Option<String>,
    #[serde(default)]
    pub active_model: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub available_models: Option<Vec<DiscoveredModel>>,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub raw_label: Option<String>,
    #[serde(default)]
    pub learned_model_header: Option<String>,
    #[serde(default)]
    pub learned_model_endpoint: Option<String>,
    #[serde(default)]
    pub auth_status: Option<ProviderAuthStatus>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ProviderAuthStatus {
    Unknown,
    Connected,
    #[serde(alias = "LOGGED_OUT")]
    LoginRequired,
    RateLimited,
    Quarantined,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum MeterKind {
    ExactPercent,
    ExactCount,
    TrackedEstimate,
    Uncapped,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageMeter {
    pub kind: MeterKind,
    #[serde(default)]
    pub session_remaining_percent: Option<f64>,
    #[serde(default)]
    pub weekly_remaining_percent: Option<f64>,
    #[serde(default)]
    pub session_reset_at: Option<String>,
    #[serde(default)]
    pub weekly_reset_at: Option<String>,
    #[serde(default)]
    pub requests_last_1h: u32,
    #[serde(default)]
    pub requests_today: u32,
    #[serde(default)]
    pub est_input_tokens_today: u64,
    #[serde(default)]
    pub est_output_tokens_today: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderAccountState {
    pub provider_id: String,
    pub auth_status: ProviderAuthStatus,
    pub enabled: bool,
    #[serde(default)]
    pub plan_tier: Option<String>,
    #[serde(default)]
    pub active_model: Option<String>,
    #[serde(default)]
    pub models_count: usize,
    pub meter: UsageMeter,
    #[serde(default)]
    pub last_checked_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SlotRuntime {
    pub slot_id: String,
    pub profile_directory: String,
    pub role: String,
    pub priority: i32,
    pub enabled: bool,
    pub proxy_url: Option<String>,
    pub target_url: String,
    pub state: SlotState,
    pub active_job_id: Option<String>,
    #[serde(default)]
    pub active_role_label: Option<String>,
    #[serde(default)]
    pub active_job_started_at: Option<DateTime<Utc>>,
    pub tab_id: Option<i64>,
    pub heap_mb: Option<f64>,
    pub browser_pid: Option<u32>,
    pub last_heartbeat: Option<DateTime<Utc>>,
    pub idle_since: Option<DateTime<Utc>>,
    pub quarantine_reason: Option<String>,
    #[serde(default)]
    pub jobs_dispatched: u64,
    #[serde(default)]
    pub last_dispatched_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub consecutive_failures: u32,
    #[serde(default)]
    pub total_failures: u64,
    #[serde(default)]
    pub total_successes: u64,
    #[serde(default)]
    pub health_cooldown_until: Option<DateTime<Utc>>,
    /// v3.8.0 Anti-Burst Pacing: tracks last completion time & rolling 3-min turn timestamps per slot
    #[serde(skip)]
    pub last_completed_at: Option<DateTime<Utc>>,
    #[serde(skip)]
    pub recent_turn_timestamps: std::collections::VecDeque<DateTime<Utc>>,
    /// v4.0.0 Classic-First / React-Fallback & Performance-Aware Routing:
    /// Auto-detected frontend engine (`"classic"` vs `"react"`) and rolling EMA turn duration (sec).
    #[serde(default)]
    pub ui_engine: Option<String>,
    #[serde(default)]
    pub ema_turn_sec: Option<f64>,
    #[serde(default)]
    pub quota: Option<QuotaInfo>,
    #[serde(default)]
    pub provider_accounts: BTreeMap<String, ProviderAccountState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoleCapabilitySummary {
    pub total: usize,
    pub idle: usize,
    pub busy: usize,
    pub hibernated: usize,
    pub quarantined: usize,
    pub offline: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelQuotaStats {
    pub model_family: String,
    pub avg_remaining_percent: f32,
    pub slots_counted: usize,
    #[serde(default)]
    pub total_remaining: Option<u32>,
    #[serde(default)]
    pub total_limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionContextStats {
    pub session_key: String,
    pub turns: u32,
    pub est_tokens: usize,
    pub soft_budget_tokens: usize,
    pub context_percent: f32,
    pub compacted_count: u32,
    #[serde(default)]
    pub auto_compacted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SlotModelSummary {
    pub slot_id: String,
    pub profile_directory: String,
    pub state: SlotState,
    #[serde(default)]
    pub remaining_percent: Option<f64>,
    #[serde(default)]
    pub weekly_remaining_percent: Option<f64>,
    #[serde(default)]
    pub reset_at: Option<String>,
    #[serde(default)]
    pub weekly_reset_at: Option<String>,
    #[serde(default)]
    pub manual_model: Option<String>,
    #[serde(default)]
    pub active_model: Option<String>,
    #[serde(default)]
    pub plan_tier: Option<String>,
    #[serde(default)]
    pub ui_engine: Option<String>,
    #[serde(default)]
    pub ema_turn_sec: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CapabilitiesReport {
    #[serde(default)]
    pub app_version: String,
    #[serde(default)]
    pub app_active: bool,
    #[serde(default)]
    pub master_switch: bool,
    #[serde(default)]
    pub auto_mcp_delegation: bool,
    #[serde(default)]
    pub smart_quota_routing: bool,
    #[serde(default)]
    pub smart_effort_routing: bool,
    #[serde(default)]
    pub quota_auto_reset_tracker: bool,
    #[serde(default)]
    pub max_worker_tool_turns: u32,
    #[serde(default)]
    pub max_concurrent_tasks: usize,
    #[serde(default)]
    pub effective_max_concurrent_tasks: usize,
    #[serde(default)]
    pub auto_verify_edits: bool,
    #[serde(default)]
    pub safe_cmd_gate: bool,
    #[serde(default)]
    pub zero_dom_mode: bool,
    #[serde(default)]
    pub notify_on_complete: bool,
    #[serde(default)]
    pub completion_sound: bool,
    #[serde(default)]
    pub bg_processes: Vec<serde_json::Value>,
    #[serde(default)]
    pub load_balancing_mode: LoadBalancingMode,
    #[serde(default)]
    pub worker_write_mode: WorkerWriteMode,
    #[serde(default)]
    pub hide_chrome_windows: bool,
    #[serde(default)]
    pub supports_crud: bool,
    #[serde(default)]
    pub supports_auto_verify: bool,
    #[serde(default)]
    pub supports_ocr: bool,
    #[serde(default)]
    pub ocr_engine: Option<String>,
    #[serde(default)]
    pub gemini_mode: String,
    #[serde(default)]
    pub selected_model: String,
    #[serde(default)]
    pub orchestrator_model: String,
    #[serde(default)]
    pub orchestrator_effort: String,
    #[serde(default)]
    pub worker_model: String,
    #[serde(default)]
    pub worker_effort: String,
    #[serde(default)]
    pub manual_slot_models: bool,
    #[serde(default)]
    pub slot_models: BTreeMap<String, String>,
    #[serde(default)]
    pub model_efforts: BTreeMap<String, String>,
    #[serde(default)]
    pub slots_info: Vec<SlotModelSummary>,
    #[serde(default)]
    pub active_model_quota: Option<ModelQuotaStats>,
    #[serde(default)]
    pub quota_by_model: BTreeMap<String, ModelQuotaStats>,
    #[serde(default)]
    pub available_models: Vec<DiscoveredModel>,
    #[serde(default)]
    pub providers: Vec<ProviderSummary>,
    #[serde(default)]
    pub provider_matrix: BTreeMap<String, BTreeMap<String, ProviderAccountState>>,
    #[serde(default)]
    pub context_compact_thresholds: BTreeMap<String, usize>,
    #[serde(default)]
    pub stateless_turn_mode: bool,
    pub total_slots: usize,
    pub idle: usize,
    pub busy: usize,
    pub hibernated: usize,
    pub quarantined: usize,
    pub by_role: BTreeMap<String, RoleCapabilitySummary>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DispatchTaskInput {
    pub role: String,
    pub instruction: String,
    #[serde(default)]
    pub read_files: Vec<String>,
    #[serde(default)]
    pub write_files: Vec<String>,
    #[serde(default)]
    pub priority: Option<i32>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DispatchTaskSpec {
    #[serde(flatten)]
    pub base: DispatchTaskInput,
    #[serde(default)]
    pub apply_mode: Option<ApplyMode>,
    #[serde(default)]
    pub verify_cmd: Option<String>,
    #[serde(default)]
    pub auto_release_lock: Option<bool>,
    #[serde(default)]
    pub session_key: Option<String>,
    #[serde(default)]
    pub is_orchestrator: bool,
    #[serde(default, alias = "model")]
    pub model_override: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub spawn_depth: u8,
    #[serde(default)]
    pub role_badge: Option<String>,
}

impl From<DispatchTaskInput> for DispatchTaskSpec {
    fn from(base: DispatchTaskInput) -> Self {
        Self {
            base,
            apply_mode: None,
            verify_cmd: None,
            auto_release_lock: None,
            session_key: None,
            is_orchestrator: false,
            model_override: None,
            provider: None,
            effort: None,
            spawn_depth: 0,
            role_badge: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DispatchedJobInfo {
    pub job_id: String,
    pub status: JobStatus,
}

#[derive(Debug, Clone, Serialize)]
pub struct DispatchResponse {
    pub batch_id: String,
    pub jobs: Vec<DispatchedJobInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AwaitMode {
    All,
    Any,
    FirstError,
}

#[derive(Debug, Clone, Serialize)]
pub struct AwaitResponse {
    pub completed: Vec<Envelope>,
    pub pending: Vec<String>,
    pub failed: Vec<Envelope>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ReadSummaryResponse {
    pub job_id: String,
    pub status: JobStatus,
    pub summary: String,
    pub checksum_sha256: Option<String>,
    pub artifact_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}
