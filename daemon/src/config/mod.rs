use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use thiserror::Error;
use tokio::sync::watch;

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("failed to read config file {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to parse TOML config {path}: {source}")]
    Toml {
        path: PathBuf,
        #[source]
        source: toml::de::Error,
    },
    #[error("invalid configuration: {0}")]
    Validation(String),
    #[error("file watcher error: {0}")]
    Watcher(#[from] notify::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArchitectMode {
    IdeLed,
    WebLed,
}

impl Default for ArchitectMode {
    fn default() -> Self {
        Self::IdeLed
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageMode {
    LocalDirect,
    DriveSyncBridge,
}

impl Default for StorageMode {
    fn default() -> Self {
        Self::LocalDirect
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoadBalancingMode {
    StickySession,
    DrainOneByOne,
    RoundRobin,
    PriorityFirst,
}

impl Default for LoadBalancingMode {
    fn default() -> Self {
        Self::StickySession
    }
}

impl LoadBalancingMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::StickySession => "sticky_session",
            Self::DrainOneByOne | Self::PriorityFirst => "drain_one_by_one",
            Self::RoundRobin => "round_robin",
        }
    }

    pub fn parse_str(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "sticky" | "sticky_session" | "hybrid" => Some(Self::StickySession),
            "drain" | "drain_one_by_one" | "drain_one" | "priority_first" => {
                Some(Self::DrainOneByOne)
            }
            "round_robin" | "rr" | "roundrobin" => Some(Self::RoundRobin),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerWriteMode {
    AutonomousCrud,
    Staged,
}

impl Default for WorkerWriteMode {
    fn default() -> Self {
        Self::AutonomousCrud
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GeminiSessionMode {
    Chat,
    Task,
}

impl Default for GeminiSessionMode {
    fn default() -> Self {
        Self::Chat
    }
}

impl GeminiSessionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::Task => "task",
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct SystemConfig {
    pub master_switch: bool,
    pub architect_mode: ArchitectMode,
    pub storage_mode: StorageMode,
    pub load_balancing_mode: LoadBalancingMode,
    pub worker_write_mode: WorkerWriteMode,
    pub allow_worker_shell: bool,
    pub hide_chrome_windows: bool,
    pub start_with_windows: bool,
    pub max_worker_tool_turns: u32,
    #[serde(default)]
    pub max_concurrent_tasks: usize,
    pub max_verify_retries: u32,
    pub gemini_session_mode: GeminiSessionMode,
    pub selected_model: String,
    pub thinking_level: String,
    pub orchestrator_model: String,
    pub orchestrator_effort: String,
    pub worker_model: String,
    pub worker_effort: String,
    pub manual_slot_models: bool,
    pub smart_quota_routing: bool,
    #[serde(default)]
    pub smart_effort_routing: bool,
    #[serde(default = "default_true")]
    pub notify_on_complete: bool,
    #[serde(default = "default_true")]
    pub completion_sound: bool,
    pub quota_auto_reset_tracker: bool,
    pub auto_verify_edits: bool,
    pub safe_cmd_gate: bool,
    pub zero_dom_mode: bool,
    pub auto_mcp_delegation: bool,
    pub slot_models: BTreeMap<String, String>,
    #[serde(default)]
    pub model_efforts: BTreeMap<String, String>,
    #[serde(default = "default_compact_gemini_tokens")]
    pub context_compact_gemini_tokens: usize,
    #[serde(default = "default_compact_deepseek_tokens")]
    pub context_compact_deepseek_tokens: usize,
    #[serde(default = "default_compact_claude_tokens")]
    pub context_compact_claude_tokens: usize,
    #[serde(default = "default_true")]
    pub stateless_turn_mode: bool,
    pub asset_diet_enabled: bool,
    pub auto_launch_chrome: bool,
    pub default_slot_quota_limit: u32,
    pub quota_refresh_interval_sec: u64,
    pub use_load_extension_flag: bool,
    pub target_workspace: String,
    pub dashboard_port: u16,
    pub drive_sync_dir: String,
    #[serde(default)]
    pub drive_account: String,
    pub drive_sync_stability_ms: u64,
    pub drive_sync_timeout_sec: u64,
    pub job_timeout_sec: u64,
    pub max_retries: u32,
    pub idle_ttl_sec: u64,
    pub cooldown_ms: u64,
    pub jitter_min_ms: u64,
    pub jitter_max_ms: u64,
    pub heartbeat_interval_sec: u64,
    pub heartbeat_timeout_sec: u64,
    pub heap_recycle_threshold_mb: u64,
    pub blindbox_ttl_hours: u64,
    pub gc_interval_sec: u64,
    pub ipc_port: u16,
    pub browser_executable: String,
    pub browser_user_data_dir: String,
    pub window_width: i32,
    pub window_height: i32,
    pub virtual_desktop_index: usize,
}

impl Default for SystemConfig {
    fn default() -> Self {
        Self {
            master_switch: true,
            architect_mode: ArchitectMode::IdeLed,
            storage_mode: StorageMode::LocalDirect,
            load_balancing_mode: LoadBalancingMode::StickySession,
            worker_write_mode: WorkerWriteMode::AutonomousCrud,
            allow_worker_shell: true,
            hide_chrome_windows: true,
            start_with_windows: true,
            max_worker_tool_turns: 0,
            max_concurrent_tasks: 0,
            max_verify_retries: 2,
            gemini_session_mode: GeminiSessionMode::Chat,
            selected_model: "4 Neon".to_string(),
            thinking_level: "Medium".to_string(),
            orchestrator_model: "4 Neon".to_string(),
            orchestrator_effort: "High".to_string(),
            worker_model: "Helium".to_string(),
            worker_effort: "Medium".to_string(),
            manual_slot_models: false,
            smart_quota_routing: true,
            smart_effort_routing: false,
            notify_on_complete: true,
            completion_sound: true,
            quota_auto_reset_tracker: false,
            auto_verify_edits: true,
            safe_cmd_gate: false,
            zero_dom_mode: true,
            auto_mcp_delegation: true,
            slot_models: BTreeMap::new(),
            model_efforts: BTreeMap::new(),
            context_compact_gemini_tokens: default_compact_gemini_tokens(),
            context_compact_deepseek_tokens: default_compact_deepseek_tokens(),
            context_compact_claude_tokens: default_compact_claude_tokens(),
            stateless_turn_mode: true,
            asset_diet_enabled: true,
            auto_launch_chrome: true,
            default_slot_quota_limit: 50,
            quota_refresh_interval_sec: 300,
            use_load_extension_flag: false,
            target_workspace: String::new(),
            dashboard_port: 0,
            drive_sync_dir: String::new(),
            drive_account: String::new(),
            drive_sync_stability_ms: 1500,
            drive_sync_timeout_sec: 60,
            job_timeout_sec: 900,
            max_retries: 3,
            idle_ttl_sec: 60,
            cooldown_ms: 500,
            jitter_min_ms: 300,
            jitter_max_ms: 1200,
            heartbeat_interval_sec: 10,
            heartbeat_timeout_sec: 180,
            heap_recycle_threshold_mb: 450,
            blindbox_ttl_hours: 24,
            gc_interval_sec: 300,
            ipc_port: 0,
            browser_executable: String::new(),
            browser_user_data_dir: String::new(),
            window_width: 1280,
            window_height: 800,
            virtual_desktop_index: 1,
        }
    }
}

impl SystemConfig {
    /// v4.0.0 Mức 1 Multi-Task Concurrency Cap:
    /// When `max_concurrent_tasks == 0` (auto) and `online_slots >= 2`, reserves 1 warm spare slot
    /// for instant failover & sub-workers (`online_slots - 1`). Explicit values clamp to `[1, online_slots]`.
    pub fn effective_max_concurrent_tasks(&self, online_slots: usize) -> usize {
        if online_slots <= 1 {
            return online_slots.max(1);
        }
        if self.max_concurrent_tasks == 0 {
            online_slots.saturating_sub(1).max(1)
        } else {
            self.max_concurrent_tasks.min(online_slots).max(1)
        }
    }

    pub fn resolve_semantic_tier(raw: &str) -> &'static str {
        let lower = raw.trim().to_ascii_lowercase();
        if lower.is_empty() {
            return "custom";
        }
        if lower == "gemini:fast" {
            return "fast";
        }
        if lower == "gemini:pro" {
            return "pro";
        }
        if lower == "gemini:ultra" {
            return "ultra";
        }
        if lower == "gemini:auto" {
            return "auto";
        }
        if lower.contains("helium")
            || lower
                .split(|c: char| !c.is_ascii_alphanumeric())
                .any(|w| w == "heli")
            || lower.contains("hydrogen")
            || lower.contains("everyday")
            || lower.contains("trợ giúp hằng ngày")
            || lower.contains("hỗ trợ hằng ngày")
            || lower.contains("hàng ngày")
            || lower.contains("hằng ngày")
            || lower == "flash"
        {
            return "fast";
        }
        if lower.contains("neon")
            || lower.contains("deeper")
            || lower.contains("phân tích chuyên sâu")
            || lower.contains("phân tích sâu")
            || lower.contains("2.5 pro")
        {
            return "pro";
        }
        if lower.contains("carbon") || lower.contains("code & complex") || lower == "ultra" {
            return "ultra";
        }
        if lower == "auto"
            || lower == "gemini auto"
            || lower == "tự động"
            || lower.starts_with("auto ")
            || lower.starts_with("tự động ")
        {
            return "auto";
        }
        "custom"
    }

    pub fn is_follow_policy_value(raw: &str) -> bool {
        let c = raw.trim();
        c.is_empty()
            || c.eq_ignore_ascii_case("follow")
            || c.eq_ignore_ascii_case("follow_all")
            || c.eq_ignore_ascii_case("global")
    }

    pub fn is_auto_tier_model(raw: &str) -> bool {
        Self::resolve_semantic_tier(raw) == "auto"
    }

    pub fn canonical_effort_label(raw: &str) -> String {
        let lower = raw.trim().to_ascii_lowercase();
        if lower == "xhigh" || lower == "x-high" || lower == "extra high" || lower == "cực cao" {
            return "XHigh".to_string();
        }
        if lower == "minimal" || lower == "tối thiểu" {
            return "Minimal".to_string();
        }
        if lower == "max" || lower == "tối đa" {
            return "Max".to_string();
        }
        if lower == "extended" || lower == "extended thinking" {
            return "Extended".to_string();
        }
        if lower == "standard" {
            return "Standard".to_string();
        }
        if lower == "med" || lower == "medium" || lower == "trung bình" {
            return "Medium".to_string();
        }
        if lower == "low" || lower == "thấp" {
            return "Low".to_string();
        }
        if lower == "high" || lower == "cao" {
            return "High".to_string();
        }
        raw.trim().to_string()
    }

    pub fn strip_effort_tag(raw: &str) -> String {
        let mut s = raw.split('(').next().unwrap_or(raw).trim().to_string();
        for suffix in [
            "xhigh", "x-high", "extra high", "minimal", "medium", "med", "high", "low", "max",
            "extended", "standard", "cực cao", "tối thiểu", "trung bình", "thấp", "cao", "tối đa",
        ] {
            let low = s.to_ascii_lowercase();
            if low.ends_with(suffix) {
                let cut = s.len() - suffix.len();
                if cut == 0 || s.as_bytes()[cut - 1].is_ascii_whitespace() {
                    s = s[..cut].trim().to_string();
                    break;
                }
            }
        }
        s
    }

    pub fn model_supports_effort(raw: &str) -> bool {
        let clean = Self::strip_effort_tag(raw);
        let prov = Self::infer_provider_from_model(&clean);
        if prov == "deepseek" {
            return false;
        }
        if prov == "claude" {
            return !clean.to_ascii_lowercase().contains("haiku");
        }
        let tier = Self::resolve_semantic_tier(&clean);
        matches!(tier, "fast" | "pro")
    }

    pub fn sanitize_model_efforts(&mut self) {
        self.model_efforts.retain(|k, v| {
            let clean_val = v.trim();
            if clean_val.is_empty() {
                return false;
            }
            let kl = k.trim().to_ascii_lowercase();
            if kl.contains("deepseek")
                || kl.contains("r1")
                || kl.contains("v3")
                || kl.contains("haiku")
                || kl == "gemini:auto"
                || kl == "gemini:ultra"
            {
                return false;
            }
            Self::model_supports_effort(&kl)
        });
    }

    /// Canonical effort memory key so Gemini model renames (`Hydrogen` -> `Helium`) share
    /// the exact same remembered thinking level (`gemini:fast`), while Neon, Auto, Claude,
    /// and DeepSeek each keep their own strict effort policy (DeepSeek & Haiku have none!).
    pub fn canonical_model_memory_key(raw: &str) -> String {
        let clean = Self::strip_effort_tag(raw);
        if !Self::model_supports_effort(&clean) {
            return String::new();
        }
        let prov = Self::infer_provider_from_model(&clean);
        if prov == "gemini" {
            let tier = Self::resolve_semantic_tier(&clean);
            return match tier {
                "fast" => "gemini:fast".to_string(),
                "pro" => "gemini:pro".to_string(),
                _ => clean.to_ascii_lowercase(),
            };
        }
        clean.to_ascii_lowercase()
    }

    pub fn format_model_with_effort(
        base_raw: &str,
        effort_raw: &str,
        mode: GeminiSessionMode,
    ) -> String {
        let base = base_raw.trim();
        let lvl = effort_raw.trim();
        let prov = Self::infer_provider_from_model(base);
        // DeepSeek uses composer toggles (DeepThink R1 + Search), NEVER Thinking Effort levels!
        if prov == "deepseek" {
            let has_search = base.to_ascii_lowercase().contains("(search)");
            let stripped = Self::strip_effort_tag(base)
                .replace("(Search)", "")
                .replace("(search)", "")
                .trim()
                .to_string();
            let clean_ds = if stripped.is_empty() {
                if base.to_ascii_lowercase().contains("r1") {
                    "DeepSeek R1".to_string()
                } else {
                    "DeepSeek V3".to_string()
                }
            } else {
                stripped
            };
            return if has_search {
                format!("{clean_ds} (Search)")
            } else {
                clean_ds
            };
        }
        if Self::is_auto_tier_model(base) {
            return "Auto".to_string();
        }
        let tier = Self::resolve_semantic_tier(base);
        if tier == "ultra" && prov == "gemini" {
            let stripped = Self::strip_effort_tag(base);
            return if stripped.eq_ignore_ascii_case("carbon") {
                "Carbon".to_string()
            } else if stripped.eq_ignore_ascii_case("4 carbon") {
                "4 Carbon".to_string()
            } else {
                stripped
            };
        }
        let lower_base = base.to_ascii_lowercase();
        if prov == "claude" && lower_base.contains("haiku") {
            return Self::strip_effort_tag(base);
        }
        if mode == GeminiSessionMode::Task && prov == "gemini" {
            return match tier {
                "fast" => {
                    if lower_base.contains("helium") {
                        "Helium".to_string()
                    } else {
                        "4 Hydrogen".to_string()
                    }
                }
                "pro" => {
                    if base.eq_ignore_ascii_case("neon") || lower_base.starts_with("neon ") {
                        "Neon".to_string()
                    } else {
                        "4 Neon".to_string()
                    }
                }
                _ => Self::strip_effort_tag(base),
            };
        }
        // If caller already passed a valid effort string like "4 Neon (High)" or "Claude Sonnet 4 (High)", preserve it
        if base.contains('(') && base.contains(')') && Self::model_supports_effort(base) {
            return base.to_string();
        }
        if tier == "fast" {
            let clean = if base.eq_ignore_ascii_case("hydrogen") || base.eq_ignore_ascii_case("4 hydrogen") {
                "4 Hydrogen"
            } else if base.eq_ignore_ascii_case("helium")
                || base.eq_ignore_ascii_case("4 helium")
                || base.eq_ignore_ascii_case("heli")
            {
                "Helium"
            } else {
                base
            };
            return if !lvl.is_empty() {
                format!("{clean} ({lvl})")
            } else {
                clean.to_string()
            };
        }
        if tier == "pro" {
            let clean = if base.eq_ignore_ascii_case("neon") || base.eq_ignore_ascii_case("4 neon") {
                if base.eq_ignore_ascii_case("neon") { "Neon" } else { "4 Neon" }
            } else {
                base
            };
            return if !lvl.is_empty() {
                format!("{clean} ({lvl})")
            } else {
                clean.to_string()
            };
        }
        if base.is_empty() {
            return if !lvl.is_empty() {
                format!("4 Neon ({lvl})")
            } else {
                "4 Neon".to_string()
            };
        }
        if Self::model_supports_effort(base) && !lvl.is_empty() {
            return format!("{base} ({lvl})");
        }
        base.to_string()
    }

    pub fn effective_global_model(&self) -> String {
        Self::format_model_with_effort(
            &self.selected_model,
            &self.thinking_level,
            self.gemini_session_mode,
        )
    }

    pub fn effective_orchestrator_model(&self) -> String {
        Self::format_model_with_effort(
            &self.orchestrator_model,
            &self.orchestrator_effort,
            self.gemini_session_mode,
        )
    }

    pub fn effective_worker_model(&self) -> String {
        let base = if self.worker_model.trim().eq_ignore_ascii_case("4 hydrogen")
            || self.worker_model.trim().eq_ignore_ascii_case("hydrogen")
        {
            "Helium"
        } else {
            self.worker_model.as_str()
        };
        Self::format_model_with_effort(
            base,
            &self.worker_effort,
            self.gemini_session_mode,
        )
    }

    pub fn effective_model_for_slot(&self, slot_id: &str) -> String {
        if self.manual_slot_models {
            if let Some(ov) = self.slot_models.get(slot_id) {
                let clean = ov.trim();
                if !Self::is_follow_policy_value(clean) {
                    return Self::format_model_with_effort(
                        clean,
                        &self.thinking_level,
                        self.gemini_session_mode,
                    );
                }
            }
        }
        self.effective_global_model()
    }

    pub fn compact_threshold_for_model(&self, model_or_provider: &str) -> usize {
        let low = model_or_provider.trim().to_ascii_lowercase();
        let val = if low.contains("deepseek") || low.contains("r1") || low.contains("v3") {
            self.context_compact_deepseek_tokens
        } else if low.contains("claude") || low.contains("sonnet") || low.contains("opus") || low.contains("haiku") {
            self.context_compact_claude_tokens
        } else {
            self.context_compact_gemini_tokens
        };
        val.clamp(16_000, 1_000_000)
    }

    pub fn infer_provider_from_model(raw: &str) -> String {
        let low = raw.trim().to_ascii_lowercase();
        if low.contains("claude")
            || low.contains("sonnet")
            || low.contains("opus")
            || low.contains("haiku")
            || low.contains("fable")
        {
            "claude".to_string()
        } else if low.contains("deepseek")
            || low.contains("deepthink")
            || low
                .split(|c: char| !c.is_ascii_alphanumeric())
                .any(|w| w == "r1" || w == "v3")
        {
            "deepseek".to_string()
        } else {
            "gemini".to_string()
        }
    }

    pub fn resolve_target_url_for_provider(provider: &str) -> &'static str {
        match provider.trim().to_ascii_lowercase().as_str() {
            "claude" => "https://claude.ai/new",
            "deepseek" => "https://chat.deepseek.com/",
            "chatgpt" => "https://chatgpt.com/",
            _ => "https://gemini.google.com/app",
        }
    }

    pub fn is_unlimited_tool_turns(&self) -> bool {
        self.max_worker_tool_turns == 0
    }

    pub fn effective_max_worker_tool_turns(&self) -> u32 {
        if self.max_worker_tool_turns == 0 {
            u32::MAX
        } else {
            self.max_worker_tool_turns
        }
    }

    pub fn apply_env_overrides(&mut self) {
        self.apply_env_overrides_with(|key| std::env::var(key).ok());
    }

    pub fn apply_env_overrides_with<F>(&mut self, mut get_env: F)
    where
        F: FnMut(&str) -> Option<String>,
    {
        for key in ["ORBIT_MAX_WORKER_TOOL_TURNS", "BLINDBOX_MAX_WORKER_TOOL_TURNS"] {
            if let Some(raw) = get_env(key) {
                if let Ok(parsed) = raw.trim().parse::<u32>() {
                    self.max_worker_tool_turns = if parsed == 0 {
                        0
                    } else {
                        parsed.clamp(1, 64)
                    };
                    break;
                }
            }
        }
    }
}

fn default_compact_gemini_tokens() -> usize {
    512_000
}

fn default_compact_deepseek_tokens() -> usize {
    256_000
}

fn default_compact_claude_tokens() -> usize {
    128_000
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SlotDefinition {
    pub slot_id: String,
    pub profile_directory: String,
    pub role: String,
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default)]
    pub proxy_url: Option<String>,
    #[serde(default = "default_priority")]
    pub priority: i32,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub target_url: Option<String>,
}

pub fn default_provider() -> String {
    "gemini".to_string()
}

pub fn infer_provider_from_url(url: Option<&str>) -> String {
    let lower = url.unwrap_or("").trim().to_ascii_lowercase();
    if lower.contains("claude.ai") {
        "claude".to_string()
    } else if lower.contains("deepseek.com") {
        "deepseek".to_string()
    } else if lower.contains("chatgpt.com") || lower.contains("chat.openai.com") {
        "chatgpt".to_string()
    } else {
        "gemini".to_string()
    }
}

fn default_priority() -> i32 {
    10
}

fn default_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SlotsConfig {
    #[serde(default)]
    pub slots: Vec<SlotDefinition>,
}

#[derive(Debug, Clone)]
pub struct RuntimeConfig {
    pub system: SystemConfig,
    pub slots: SlotsConfig,
}

impl RuntimeConfig {
    pub fn validate(&self) -> Result<(), ConfigError> {
        if self.system.window_width < 800 || self.system.window_height < 600 {
            return Err(ConfigError::Validation(
                "window_width must be >= 800 and window_height >= 600 to prevent anti-throttling layout distortion".into(),
            ));
        }
        if self.system.jitter_min_ms > self.system.jitter_max_ms {
            return Err(ConfigError::Validation(
                "jitter_min_ms cannot exceed jitter_max_ms".into(),
            ));
        }
        if self.system.max_retries == 0 {
            return Err(ConfigError::Validation(
                "max_retries must be >= 1".into(),
            ));
        }
        // v3.7.0: max_worker_tool_turns == 0 means Unlimited (∞), protected by Smart Loop Breaker.
        if self.system.max_worker_tool_turns > 64 {
            return Err(ConfigError::Validation(
                "max_worker_tool_turns must be 0 (unlimited) or 1..=64".into(),
            ));
        }
        let mut seen_ids = HashSet::new();
        let mut seen_profiles = HashSet::new();
        for slot in &self.slots.slots {
            if slot.slot_id.trim().is_empty() {
                return Err(ConfigError::Validation("slot_id cannot be empty".into()));
            }
            if slot.profile_directory.trim().is_empty() {
                return Err(ConfigError::Validation(format!(
                    "profile_directory cannot be empty for slot {}",
                    slot.slot_id
                )));
            }
            if slot.role.trim().is_empty() {
                return Err(ConfigError::Validation(format!(
                    "role cannot be empty for slot {}",
                    slot.slot_id
                )));
            }
            if !seen_ids.insert(slot.slot_id.clone()) {
                return Err(ConfigError::Validation(format!(
                    "duplicate slot_id: {}",
                    slot.slot_id
                )));
            }
            if !seen_profiles.insert(slot.profile_directory.clone()) {
                return Err(ConfigError::Validation(format!(
                    "duplicate profile_directory: {}",
                    slot.profile_directory
                )));
            }
        }
        Ok(())
    }
}

pub struct ConfigManager {
    system_path: PathBuf,
    slots_path: PathBuf,
    current: Arc<RwLock<RuntimeConfig>>,
    tx: watch::Sender<RuntimeConfig>,
    rx: watch::Receiver<RuntimeConfig>,
    _watcher: RwLock<Option<RecommendedWatcher>>,
}

impl ConfigManager {
    pub fn load(system_path: impl AsRef<Path>, slots_path: impl AsRef<Path>) -> Result<Arc<Self>, ConfigError> {
        let system_path = system_path.as_ref().to_path_buf();
        let slots_path = slots_path.as_ref().to_path_buf();
        let runtime = Self::read_and_validate(&system_path, &slots_path)?;
        let (tx, rx) = watch::channel(runtime.clone());
        Ok(Arc::new(Self {
            system_path,
            slots_path,
            current: Arc::new(RwLock::new(runtime)),
            tx,
            rx,
            _watcher: RwLock::new(None),
        }))
    }

    pub fn from_runtime(runtime: RuntimeConfig) -> Result<Arc<Self>, ConfigError> {
        runtime.validate()?;
        let (tx, rx) = watch::channel(runtime.clone());
        Ok(Arc::new(Self {
            system_path: PathBuf::from("system.toml"),
            slots_path: PathBuf::from("slots.toml"),
            current: Arc::new(RwLock::new(runtime)),
            tx,
            rx,
            _watcher: RwLock::new(None),
        }))
    }

    fn read_and_validate(system_path: &Path, slots_path: &Path) -> Result<RuntimeConfig, ConfigError> {
        let sys_str = std::fs::read_to_string(system_path).map_err(|e| ConfigError::Io {
            path: system_path.to_path_buf(),
            source: e,
        })?;
        let mut system: SystemConfig = toml::from_str(&sys_str).map_err(|e| ConfigError::Toml {
            path: system_path.to_path_buf(),
            source: e,
        })?;
        system.gemini_session_mode = GeminiSessionMode::Chat; // v3.6.2: Task (Remote) retired; always use Chat + Zero-DOM
        system.sanitize_model_efforts();
        system.apply_env_overrides();

        let slots_str = std::fs::read_to_string(slots_path).map_err(|e| ConfigError::Io {
            path: slots_path.to_path_buf(),
            source: e,
        })?;
        let slots: SlotsConfig = toml::from_str(&slots_str).map_err(|e| ConfigError::Toml {
            path: slots_path.to_path_buf(),
            source: e,
        })?;

        let runtime = RuntimeConfig { system, slots };
        runtime.validate()?;
        Ok(runtime)
    }

    pub fn get(&self) -> RuntimeConfig {
        self.current.read().expect("config lock poisoned").clone()
    }

    pub fn subscribe(&self) -> watch::Receiver<RuntimeConfig> {
        self.rx.clone()
    }

    pub fn reload(&self) -> Result<RuntimeConfig, ConfigError> {
        let next = Self::read_and_validate(&self.system_path, &self.slots_path)?;
        {
            let mut guard = self.current.write().expect("config lock poisoned");
            *guard = next.clone();
        }
        let _ = self.tx.send(next.clone());
        Ok(next)
    }

    pub fn update_system<F>(&self, mutator: F) -> Result<RuntimeConfig, ConfigError>
    where
        F: FnOnce(&mut SystemConfig),
    {
        let mut next = self.get();
        mutator(&mut next.system);
        next.validate()?;
        {
            let mut guard = self.current.write().expect("config lock poisoned");
            *guard = next.clone();
        }
        let _ = self.tx.send(next.clone());
        Ok(next)
    }

    pub fn save_system(&self, system: SystemConfig) -> Result<RuntimeConfig, ConfigError> {
        let mut next = self.get();
        next.system = system;
        next.validate()?;
        if let Some(parent) = self.system_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| ConfigError::Io {
                    path: self.system_path.clone(),
                    source: e,
                })?;
            }
        }
        if self.system_path.exists() || self.system_path.parent().map(|p| p.exists()).unwrap_or(false) {
            let toml_str = toml::to_string_pretty(&next.system)
                .map_err(|e| ConfigError::Validation(e.to_string()))?;
            let tmp = self.system_path.with_extension("toml.tmp");
            std::fs::write(&tmp, toml_str).map_err(|e| ConfigError::Io {
                path: self.system_path.clone(),
                source: e,
            })?;
            std::fs::rename(&tmp, &self.system_path).map_err(|e| ConfigError::Io {
                path: self.system_path.clone(),
                source: e,
            })?;
        }
        {
            let mut guard = self.current.write().expect("config lock poisoned");
            *guard = next.clone();
        }
        let _ = self.tx.send(next.clone());
        Ok(next)
    }

    pub fn save_slots(&self, slots: SlotsConfig) -> Result<RuntimeConfig, ConfigError> {
        let mut next = self.get();
        next.slots = slots;
        next.validate()?;
        if let Some(parent) = self.slots_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| ConfigError::Io {
                    path: self.slots_path.clone(),
                    source: e,
                })?;
            }
        }
        if self.slots_path.exists() || self.slots_path.parent().map(|p| p.exists()).unwrap_or(false) {
            let toml_str = toml::to_string_pretty(&next.slots)
                .map_err(|e| ConfigError::Validation(e.to_string()))?;
            let tmp = self.slots_path.with_extension("toml.tmp");
            std::fs::write(&tmp, toml_str).map_err(|e| ConfigError::Io {
                path: self.slots_path.clone(),
                source: e,
            })?;
            std::fs::rename(&tmp, &self.slots_path).map_err(|e| ConfigError::Io {
                path: self.slots_path.clone(),
                source: e,
            })?;
        }
        {
            let mut guard = self.current.write().expect("config lock poisoned");
            *guard = next.clone();
        }
        let _ = self.tx.send(next.clone());
        Ok(next)
    }

    pub fn start_hot_reload(self: &Arc<Self>) -> Result<(), ConfigError> {
        let mgr = Arc::clone(self);
        let sys_file = self.system_path.file_name().map(|s| s.to_os_string());
        let slots_file = self.slots_path.file_name().map(|s| s.to_os_string());

        let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            if let Ok(event) = res {
                let relevant = event.paths.iter().any(|p| {
                    let fname = p.file_name().map(|s| s.to_os_string());
                    fname == sys_file || fname == slots_file
                });
                if relevant {
                    if let Err(err) = mgr.reload() {
                        tracing::warn!(error = %err, "hot-reload config validation failed; keeping previous valid config");
                    } else {
                        tracing::info!("hot-reloaded system/slots configuration");
                    }
                }
            }
        })?;

        if let Some(parent) = self.system_path.parent() {
            if parent.exists() {
                watcher.watch(parent, RecursiveMode::NonRecursive)?;
            }
        }
        if let Some(parent) = self.slots_path.parent() {
            if parent.exists() && self.system_path.parent() != Some(parent) {
                watcher.watch(parent, RecursiveMode::NonRecursive)?;
            }
        }

        let mut guard = self._watcher.write().expect("watcher lock poisoned");
        *guard = Some(watcher);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_duplicate_slot_ids_and_profiles() {
        let mut cfg = RuntimeConfig {
            system: SystemConfig::default(),
            slots: SlotsConfig {
                slots: vec![
                    SlotDefinition {
                        slot_id: "s1".into(),
                        profile_directory: "Profile 1".into(),
                        role: "coder".into(),
                        provider: "gemini".into(),
                        proxy_url: None,
                        priority: 10,
                        enabled: true,
                        target_url: None,
                    },
                    SlotDefinition {
                        slot_id: "s1".into(),
                        profile_directory: "Profile 2".into(),
                        role: "coder".into(),
                        provider: "gemini".into(),
                        proxy_url: None,
                        priority: 10,
                        enabled: true,
                        target_url: None,
                    },
                ],
            },
        };
        assert!(cfg.validate().is_err());

        cfg.slots.slots[1].slot_id = "s2".into();
        cfg.slots.slots[1].profile_directory = "Profile 1".into();
        assert!(cfg.validate().is_err());

        cfg.slots.slots[1].profile_directory = "Profile 2".into();
        assert!(cfg.validate().is_ok());
    }

    #[test]
    fn canonical_model_memory_key_unifies_hydrogen_and_helium_and_formats_custom() {
        assert_eq!(SystemConfig::canonical_model_memory_key("4 Hydrogen (High)"), "gemini:fast");
        assert_eq!(SystemConfig::canonical_model_memory_key("Helium"), "gemini:fast");
        assert_eq!(SystemConfig::canonical_model_memory_key("Neon Medium"), "gemini:pro");
        assert_eq!(SystemConfig::canonical_model_memory_key("Claude Opus 4 (Max)"), "claude opus 4");

        let claude_fmt = SystemConfig::format_model_with_effort("Claude Opus 4", "Max", GeminiSessionMode::Chat);
        assert_eq!(claude_fmt, "Claude Opus 4 (Max)");
        let deepseek_fmt = SystemConfig::format_model_with_effort("DeepSeek R1", "High", GeminiSessionMode::Chat);
        assert_eq!(deepseek_fmt, "DeepSeek R1");

        let sys = SystemConfig::default();
        assert_eq!(sys.max_worker_tool_turns, 0);
        assert!(sys.is_unlimited_tool_turns());
        assert_eq!(sys.effective_max_worker_tool_turns(), u32::MAX);
        assert_eq!(sys.compact_threshold_for_model("Helium"), 512_000);
        assert_eq!(sys.compact_threshold_for_model("DeepSeek R1"), 256_000);
        assert_eq!(sys.compact_threshold_for_model("Claude Opus 4"), 128_000);
    }

    #[test]
    fn max_worker_tool_turns_env_override_and_validation() {
        let mut sys = SystemConfig::default();
        assert_eq!(sys.max_worker_tool_turns, 0);
        assert_eq!(sys.effective_max_worker_tool_turns(), u32::MAX);

        sys.apply_env_overrides_with(|k| match k {
            "ORBIT_MAX_WORKER_TOOL_TURNS" => Some("20".to_string()),
            _ => None,
        });
        assert_eq!(sys.max_worker_tool_turns, 20);
        assert!(!sys.is_unlimited_tool_turns());
        assert_eq!(sys.effective_max_worker_tool_turns(), 20);

        // Clamp upper bound to 64
        sys.apply_env_overrides_with(|k| match k {
            "BLINDBOX_MAX_WORKER_TOOL_TURNS" => Some("999".to_string()),
            _ => None,
        });
        assert_eq!(sys.max_worker_tool_turns, 64);

        // 0 explicitly enables Unlimited (∞)
        sys.apply_env_overrides_with(|k| match k {
            "ORBIT_MAX_WORKER_TOOL_TURNS" => Some("0".to_string()),
            _ => None,
        });
        assert_eq!(sys.max_worker_tool_turns, 0);
        assert!(sys.is_unlimited_tool_turns());

        let unlimited_cfg = RuntimeConfig {
            system: SystemConfig {
                max_worker_tool_turns: 0,
                ..SystemConfig::default()
            },
            slots: SlotsConfig::default(),
        };
        assert!(unlimited_cfg.validate().is_ok());

        let invalid_cfg = RuntimeConfig {
            system: SystemConfig {
                max_worker_tool_turns: 99,
                ..SystemConfig::default()
            },
            slots: SlotsConfig::default(),
        };
        assert!(invalid_cfg.validate().is_err());
    }
}
