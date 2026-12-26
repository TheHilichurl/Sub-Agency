use crate::bootstrap::{
    auto_provision_mcp_configs, build_single_exe_mcp_entry, check_extension_readiness_in_dir,
    default_c_drive_install_root, global_antigravity_skill_path, global_gemini_rules_path,
    provision_native_messaging, run_zero_touch_bootstrap, save_install_root,
    sync_global_antigravity_skill, sync_global_auto_mcp_rule, sync_windows_startup,
    validate_c_drive_folder, McpPatchResult, ProfileExtensionReadiness,
};
use crate::broker::compute_pool_catalog;
use crate::broker::models::{DiscoveredModel, Envelope, ProviderSummary, QuotaStatus, SlotRuntime, SlotState};
use crate::config::{
    ArchitectMode, ConfigManager, GeminiSessionMode, LoadBalancingMode, SlotDefinition,
    SlotsConfig, StorageMode, WorkerWriteMode,
};
use crate::desktop::launcher::BrowserLauncher;
use crate::desktop::profiles::{discover_chrome_profiles_in, DiscoveredProfile};
use crate::desktop::tray::OperatorController;
use crate::desktop::virtual_desktop::VirtualDesktopManager;
use crate::native_msg::{
    uninstall_native_host_registry, NativeMessagingMultiplexer, PINNED_EXTENSION_ID,
};
use eframe::egui;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

pub const CHAT_MODELS: &[&str] = &["Auto", "Helium", "Neon", "Carbon"];
pub const TASK_MODELS: &[&str] = &["Auto", "Helium", "Neon"];
pub const AVAILABLE_MODELS: &[&str] = CHAT_MODELS;
pub const AVAILABLE_THINKING_LEVELS: &[&str] = &["Low", "Medium", "High"];
pub const AVAILABLE_ROLES: &[&str] = &["coder", "architect", "debugger", "reviewer"];

fn match_discovered_model<'a>(
    catalog: &'a [DiscoveredModel],
    raw: &str,
    provider_hint: Option<&str>,
) -> Option<&'a DiscoveredModel> {
    let base = raw.split('(').next().unwrap_or(raw).trim();
    if base.is_empty() {
        return None;
    }
    let tier = crate::config::SystemConfig::resolve_semantic_tier(base);
    // Exact name/id match first (scoped by provider hint if given)
    if let Some(m) = catalog.iter().find(|m| {
        provider_hint.map(|p| m.provider == p).unwrap_or(true)
            && (m.name.eq_ignore_ascii_case(base) || m.id.eq_ignore_ascii_case(base))
    }) {
        return Some(m);
    }
    // Alias match (e.g. legacy "4 Hydrogen" -> live "Helium")
    if let Some(m) = catalog.iter().find(|m| {
        provider_hint.map(|p| m.provider == p).unwrap_or(true)
            && m.aliases.iter().any(|a| a.eq_ignore_ascii_case(base))
    }) {
        return Some(m);
    }
    // Semantic tier match (e.g. "Hydrogen High" -> live "fast" model in same provider)
    if tier != "custom" {
        if let Some(m) = catalog.iter().find(|m| {
            provider_hint.map(|p| m.provider == p).unwrap_or(true)
                && m.tier.as_deref() == Some(tier)
        }) {
            return Some(m);
        }
    }
    None
}

#[allow(dead_code)]
fn format_catalog_entry_label(m: &DiscoveredModel, multi_provider: bool) -> String {
    let prov_prefix = if multi_provider {
        match m.provider.as_str() {
            "gemini" => "[Gemini] ",
            "claude" => "[Claude] ",
            "deepseek" => "[DeepSeek] ",
            "chatgpt" => "[ChatGPT] ",
            _ => "[Web] ",
        }
    } else {
        ""
    };
    let name = if m.display_name.is_empty() { &m.name } else { &m.display_name };
    match m.subtitle.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(sub) => format!("{prov_prefix}{sub} • {name}"),
        None => format!("{prov_prefix}{name}"),
    }
}

// True Dark Obsidian / Graphite Palette (v4.1.0 — crisp neutral dark surfaces & punchy WCAG-AA controls)
const BG_ONYX: egui::Color32 = egui::Color32::from_rgb(9, 10, 13);
const PANEL_ONYX: egui::Color32 = egui::Color32::from_rgb(14, 16, 21);
const CARD_ONYX: egui::Color32 = egui::Color32::from_rgb(19, 22, 29);
const SUBCARD_ONYX: egui::Color32 = egui::Color32::from_rgb(25, 29, 38);
const EXTREME_ONYX: egui::Color32 = egui::Color32::from_rgb(11, 13, 17);
const FAINT_ONYX: egui::Color32 = egui::Color32::from_rgb(23, 27, 35);
const BORDER_AMETHYST: egui::Color32 = egui::Color32::from_rgb(44, 51, 66);
const BORDER_MODAL: egui::Color32 = egui::Color32::from_rgb(66, 77, 98);
const BORDER_HOVER: egui::Color32 = egui::Color32::from_rgb(96, 165, 250);
const BTN_BORDER: egui::Color32 = egui::Color32::from_rgb(58, 67, 86);
const BTN_IDLE: egui::Color32 = egui::Color32::from_rgb(32, 37, 48);
const BTN_HOVER: egui::Color32 = egui::Color32::from_rgb(44, 51, 66);
const BTN_ACTIVE: egui::Color32 = egui::Color32::from_rgb(56, 66, 86);
const ACCENT_PURPLE: egui::Color32 = egui::Color32::from_rgb(37, 99, 235);
const ACCENT_LAVENDER: egui::Color32 = egui::Color32::from_rgb(147, 197, 253);
const ACCENT_VIOLET_SOFT: egui::Color32 = egui::Color32::from_rgb(96, 165, 250);
const TEXT_BRIGHT: egui::Color32 = egui::Color32::from_rgb(255, 255, 255);
const TEXT_PRIMARY: egui::Color32 = egui::Color32::from_rgb(241, 245, 249);
const TEXT_MUTED: egui::Color32 = egui::Color32::from_rgb(148, 163, 184);
const STATUS_OK: egui::Color32 = egui::Color32::from_rgb(34, 197, 94);
const STATUS_OK_DARK: egui::Color32 = egui::Color32::from_rgb(22, 163, 74);
const STATUS_OK_RIM: egui::Color32 = egui::Color32::from_rgb(74, 222, 128);
const STATUS_WARN: egui::Color32 = egui::Color32::from_rgb(245, 158, 11);
const STATUS_DANGER: egui::Color32 = egui::Color32::from_rgb(239, 68, 68);
const STATUS_DANGER_DARK: egui::Color32 = egui::Color32::from_rgb(220, 38, 38);
const STATUS_DANGER_RIM: egui::Color32 = egui::Color32::from_rgb(248, 113, 113);

#[derive(Clone)]
pub struct NativeUiControl {
    show_requested: Arc<AtomicBool>,
    shutdown_requested: Arc<AtomicBool>,
    window_hidden: Arc<AtomicBool>,
    repaint_ctx: Arc<StdMutex<Option<egui::Context>>>,
    wake_signal: Arc<(StdMutex<()>, std::sync::Condvar)>,
}

impl Default for NativeUiControl {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeUiControl {
    pub fn new() -> Self {
        Self {
            show_requested: Arc::new(AtomicBool::new(false)),
            shutdown_requested: Arc::new(AtomicBool::new(false)),
            window_hidden: Arc::new(AtomicBool::new(false)),
            repaint_ctx: Arc::new(StdMutex::new(None)),
            wake_signal: Arc::new((StdMutex::new(()), std::sync::Condvar::new())),
        }
    }

    pub fn request_show_window(&self) {
        self.window_hidden.store(false, Ordering::SeqCst);
        self.show_requested.store(true, Ordering::SeqCst);
        self.wake_signal.1.notify_all();
        // Windows never dispatches WM_PAINT to a hidden (WS_VISIBLE == 0) HWND, so calling
        // wake_eframe_window_on_show(true) reveals + invalidates the eframe window while
        // `window_hidden == false` & `show_requested == true` ensure update() paints immediately.
        let _ = crate::desktop::tray::wake_eframe_window_on_show(true);
        if let Some(ctx) = self.repaint_ctx.lock().ok().and_then(|g| g.clone()) {
            ctx.request_repaint();
        }
    }

    pub fn wait_until_show_or_shutdown(&self) -> bool {
        let mut guard = self
            .wake_signal
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        while !self.show_requested.load(Ordering::SeqCst)
            && !self.shutdown_requested.load(Ordering::SeqCst)
        {
            guard = self
                .wake_signal
                .1
                .wait(guard)
                .unwrap_or_else(|e| e.into_inner());
        }
        if self.shutdown_requested.load(Ordering::SeqCst) {
            return false;
        }
        self.show_requested.store(false, Ordering::SeqCst);
        self.window_hidden.store(false, Ordering::SeqCst);
        true
    }

    pub fn set_window_hidden(&self, hidden: bool) {
        self.window_hidden.store(hidden, Ordering::SeqCst);
    }

    pub fn is_window_hidden(&self) -> bool {
        self.window_hidden.load(Ordering::SeqCst)
    }

    pub fn request_shutdown(&self) {
        self.shutdown_requested.store(true, Ordering::SeqCst);
        self.wake_signal.1.notify_all();
        if let Some(ctx) = self.repaint_ctx.lock().ok().and_then(|g| g.clone()) {
            ctx.request_repaint();
        }
    }

    fn attach_ctx(&self, ctx: &egui::Context) {
        if let Ok(mut guard) = self.repaint_ctx.lock() {
            *guard = Some(ctx.clone());
        }
    }
}

#[derive(Debug, Clone)]
pub struct AddProfileParams {
    pub profile_directory: String,
    pub slot_id: Option<String>,
    pub role: String,
    pub priority: i32,
    pub proxy_url: Option<String>,
    pub target_url: String,
    pub preferred_model: Option<String>,
}

#[derive(Debug, Clone)]
pub struct BridgeSnapshot {
    pub master_switch: bool,
    pub architect_mode: ArchitectMode,
    pub storage_mode: StorageMode,
    pub load_balancing_mode: LoadBalancingMode,
    pub worker_write_mode: WorkerWriteMode,
    pub allow_worker_shell: bool,
    pub smart_quota_routing: bool,
    pub quota_auto_reset_tracker: bool,
    pub max_worker_tool_turns: u32,
    pub hide_chrome_windows: bool,
    pub zero_dom_mode: bool,
    pub notify_on_complete: bool,
    pub completion_sound: bool,
    pub start_with_windows: bool,
    pub chrome_detected: bool,
    pub gemini_session_mode: GeminiSessionMode,
    pub selected_model: String,
    pub thinking_level: String,
    pub effective_model: String,
    pub manual_slot_models: bool,
    pub slot_models: std::collections::BTreeMap<String, String>,
    pub available_models: Vec<DiscoveredModel>,
    pub providers: Vec<ProviderSummary>,
    pub asset_diet_enabled: bool,
    pub auto_launch_chrome: bool,
    pub auto_mcp_delegation: bool,
    pub quota_refresh_interval_sec: u64,
    pub drive_sync_dir: String,
    pub drive_account: String,
    pub slots: Vec<SlotRuntime>,
    pub jobs: Vec<Envelope>,
    pub readiness: Vec<ProfileExtensionReadiness>,
    pub discovered_profiles: Vec<DiscoveredProfile>,
}

/// Reusable headless controller shared between the egui desktop window and automated tests.
#[derive(Clone)]
pub struct BridgeUiService {
    pub bridge_root: PathBuf,
    pub runtime: tokio::runtime::Handle,
    pub controller: Arc<OperatorController>,
    pub config: Arc<ConfigManager>,
    pub mux: Arc<NativeMessagingMultiplexer>,
    pub shutdown_tx: tokio::sync::watch::Sender<bool>,
}

static APP_RESTARTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static APP_QUITTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

struct DiskProbeCache {
    refreshed_at: std::time::Instant,
    readiness: Vec<ProfileExtensionReadiness>,
    discovered_profiles: Vec<DiscoveredProfile>,
    chrome_detected: bool,
}

fn disk_probe_cache() -> &'static StdMutex<Option<DiskProbeCache>> {
    static CACHE: std::sync::OnceLock<StdMutex<Option<DiskProbeCache>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(None))
}

fn invalidate_disk_probe_cache() {
    if let Ok(mut g) = disk_probe_cache().lock() {
        *g = None;
    }
}

impl BridgeUiService {
    pub fn snapshot(&self) -> BridgeSnapshot {
        let rt_cfg = self.config.get();
        let sys = rt_cfg.system.clone();
        let (slots, jobs) = self.runtime.block_on(async {
            let s = self.controller.broker().list_slots().await;
            let j = self.controller.broker().list_jobs().await;
            (s, j)
        });
        let cached = {
            let guard = disk_probe_cache().lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().and_then(|c| {
                if c.refreshed_at.elapsed() < std::time::Duration::from_secs(12) {
                    Some((
                        c.readiness.clone(),
                        c.discovered_profiles.clone(),
                        c.chrome_detected,
                    ))
                } else {
                    None
                }
            })
        };
        let (readiness, discovered_profiles, chrome_detected) = match cached {
            Some(triple) => triple,
            None => {
                let ud = self.resolve_chrome_user_data_dir();
                let r = check_extension_readiness_in_dir(&rt_cfg.slots.slots, ud.as_deref());
                let dp = ud
                    .as_deref()
                    .map(discover_chrome_profiles_in)
                    .unwrap_or_default();
                let cd =
                    BrowserLauncher::detect_browser_executable(&sys.browser_executable).is_ok();
                if let Ok(mut guard) = disk_probe_cache().lock() {
                    *guard = Some(DiskProbeCache {
                        refreshed_at: std::time::Instant::now(),
                        readiness: r.clone(),
                        discovered_profiles: dp.clone(),
                        chrome_detected: cd,
                    });
                }
                (r, dp, cd)
            }
        };
        let mut readiness = readiness;
        for r in &mut readiness {
            if let Some(live) = slots
                .iter()
                .find(|s| s.slot_id == r.slot_id || s.profile_directory == r.profile_directory)
            {
                if live.state != SlotState::Offline && !r.installed {
                    r.installed = true;
                    r.status_label = "Ready (Connected)".to_string();
                }
            }
        }
        let slots_map: std::collections::BTreeMap<String, SlotRuntime> =
            slots.iter().map(|s| (s.slot_id.clone(), s.clone())).collect();
        let (available_models, providers) = compute_pool_catalog(&slots_map, &rt_cfg.slots.slots);
        let effective_model = sys.effective_global_model();
        BridgeSnapshot {
            master_switch: sys.master_switch,
            architect_mode: sys.architect_mode,
            storage_mode: sys.storage_mode,
            load_balancing_mode: sys.load_balancing_mode,
            worker_write_mode: sys.worker_write_mode,
            allow_worker_shell: sys.allow_worker_shell,
            smart_quota_routing: sys.smart_quota_routing,
            quota_auto_reset_tracker: sys.quota_auto_reset_tracker,
            max_worker_tool_turns: sys.max_worker_tool_turns,
            hide_chrome_windows: sys.hide_chrome_windows,
            zero_dom_mode: sys.zero_dom_mode,
            notify_on_complete: sys.notify_on_complete,
            completion_sound: sys.completion_sound,
            start_with_windows: sys.start_with_windows,
            chrome_detected,
            gemini_session_mode: sys.gemini_session_mode,
            selected_model: sys.selected_model,
            thinking_level: sys.thinking_level,
            effective_model,
            manual_slot_models: sys.manual_slot_models,
            slot_models: sys.slot_models,
            available_models,
            providers,
            asset_diet_enabled: sys.asset_diet_enabled,
            auto_launch_chrome: sys.auto_launch_chrome,
            auto_mcp_delegation: sys.auto_mcp_delegation,
            quota_refresh_interval_sec: sys.quota_refresh_interval_sec,
            drive_sync_dir: sys.drive_sync_dir,
            drive_account: sys.drive_account,
            slots,
            jobs,
            readiness,
            discovered_profiles,
        }
    }

    pub fn resolve_chrome_user_data_dir(&self) -> Option<PathBuf> {
        let configured = self.config.get().system.browser_user_data_dir;
        if !configured.trim().is_empty() {
            return Some(PathBuf::from(configured.trim()));
        }
        BrowserLauncher::default_chrome_user_data_dir()
    }

    pub fn extension_dir(&self) -> PathBuf {
        self.bridge_root.join("extension")
    }

    pub fn sanitize_slot_id(profile_dir: &str) -> String {
        let clean: String = profile_dir
            .to_ascii_lowercase()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        let trimmed = clean.trim_matches('_');
        if trimmed.is_empty() {
            format!("slot_chrome_{}", ulid::Ulid::new())
        } else {
            format!("slot_chrome_{trimmed}")
        }
    }

    pub fn add_chrome_profile(&self, params: AddProfileParams) -> Result<SlotDefinition, String> {
        let prof_dir = params.profile_directory.trim().to_string();
        if prof_dir.is_empty() {
            return Err("Chrome profile directory name cannot be empty".into());
        }
        let mut current = self.config.get().slots.slots;
        if current.iter().any(|s| s.profile_directory == prof_dir) {
            return Err(format!("Profile '{prof_dir}' is already configured"));
        }

        let mut desired_id = params
            .slot_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| Self::sanitize_slot_id(&prof_dir));

        if current.iter().any(|s| s.slot_id == desired_id) {
            desired_id = format!("{}_{}", desired_id, current.len() + 1);
        }

        let resolved_url = if params.target_url.trim().is_empty() {
            "https://gemini.google.com/app".to_string()
        } else {
            params.target_url.trim().to_string()
        };
        let new_slot = SlotDefinition {
            slot_id: desired_id.clone(),
            profile_directory: prof_dir,
            role: if params.role.trim().is_empty() {
                "coder".into()
            } else {
                params.role.trim().to_string()
            },
            provider: crate::config::infer_provider_from_url(Some(&resolved_url)),
            proxy_url: params
                .proxy_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            priority: params.priority,
            enabled: true,
            target_url: Some(resolved_url),
        };

        current.push(new_slot.clone());
        let rt = self
            .config
            .save_slots(SlotsConfig { slots: current })
            .map_err(|e| e.to_string())?;

        if let Some(model) = params
            .preferred_model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty() && !m.eq_ignore_ascii_case("global"))
        {
            let mut sys = self.config.get().system;
            sys.slot_models.insert(desired_id, model.to_string());
            let _ = self.config.save_system(sys);
        }

        self.runtime.block_on(async {
            self.controller.broker().sync_slots_from_config(&rt).await;
        });
        Ok(new_slot)
    }

    pub fn delete_slot(&self, slot_id: &str) -> Result<(), String> {
        let mut current = self.config.get().slots.slots;
        let before = current.len();
        current.retain(|s| s.slot_id != slot_id);
        if current.len() == before {
            return Err(format!("Slot '{slot_id}' not found"));
        }
        let rt = self
            .config
            .save_slots(SlotsConfig { slots: current })
            .map_err(|e| e.to_string())?;
        let mut sys = self.config.get().system;
        if sys.slot_models.remove(slot_id).is_some() {
            let _ = self.config.save_system(sys);
        }
        self.runtime.block_on(async {
            self.controller.broker().sync_slots_from_config(&rt).await;
        });
        Ok(())
    }

    pub fn toggle_slot(&self, slot_id: &str) -> Result<bool, String> {
        let mut current = self.config.get().slots.slots;
        let Some(item) = current.iter_mut().find(|s| s.slot_id == slot_id) else {
            return Err(format!("Slot '{slot_id}' not found"));
        };
        item.enabled = !item.enabled;
        let next_en = item.enabled;
        let rt = self
            .config
            .save_slots(SlotsConfig { slots: current })
            .map_err(|e| e.to_string())?;
        self.runtime.block_on(async {
            self.controller.broker().sync_slots_from_config(&rt).await;
        });
        Ok(next_en)
    }

    pub fn set_master_switch(&self, enabled: bool) -> Result<(), String> {
        self.runtime.block_on(async {
            self.controller
                .set_master_switch(enabled)
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        })
    }

    pub fn set_selected_model(&self, model: &str) -> Result<(), String> {
        let cur = self.config.get().system.thinking_level;
        self.set_selected_model_and_effort(model, &cur)
    }

    pub fn set_gemini_session_mode(&self, mode: GeminiSessionMode) -> Result<(), String> {
        let mut sys = self.config.get().system;
        sys.gemini_session_mode = mode;
        let cur_tier = crate::config::SystemConfig::resolve_semantic_tier(&sys.selected_model);
        if mode == GeminiSessionMode::Task && cur_tier != "fast" && cur_tier != "pro" {
            sys.selected_model = "4 Neon".to_string();
        }
        sys.slot_models.clear();
        let effective = sys.effective_global_model();
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        self.runtime.block_on(async {
            let _ = self
                .controller
                .broker()
                .broadcast_selected_model(&effective)
                .await;
        });
        Ok(())
    }

    pub fn set_selected_model_and_effort(&self, model: &str, effort: &str) -> Result<(), String> {
        let clean = if model.trim().is_empty() {
            "Auto".to_string()
        } else {
            model.trim().to_string()
        };
        let clean_effort = if effort.trim().is_empty() {
            "High".to_string()
        } else {
            effort.trim().to_string()
        };
        let mut sys = self.config.get().system;
        sys.selected_model = clean.clone();
        sys.thinking_level = clean_effort.clone();
        sys.orchestrator_model = clean;
        sys.orchestrator_effort = clean_effort;
        if !sys.manual_slot_models {
            sys.slot_models.clear();
        }
        let effective = sys.effective_global_model();
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        self.runtime.block_on(async {
            let _ = self
                .controller
                .broker()
                .broadcast_selected_model(&effective)
                .await;
        });
        Ok(())
    }

    pub fn set_manual_slot_models(&self, manual: bool) -> Result<(), String> {
        let mut sys = self.config.get().system;
        sys.manual_slot_models = manual;
        let effective = sys.effective_global_model();
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        self.runtime.block_on(async {
            let _ = self
                .controller
                .broker()
                .broadcast_selected_model(&effective)
                .await;
        });
        Ok(())
    }

    pub fn toggle_quota_auto_reset_tracker(&self) -> Result<bool, String> {
        let mut sys = self.config.get().system;
        sys.quota_auto_reset_tracker = !sys.quota_auto_reset_tracker;
        let val = sys.quota_auto_reset_tracker;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        Ok(val)
    }

    pub fn set_max_worker_tool_turns(&self, max_turns: u32) -> Result<u32, String> {
        let mut sys = self.config.get().system;
        let clamped = if max_turns == 0 { 0 } else { max_turns.clamp(1, 64) };
        sys.max_worker_tool_turns = clamped;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        Ok(clamped)
    }

    pub fn cancel_slot_job(&self, job_id: &str) -> Result<(), String> {
        let jid = job_id.to_string();
        self.runtime.block_on(async {
            let _ = self.controller.broker().cancel_job(vec![jid]).await;
        });
        Ok(())
    }

    pub fn set_slot_model(&self, slot_id: &str, model: Option<&str>) -> Result<(), String> {
        let mut sys = self.config.get().system;
        let effective = match model
            .map(str::trim)
            .filter(|s| !crate::config::SystemConfig::is_follow_policy_value(s))
        {
            Some(m) => {
                sys.slot_models.insert(slot_id.to_string(), m.to_string());
                m.to_string()
            }
            None => {
                sys.slot_models.remove(slot_id);
                sys.effective_global_model()
            }
        };
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        self.runtime.block_on(async {
            let _ = self
                .controller
                .broker()
                .apply_slot_model(slot_id, &effective)
                .await;
        });
        Ok(())
    }

    pub fn close_setup_window(&self, slot_id: &str) -> Result<(), String> {
        self.runtime
            .block_on(async { self.controller.broker().close_setup_window(slot_id).await })
    }

    pub fn set_load_balancing_mode(&self, mode: LoadBalancingMode) -> Result<(), String> {
        let mut sys = self.config.get().system;
        sys.load_balancing_mode = mode;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_quota_refresh_interval(&self, sec: u64) -> Result<(), String> {
        let mut sys = self.config.get().system;
        sys.quota_refresh_interval_sec = sec;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn toggle_auto_launch_chrome(&self) -> Result<bool, String> {
        let mut sys = self.config.get().system;
        sys.auto_launch_chrome = !sys.auto_launch_chrome;
        let val = sys.auto_launch_chrome;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        if val && self.config.get().system.master_switch {
            self.runtime.block_on(async {
                self.controller.broker().schedule_ready_jobs().await;
            });
        }
        Ok(val)
    }

    pub fn toggle_asset_diet(&self) -> Result<bool, String> {
        let mut sys = self.config.get().system;
        sys.asset_diet_enabled = !sys.asset_diet_enabled;
        let val = sys.asset_diet_enabled;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        self.runtime.block_on(async {
            self.mux.broadcast_asset_diet(val).await;
        });
        Ok(val)
    }

    pub fn toggle_auto_mcp_delegation(&self) -> Result<bool, String> {
        let mut sys = self.config.get().system;
        sys.auto_mcp_delegation = !sys.auto_mcp_delegation;
        let val = sys.auto_mcp_delegation;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        if std::env::var("BLINDBOX_SKIP_HOST_PROVISION").ok().as_deref() != Some("1") {
            if let Some(rules_path) = global_gemini_rules_path() {
                sync_global_auto_mcp_rule(&rules_path, val).map_err(|e| e.to_string())?;
            }
            if let Some(skill_path) = global_antigravity_skill_path() {
                sync_global_antigravity_skill(&skill_path, val).map_err(|e| e.to_string())?;
            }
        }
        Ok(val)
    }

    pub fn toggle_hide_chrome_windows(&self) -> Result<bool, String> {
        let mut sys = self.config.get().system;
        sys.hide_chrome_windows = !sys.hide_chrome_windows;
        let next = sys.hide_chrome_windows;
        let width = sys.window_width;
        let height = sys.window_height;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        VirtualDesktopManager::set_all_gemini_windows_hidden(next, width, height);
        Ok(next)
    }

    pub fn toggle_zero_dom_mode(&self) -> Result<bool, String> {
        let mut sys = self.config.get().system;
        sys.zero_dom_mode = !sys.zero_dom_mode;
        let next = sys.zero_dom_mode;
        let eff = sys.effective_global_model();
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        let ctrl = Arc::clone(&self.controller);
        self.runtime.spawn(async move {
            let _ = ctrl.broker().broadcast_selected_model(&eff).await;
        });
        Ok(next)
    }

    pub fn toggle_worker_write_mode(&self) -> Result<WorkerWriteMode, String> {
        let mut sys = self.config.get().system;
        let next = match sys.worker_write_mode {
            WorkerWriteMode::AutonomousCrud => WorkerWriteMode::Staged,
            WorkerWriteMode::Staged => WorkerWriteMode::AutonomousCrud,
        };
        sys.worker_write_mode = next;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        Ok(next)
    }

    pub fn toggle_allow_worker_shell(&self) -> Result<bool, String> {
        let mut sys = self.config.get().system;
        sys.allow_worker_shell = !sys.allow_worker_shell;
        let next = sys.allow_worker_shell;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        Ok(next)
    }

    pub fn toggle_smart_quota_routing(&self) -> Result<bool, String> {
        let mut sys = self.config.get().system;
        sys.smart_quota_routing = !sys.smart_quota_routing;
        let next = sys.smart_quota_routing;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        Ok(next)
    }

    pub fn toggle_notify_on_complete(&self) -> Result<bool, String> {
        let mut sys = self.config.get().system;
        sys.notify_on_complete = !sys.notify_on_complete;
        let next = sys.notify_on_complete;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        Ok(next)
    }

    pub fn toggle_completion_sound(&self) -> Result<bool, String> {
        let mut sys = self.config.get().system;
        sys.completion_sound = !sys.completion_sound;
        let next = sys.completion_sound;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        Ok(next)
    }

    pub fn toggle_start_with_windows(&self) -> Result<bool, String> {
        let mut sys = self.config.get().system;
        sys.start_with_windows = !sys.start_with_windows;
        let next = sys.start_with_windows;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        if std::env::var("BLINDBOX_SKIP_HOST_PROVISION").ok().as_deref() != Some("1") {
            let exe_path = std::env::current_exe()
                .unwrap_or_else(|_| self.bridge_root.join("OrbitAgents.exe"));
            let installed = self.bridge_root.join("OrbitAgents.exe");
            let target = if installed.is_file() { installed } else { exe_path };
            sync_windows_startup(&target, next).map_err(|e| e.to_string())?;
        }
        Ok(next)
    }

    pub fn re_run_auto_setup(&self) -> Result<String, String> {
        let exe_path = std::env::current_exe()
            .unwrap_or_else(|_| self.bridge_root.join("Sub-Agents_Bridge.exe"));
        let skip = std::env::var("BLINDBOX_SKIP_HOST_PROVISION").ok().as_deref() == Some("1");
        let report =
            run_zero_touch_bootstrap(&self.bridge_root, &exe_path, skip).map_err(|e| e.to_string())?;
        let patched_ok = report.mcp_patched_files.iter().filter(|r| r.patched).count();
        Ok(format!(
            "Plug & Play Repair OK at {} (assets: {}, MCP: {}/{}, Chrome Host & GEMINI.md Ready)",
            report.app_data_dir.display(),
            report.assets_updated,
            patched_ok,
            report.mcp_patched_files.len()
        ))
    }

    pub fn set_drive_config(&self, sync_dir: &str, account: &str) -> Result<(), String> {
        let clean_dir = sync_dir.trim();
        if clean_dir.is_empty() {
            return Err("Google Drive sync folder path cannot be empty".into());
        }
        std::fs::create_dir_all(clean_dir)
            .map_err(|e| format!("Failed to access/create folder '{clean_dir}': {e}"))?;
        let mut sys = self.config.get().system;
        sys.drive_sync_dir = clean_dir.to_string();
        sys.drive_account = account.trim().to_string();
        sys.storage_mode = StorageMode::DriveSyncBridge;
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn toggle_architect_mode(&self) -> Result<ArchitectMode, String> {
        self.controller
            .toggle_architect_mode()
            .map_err(|e| e.to_string())
    }

    pub fn toggle_storage_mode(&self) -> Result<StorageMode, String> {
        self.controller
            .toggle_storage_mode()
            .map_err(|e| e.to_string())
    }

    pub fn release_quarantine(&self, slot_id: &str) -> Result<(), String> {
        self.runtime.block_on(async {
            self.controller
                .release_quarantine(slot_id)
                .await
                .map_err(|e| e.to_string())
        })
    }

    pub fn probe_slot_quota(&self, slot_id: &str) -> Result<(), String> {
        self.runtime
            .block_on(async { self.mux.request_quota_probe(slot_id, true).await })
    }

    pub fn refresh_all_quotas(&self) -> usize {
        self.runtime
            .block_on(async { self.controller.broker().probe_all_online_quotas(true).await })
    }

    pub fn launch_setup_chrome_for_profile(
        &self,
        profile_directory: &str,
        target_url: Option<&str>,
    ) -> Result<(), String> {
        let user_data_dir = self
            .resolve_chrome_user_data_dir()
            .ok_or_else(|| "Google Chrome User Data directory not found".to_string())?;
        let ext_installed = crate::bootstrap::check_profile_extension_installed(
            &user_data_dir,
            profile_directory.trim(),
            PINNED_EXTENSION_ID,
        );
        let base_target = target_url
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("https://gemini.google.com/app");
        let base_clean = base_target.split('#').next().unwrap_or(base_target);
        let bind_target = format!(
            "{base_clean}#subagents_profile={}",
            url_encode_component(profile_directory.trim())
        );
        // v2.5.0 Multi-Provider Profile Setup: open Setup Guide + Extensions (if needed) +
        // Gemini + Claude + DeepSeek in ONE Chrome window so users configure all accounts cleanly.
        let mut urls: Vec<String> = Vec::with_capacity(5);
        let guide_path = if self.bridge_root.join("setup-guide.html").is_file() {
            Some(self.bridge_root.join("setup-guide.html"))
        } else {
            let cfg_guide = self.bridge_root.join("config").join("setup-guide.html");
            if cfg_guide.is_file() {
                Some(cfg_guide)
            } else {
                None
            }
        };
        if let Some(gp) = guide_path {
            let ext_str = self.extension_dir().to_string_lossy().replace("\\\\?\\", "");
            let mut path_str = gp.to_string_lossy().replace("\\\\?\\", "").replace('\\', "/");
            path_str = path_str.replace(' ', "%20").replace('#', "%23");
            let file_url = if path_str.starts_with('/') {
                format!("file://{path_str}")
            } else {
                format!("file:///{path_str}")
            };
            let installed_flag = if ext_installed { "1" } else { "0" };
            urls.push(format!(
                "{file_url}?ext={}&profile={}&installed={installed_flag}",
                url_encode_component(&ext_str),
                url_encode_component(profile_directory.trim()),
            ));
        }
        if !ext_installed {
            urls.push("chrome://extensions".to_string());
        }
        urls.push(bind_target);
        urls.push("https://claude.ai".to_string());
        urls.push("https://chat.deepseek.com".to_string());
        let sys = self.config.get().system;
        BrowserLauncher::launch_setup_chrome(&sys, &user_data_dir, profile_directory, &urls)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    pub fn register_chrome_native_host(&self) -> Result<PathBuf, String> {
        let exe_path = std::env::current_exe()
            .unwrap_or_else(|_| self.bridge_root.join("Sub-Agents_Bridge.exe"));
        provision_native_messaging(&self.bridge_root, &exe_path, true).map_err(|e| e.to_string())
    }

    pub fn unregister_chrome_native_host(&self) -> Result<(), String> {
        uninstall_native_host_registry().map_err(|e| e.to_string())
    }

    pub fn install_vscode_sidebar(&self) -> Result<PathBuf, String> {
        crate::bootstrap::install_vscode_sidebar_extension().map_err(|e| e.to_string())
    }

    pub fn patch_antigravity_mcp(&self) -> Vec<McpPatchResult> {
        let exe_path = std::env::current_exe()
            .unwrap_or_else(|_| self.bridge_root.join("Sub-Agents_Bridge.exe"));
        auto_provision_mcp_configs(&exe_path)
    }

    pub fn build_mcp_snippet_json(&self) -> String {
        let exe_path = std::env::current_exe()
            .unwrap_or_else(|_| self.bridge_root.join("Sub-Agents_Bridge.exe"));
        let snippet: Value = json!({
            "mcpServers": {
                "blindbox-broker": build_single_exe_mcp_entry(&exe_path)
            }
        });
        serde_json::to_string_pretty(&snippet).unwrap_or_default()
    }

    pub fn read_recent_logs(&self, max_lines: usize) -> Vec<String> {
        let log_path = self.bridge_root.join("logs").join("bridge.jsonl");
        let Ok(txt) = std::fs::read_to_string(log_path) else {
            return Vec::new();
        };
        let mut lines: Vec<String> = txt.lines().rev().take(max_lines).map(str::to_string).collect();
        lines.reverse();
        lines
    }

    pub fn request_app_quit(&self) {
        if APP_RESTARTING.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        if APP_QUITTING.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let _ = std::fs::write(self.bridge_root.join("manual_quit.flag"), b"1");
        let _ = std::fs::remove_file(self.bridge_root.join("restarting.flag"));
        // NEVER block_on() on the Win32/egui GUI thread — close Chrome windows asynchronously with a tight timeout!
        let broker = Arc::clone(self.controller.broker());
        let shutdown_tx = self.shutdown_tx.clone();
        self.runtime.spawn(async move {
            let _ = tokio::time::timeout(
                std::time::Duration::from_millis(350),
                broker.close_all_worker_windows(),
            )
            .await;
            let _ = shutdown_tx.send(true);
        });
        // Hard-exit safety watchdog so Windows OpenGL/eframe teardown can NEVER hang or crash
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_millis(1600));
            std::process::exit(0);
        });
    }

    /// Cleanly restarts OrbitAgents using a pure native Rust `--relaunch-after <pid>` helper
    /// (zero PowerShell overhead, zero Win32 flag conflicts, zero GUI thread blocking!).
    pub fn request_app_restart(&self) {
        if APP_RESTARTING.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let _ = std::fs::remove_file(self.bridge_root.join("manual_quit.flag"));
        let restarting_flag = self.bridge_root.join("restarting.flag");
        let _ = std::fs::write(&restarting_flag, b"1");

        // Close Chrome windows asynchronously (never block the GUI thread!)
        let broker = Arc::clone(self.controller.broker());
        self.runtime.spawn(async move {
            let _ = tokio::time::timeout(
                std::time::Duration::from_millis(350),
                broker.close_all_worker_windows(),
            )
            .await;
        });

        let cur_exe = std::env::current_exe()
            .unwrap_or_else(|_| self.bridge_root.join("OrbitAgents.exe"));
        let installed_exe = self.bridge_root.join("OrbitAgents.exe");
        let mut launch_exe = cur_exe.clone();

        // Pick whichever binary on disk has the newest modified timestamp
        let mtime = |p: &Path| {
            std::fs::metadata(p)
                .and_then(|m| m.modified())
                .ok()
        };
        let mut candidates: Vec<PathBuf> = vec![cur_exe.clone()];
        if installed_exe.is_file() && installed_exe != cur_exe {
            candidates.push(installed_exe);
        }
        if let Some(parent) = cur_exe.parent() {
            if let Ok(entries) = std::fs::read_dir(parent) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                        let lower = name.to_ascii_lowercase();
                        if lower.starts_with("orbitagents_v") && lower.ends_with(".exe") && p.is_file() {
                            candidates.push(p);
                        }
                    }
                }
            }
        }
        let mut best_tm = mtime(&launch_exe);
        for cand in candidates {
            if let Some(tm) = mtime(&cand) {
                if best_tm.map(|b| tm > b).unwrap_or(true) {
                    best_tm = Some(tm);
                    launch_exe = cand;
                }
            }
        }

        let cur_pid = std::process::id();
        let mut cmd = std::process::Command::new(&launch_exe);
        cmd.args(["--relaunch-after", &cur_pid.to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        if let Some(dir) = launch_exe.parent() {
            cmd.current_dir(dir);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let _ = cmd.spawn();

        let _ = self.shutdown_tx.send(true);
        // Hard-exit safety watchdog so Windows OpenGL/eframe teardown never hangs or leaves a crashed zombie!
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_millis(1200));
            std::process::exit(0);
        });
    }
}

fn url_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn configure_vietnamese_fonts(ctx: &egui::Context) {
    let candidates = [
        r"C:\Windows\Fonts\segoeui.ttf",
        r"C:\Windows\Fonts\arial.ttf",
        r"C:\Windows\Fonts\tahoma.ttf",
    ];
    for p in candidates {
        if let Ok(bytes) = std::fs::read(Path::new(p)) {
            let mut fonts = egui::FontDefinitions::default();
            fonts.font_data.insert(
                "win_ui".to_owned(),
                Arc::new(egui::FontData::from_owned(bytes)),
            );
            fonts
                .families
                .entry(egui::FontFamily::Proportional)
                .or_default()
                .insert(0, "win_ui".to_owned());
            fonts
                .families
                .entry(egui::FontFamily::Monospace)
                .or_default()
                .push("win_ui".to_owned());
            ctx.set_fonts(fonts);
            break;
        }
    }
}

fn configure_dark_theme(ctx: &egui::Context) {
    let mut style = (*ctx.style()).clone();
    style.visuals = egui::Visuals::dark();
    style.visuals.override_text_color = Some(TEXT_PRIMARY);
    style.visuals.window_fill = PANEL_ONYX;
    style.visuals.panel_fill = PANEL_ONYX;
    style.visuals.extreme_bg_color = EXTREME_ONYX;
    style.visuals.faint_bg_color = FAINT_ONYX;
    style.visuals.window_stroke = egui::Stroke::new(1.0_f32, BORDER_MODAL);
    style.visuals.window_corner_radius = egui::CornerRadius::same(12);
    style.visuals.window_shadow = egui::epaint::Shadow {
        offset: [0, 10],
        blur: 28,
        spread: 0,
        color: egui::Color32::from_black_alpha(170),
    };

    style.visuals.selection.bg_fill = ACCENT_PURPLE;
    style.visuals.selection.stroke = egui::Stroke::new(1.0_f32, ACCENT_LAVENDER);

    style.visuals.widgets.noninteractive.bg_fill = CARD_ONYX;
    style.visuals.widgets.noninteractive.weak_bg_fill = CARD_ONYX;
    style.visuals.widgets.noninteractive.bg_stroke =
        egui::Stroke::new(1.0_f32, BORDER_AMETHYST);
    style.visuals.widgets.noninteractive.fg_stroke =
        egui::Stroke::new(1.0_f32, TEXT_PRIMARY);
    style.visuals.widgets.noninteractive.corner_radius = egui::CornerRadius::same(6);

    style.visuals.widgets.inactive.bg_fill = BTN_IDLE;
    style.visuals.widgets.inactive.weak_bg_fill = BTN_IDLE;
    style.visuals.widgets.inactive.bg_stroke = egui::Stroke::new(1.0_f32, BTN_BORDER);
    style.visuals.widgets.inactive.fg_stroke = egui::Stroke::new(1.0_f32, TEXT_PRIMARY);
    style.visuals.widgets.inactive.corner_radius = egui::CornerRadius::same(7);

    style.visuals.widgets.hovered.bg_fill = BTN_HOVER;
    style.visuals.widgets.hovered.weak_bg_fill = BTN_HOVER;
    style.visuals.widgets.hovered.bg_stroke = egui::Stroke::new(1.0_f32, BORDER_HOVER);
    style.visuals.widgets.hovered.fg_stroke = egui::Stroke::new(1.0_f32, TEXT_BRIGHT);
    style.visuals.widgets.hovered.corner_radius = egui::CornerRadius::same(7);

    style.visuals.widgets.active.bg_fill = BTN_ACTIVE;
    style.visuals.widgets.active.weak_bg_fill = BTN_ACTIVE;
    style.visuals.widgets.active.bg_stroke = egui::Stroke::new(1.0_f32, ACCENT_LAVENDER);
    style.visuals.widgets.active.fg_stroke = egui::Stroke::new(1.0_f32, TEXT_BRIGHT);
    style.visuals.widgets.active.corner_radius = egui::CornerRadius::same(7);

    style.text_styles.insert(
        egui::TextStyle::Heading,
        egui::FontId::new(20.0, egui::FontFamily::Proportional),
    );
    style.text_styles.insert(
        egui::TextStyle::Body,
        egui::FontId::new(15.0, egui::FontFamily::Proportional),
    );
    style.text_styles.insert(
        egui::TextStyle::Button,
        egui::FontId::new(14.5, egui::FontFamily::Proportional),
    );
    style.text_styles.insert(
        egui::TextStyle::Small,
        egui::FontId::new(13.0, egui::FontFamily::Proportional),
    );
    style.text_styles.insert(
        egui::TextStyle::Monospace,
        egui::FontId::new(13.0, egui::FontFamily::Monospace),
    );

    style.spacing.item_spacing = egui::vec2(8.0, 8.0);
    style.spacing.button_padding = egui::vec2(10.0, 6.0);
    ctx.set_style(style);
}

#[derive(PartialEq, Eq)]
enum BottomTab {
    Jobs,
    Logs,
}

#[derive(PartialEq, Eq)]
enum AddProfileMode {
    Existing,
    NewCustom,
}

struct AddProfileModalState {
    open: bool,
    mode: AddProfileMode,
    selected_existing: String,
    custom_dir: String,
    slot_id: String,
    role: String,
    preferred_model: String,
    priority_str: String,
    proxy_url: String,
    target_url: String,
}

impl Default for AddProfileModalState {
    fn default() -> Self {
        Self {
            open: false,
            mode: AddProfileMode::Existing,
            selected_existing: String::new(),
            custom_dir: "Worker_1".into(),
            slot_id: "slot_chrome_worker_1".into(),
            role: "coder".into(),
            preferred_model: "Global".into(),
            priority_str: "10".into(),
            proxy_url: String::new(),
            target_url: "https://gemini.google.com/app".into(),
        }
    }
}

struct DriveConfigModalState {
    open: bool,
    path_input: String,
    account_input: String,
    error_msg: String,
}

impl Default for DriveConfigModalState {
    fn default() -> Self {
        Self {
            open: false,
            path_input: String::new(),
            account_input: String::new(),
            error_msg: String::new(),
        }
    }
}

#[derive(Default)]
struct McpPresetsModalState {
    open: bool,
    env_inputs: std::collections::BTreeMap<String, String>,
    error_msg: String,
}

#[derive(Default)]
struct SkillsModalState {
    open: bool,
    catalog: Option<crate::crud::SkillCatalogReport>,
    status_msg: String,
}

fn detect_google_drive_paths() -> Vec<String> {
    let mut candidates = vec![
        r"G:\My Drive".to_string(),
        r"H:\My Drive".to_string(),
        r"I:\My Drive".to_string(),
        r"D:\Google Drive".to_string(),
    ];
    if let Ok(home) = std::env::var("USERPROFILE") {
        candidates.push(format!(r"{home}\Google Drive"));
        candidates.push(format!(r"{home}\My Drive"));
    }
    let mut found = Vec::new();
    for base in candidates {
        if Path::new(&base).exists() {
            found.push(format!(r"{base}\SubAgentsBridge"));
        }
    }
    found
}

fn browse_windows_folder(initial: &str, description: &str) -> Option<String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let escaped = initial.replace('\'', "''");
        let escaped_desc = description.replace('\'', "''");
        let ps_script = format!(
            "Add-Type -AssemblyName System.Windows.Forms; \
             $d = New-Object System.Windows.Forms.FolderBrowserDialog; \
             $d.Description = '{escaped_desc}'; \
             $d.UseDescriptionForTitle = $true; \
             if (Test-Path '{escaped}') {{ $d.SelectedPath = '{escaped}'; }}; \
             if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{ \
               [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
               Write-Output $d.SelectedPath \
             }}"
        );
        let out = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-STA", "-Command", &ps_script])
            .creation_flags(0x0800_0000)
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let picked = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if picked.is_empty() {
            None
        } else {
            Some(picked)
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (initial, description);
        None
    }
}

pub enum InitialUiMode {
    FirstRunFolderSetup {
        default_path: String,
        bootstrap_fn: Box<dyn Fn(&Path) -> Result<BridgeUiService, String> + Send>,
    },
    Running(Box<BridgeUiService>),
}

struct FirstRunState {
    folder_input: String,
    error_msg: String,
    bootstrap_fn: Box<dyn Fn(&Path) -> Result<BridgeUiService, String> + Send>,
}

struct RunningState {
    svc: BridgeUiService,
    snapshot: BridgeSnapshot,
    logs: Vec<String>,
    last_refresh: std::time::Instant,
    bottom_tab: BottomTab,
    show_activity_panel: bool,
    modal: AddProfileModalState,
    drive_modal: DriveConfigModalState,
    mcp_modal: McpPresetsModalState,
    skills_modal: SkillsModalState,
    toast: String,
    setup_pending: HashSet<String>,
    maximized: bool,
}

enum AppPhase {
    FirstRunFolderSetup(FirstRunState),
    Running(Box<RunningState>),
}

struct SubAgentsBridgeApp {
    phase: AppPhase,
    control: NativeUiControl,
    pending_reveal: bool,
    warmup_frames: u8,
}

impl RunningState {
    fn new(svc: BridgeUiService, toast: String) -> Self {
        let snapshot = svc.snapshot();
        let logs = svc.read_recent_logs(40);
        Self {
            svc,
            snapshot,
            logs,
            last_refresh: std::time::Instant::now(),
            bottom_tab: BottomTab::Jobs,
            show_activity_panel: true,
            modal: AddProfileModalState::default(),
            drive_modal: DriveConfigModalState::default(),
            mcp_modal: McpPresetsModalState::default(),
            skills_modal: SkillsModalState {
                open: false,
                catalog: Some(crate::crud::list_orbit_skills_catalog(None)),
                status_msg: String::new(),
            },
            toast,
            setup_pending: HashSet::new(),
            maximized: false,
        }
    }

    fn reload_now(&mut self) {
        self.snapshot = self.svc.snapshot();
        self.logs = self.svc.read_recent_logs(40);
        self.last_refresh = std::time::Instant::now();

        if !self.setup_pending.is_empty() {
            let readiness_map: HashMap<String, bool> = self
                .snapshot
                .readiness
                .iter()
                .map(|r| (r.slot_id.clone(), r.installed))
                .collect();
            let prof_map: HashMap<String, &DiscoveredProfile> = self
                .snapshot
                .discovered_profiles
                .iter()
                .map(|p| (p.profile_directory.clone(), p))
                .collect();

            let mut completed_dirs: Vec<String> = Vec::new();
            for pdir in &self.setup_pending {
                if let Some(slot) = self
                    .snapshot
                    .slots
                    .iter()
                    .find(|s| s.profile_directory == *pdir)
                {
                    let ext_ok = readiness_map.get(&slot.slot_id).copied().unwrap_or(false);
                    let prof = prof_map.get(pdir).copied();
                    let logged_in = prof
                        .map(|p| p.user_name.is_some() || p.gaia_name.is_some())
                        .unwrap_or(false);
                    if ext_ok
                        && logged_in
                        && slot.state != SlotState::Offline
                        && slot.state != SlotState::Quarantined
                    {
                        if self.svc.close_setup_window(&slot.slot_id).is_ok() {
                            let label = prof
                                .and_then(|p| p.user_name.as_deref().or(p.gaia_name.as_deref()))
                                .unwrap_or(pdir.as_str());
                            self.toast = format!(
                                "Setup finished & auto-closed Chrome for {label}"
                            );
                            completed_dirs.push(pdir.clone());
                        }
                    }
                }
            }
            for d in completed_dirs {
                self.setup_pending.remove(&d);
            }
        }
    }

    fn open_add_modal(&mut self) {
        let configured: HashSet<String> = self
            .snapshot
            .slots
            .iter()
            .map(|s| s.profile_directory.clone())
            .collect();
        let first_avail = self
            .snapshot
            .discovered_profiles
            .iter()
            .find(|p| !configured.contains(&p.profile_directory))
            .map(|p| p.profile_directory.clone());

        if let Some(dir) = first_avail {
            self.modal.mode = AddProfileMode::Existing;
            self.modal.selected_existing = dir.clone();
            self.modal.slot_id = BridgeUiService::sanitize_slot_id(&dir);
        } else {
            let next_name = format!("Worker_{}", self.snapshot.slots.len() + 1);
            self.modal.mode = AddProfileMode::NewCustom;
            self.modal.custom_dir = next_name.clone();
            self.modal.slot_id = BridgeUiService::sanitize_slot_id(&next_name);
        }
        self.modal.open = true;
    }

    fn save_modal_profile(&mut self, ctx: &egui::Context, launch_setup: bool) {
        let profile_dir = match self.modal.mode {
            AddProfileMode::Existing => self.modal.selected_existing.trim().to_string(),
            AddProfileMode::NewCustom => self.modal.custom_dir.trim().to_string(),
        };
        let priority = self.modal.priority_str.trim().parse::<i32>().unwrap_or(10);
        let res = self.svc.add_chrome_profile(AddProfileParams {
            profile_directory: profile_dir.clone(),
            slot_id: Some(self.modal.slot_id.clone()),
            role: self.modal.role.clone(),
            priority,
            proxy_url: Some(self.modal.proxy_url.clone()),
            target_url: self.modal.target_url.clone(),
            preferred_model: Some(self.modal.preferred_model.clone()),
        });
        match res {
            Ok(slot) => {
                self.modal.open = false;
                self.toast = format!("Added {}", slot.slot_id);
                if launch_setup {
                    ctx.copy_text(self.svc.extension_dir().to_string_lossy().to_string());
                    // Keep Setup window open so the user can freely sign in to Gemini, Claude & DeepSeek tabs
                    if let Err(err) = self
                        .svc
                        .launch_setup_chrome_for_profile(&profile_dir, Some(&self.modal.target_url))
                    {
                        self.toast = format!("Saved profile but failed to open Chrome: {err}");
                    } else {
                        self.toast = format!(
                            "Opened Setup window for {profile_dir} (Gemini + Claude + DeepSeek)"
                        );
                    }
                }
                self.reload_now();
            }
            Err(err) => {
                self.toast = err;
            }
        }
    }
}

impl SubAgentsBridgeApp {
    fn from_initial(initial: InitialUiMode, control: NativeUiControl, start_hidden: bool) -> Self {
        let phase = match initial {
            InitialUiMode::FirstRunFolderSetup {
                default_path,
                bootstrap_fn,
            } => AppPhase::FirstRunFolderSetup(FirstRunState {
                folder_input: default_path,
                error_msg: String::new(),
                bootstrap_fn,
            }),
            InitialUiMode::Running(svc) => {
                AppPhase::Running(Box::new(RunningState::new(*svc, String::new())))
            }
        };
        Self {
            phase,
            control,
            pending_reveal: !start_hidden,
            warmup_frames: if start_hidden { 1 } else { 4 },
        }
    }
}

fn state_color(state: SlotState) -> egui::Color32 {
    match state {
        SlotState::Idle => STATUS_OK,
        SlotState::Busy | SlotState::Waking | SlotState::Recycling | SlotState::Cooldown => {
            ACCENT_LAVENDER
        }
        SlotState::Hibernated | SlotState::Offline => TEXT_MUTED,
        SlotState::Quarantined => STATUS_DANGER,
    }
}

fn quota_color(status: QuotaStatus) -> egui::Color32 {
    match status {
        QuotaStatus::Ok => ACCENT_PURPLE,
        QuotaStatus::Low => STATUS_WARN,
        QuotaStatus::Exhausted => STATUS_DANGER,
        QuotaStatus::Unknown => TEXT_MUTED,
    }
}

fn card_frame() -> egui::Frame {
    egui::Frame::group(&egui::Style::default())
        .fill(CARD_ONYX)
        .stroke(egui::Stroke::new(1.0_f32, BORDER_AMETHYST))
        .corner_radius(10.0)
        .inner_margin(egui::Margin::same(14))
}

fn subcard_frame() -> egui::Frame {
    egui::Frame::group(&egui::Style::default())
        .fill(SUBCARD_ONYX)
        .stroke(egui::Stroke::new(1.0_f32, BORDER_AMETHYST))
        .corner_radius(8.0)
        .inner_margin(egui::Margin::symmetric(12, 10))
}

fn modal_frame() -> egui::Frame {
    egui::Frame::new()
        .fill(PANEL_ONYX)
        .stroke(egui::Stroke::new(1.0_f32, BORDER_MODAL))
        .corner_radius(egui::CornerRadius::same(12))
        .inner_margin(egui::Margin::same(16))
        .shadow(egui::epaint::Shadow {
            offset: [0, 12],
            blur: 32,
            spread: 0,
            color: egui::Color32::from_black_alpha(185),
        })
}

fn paint_modal_backdrop(ctx: &egui::Context) {
    let screen = ctx.screen_rect();
    egui::Area::new(egui::Id::new("orbit_modal_backdrop_scrim"))
        .order(egui::Order::Middle)
        .fixed_pos(screen.min)
        .interactable(true)
        .show(ctx, |ui| {
            let (_id, rect) = ui.allocate_space(screen.size());
            ui.painter()
                .rect_filled(rect, 0.0, egui::Color32::from_black_alpha(145));
        });
}

fn primary_button(label: impl Into<String>) -> egui::Button<'static> {
    egui::Button::new(egui::RichText::new(label.into()).strong().color(TEXT_BRIGHT))
        .fill(ACCENT_PURPLE)
        .stroke(egui::Stroke::new(1.0_f32, ACCENT_VIOLET_SOFT))
}

fn success_button(label: impl Into<String>) -> egui::Button<'static> {
    egui::Button::new(egui::RichText::new(label.into()).strong().color(TEXT_BRIGHT))
        .fill(STATUS_OK_DARK)
        .stroke(egui::Stroke::new(1.0_f32, STATUS_OK_RIM))
}

fn danger_button(label: impl Into<String>) -> egui::Button<'static> {
    egui::Button::new(egui::RichText::new(label.into()).strong().color(TEXT_BRIGHT))
        .fill(STATUS_DANGER_DARK)
        .stroke(egui::Stroke::new(1.0_f32, STATUS_DANGER_RIM))
}

fn render_pill_badge(
    ui: &mut egui::Ui,
    text: &str,
    bg: egui::Color32,
    fg: egui::Color32,
    stroke: egui::Color32,
) {
    egui::Frame::new()
        .fill(bg)
        .stroke(egui::Stroke::new(1.0_f32, stroke))
        .corner_radius(egui::CornerRadius::same(5))
        .inner_margin(egui::Margin::symmetric(6, 2))
        .show(ui, |ui| {
            ui.label(egui::RichText::new(text).size(10.5).strong().color(fg));
        });
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let prefix: String = s.chars().take(max_chars.saturating_sub(3)).collect();
    format!("{prefix}...")
}

impl eframe::App for SubAgentsBridgeApp {
    fn clear_color(&self, _visuals: &egui::Visuals) -> [f32; 4] {
        BG_ONYX.to_normalized_gamma_f32()
    }

    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.control.attach_ctx(ctx);

        if self.control.show_requested.swap(false, Ordering::SeqCst) {
            self.control.set_window_hidden(false);
            self.pending_reveal = true;
            self.warmup_frames = self.warmup_frames.max(5);
            ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
            if let AppPhase::Running(st) = &mut self.phase {
                st.reload_now();
            }
            ctx.request_repaint();
        }

        if self.control.shutdown_requested.load(Ordering::SeqCst) {
            if !APP_RESTARTING.load(Ordering::SeqCst) {
                if let AppPhase::Running(st) = &self.phase {
                    st.svc.request_app_quit();
                }
            }
            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
            return;
        }

        let transition_svc: Option<(BridgeUiService, PathBuf)> = match &mut self.phase {
            AppPhase::FirstRunFolderSetup(setup) => {
                if ctx.input(|i| i.viewport().close_requested()) {
                    self.control.request_shutdown();
                    return;
                }
                let mut next_svc: Option<(BridgeUiService, PathBuf)> = None;
                egui::CentralPanel::default()
                    .frame(egui::Frame::new().fill(BG_ONYX).inner_margin(egui::Margin::same(16)))
                    .show(ctx, |ui| {
                        ui.horizontal(|ui| {
                            let drag = ui.interact(
                                ui.max_rect().with_max_y(ui.min_rect().top() + 34.0),
                                ui.id().with("first_run_drag"),
                                egui::Sense::drag(),
                            );
                            if drag.drag_started() {
                                ctx.send_viewport_cmd(egui::ViewportCommand::StartDrag);
                            }
                            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                if ui.add_sized([30.0, 26.0], egui::Button::new("×")).clicked() {
                                    self.control.request_shutdown();
                                    ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                                }
                                if ui.add_sized([30.0, 26.0], egui::Button::new("—")).clicked() {
                                    ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(true));
                                }
                            });
                        });
                        ui.vertical_centered(|ui| {
                            ui.add_space(28.0);
                            ui.set_max_width(680.0);
                            card_frame().show(ui, |ui| {
                            ui.set_min_width(620.0);
                            ui.heading(
                                egui::RichText::new(format!(
                                    "{} — First-Time Setup (Single-App)",
                                    crate::APP_WINDOW_TITLE
                                ))
                                .color(TEXT_PRIMARY)
                                .strong(),
                            );
                            ui.add_space(6.0);
                            ui.label(
                                egui::RichText::new(
                                    "Grant one dedicated folder on C:\\ so OrbitAgents can auto-extract the Chrome Extension, store profile configs, register the Native Messaging Host (HKCU), patch Antigravity MCP, and enable automatic Sub-Agents delegation.",
                                )
                                .color(TEXT_MUTED),
                            );
                            ui.add_space(12.0);
                            ui.label(
                                egui::RichText::new("Install & Data Directory on C:\\:")
                                    .strong(),
                            );
                            ui.horizontal(|ui| {
                                ui.add_sized(
                                    [470.0, 30.0],
                                    egui::TextEdit::singleline(&mut setup.folder_input),
                                );
                                if ui.add_sized([128.0, 30.0], egui::Button::new("Browse...")).clicked() {
                                    if let Some(picked) = browse_windows_folder(
                                        &setup.folder_input,
                                        "Select a C:\\ directory for OrbitAgents",
                                    ) {
                                        setup.folder_input = picked;
                                        setup.error_msg.clear();
                                    }
                                }
                            });
                            ui.add_space(8.0);
                            ui.label(
                                egui::RichText::new(format!(
                                    "Recommended default: {} • Pinned Extension ID: {}",
                                    default_c_drive_install_root().display(),
                                    PINNED_EXTENSION_ID
                                ))
                                .small()
                                .color(TEXT_MUTED),
                            );
                            if !setup.error_msg.is_empty() {
                                ui.add_space(8.0);
                                ui.label(
                                    egui::RichText::new(&setup.error_msg)
                                        .color(STATUS_DANGER),
                                );
                            }
                            ui.add_space(14.0);
                            ui.horizontal(|ui| {
                                let primary = egui::Button::new(
                                    egui::RichText::new("Grant Folder & Auto-Setup Extension")
                                        .strong(),
                                )
                                .fill(ACCENT_PURPLE);
                                if ui.add_sized([340.0, 34.0], primary).clicked() {
                                    match validate_c_drive_folder(&setup.folder_input) {
                                        Ok(chosen) => {
                                            if let Err(e) = std::fs::create_dir_all(&chosen) {
                                                setup.error_msg =
                                                    format!("Cannot create directory {}: {e}", chosen.display());
                                            } else if let Err(e) = save_install_root(&chosen) {
                                                setup.error_msg = format!("Cannot save HKCU config: {e}");
                                            } else {
                                                match (setup.bootstrap_fn)(&chosen) {
                                                    Ok(svc) => {
                                                        next_svc = Some((svc, chosen));
                                                    }
                                                    Err(e) => {
                                                        setup.error_msg = format!("Bridge initialization failed: {e}");
                                                    }
                                                }
                                            }
                                        }
                                        Err(e) => {
                                            setup.error_msg = e;
                                        }
                                    }
                                }
                                if ui.add_sized([120.0, 34.0], egui::Button::new("Quit")).clicked() {
                                    self.control.request_shutdown();
                                    ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                                }
                            });
                        });
                    });
                });
                next_svc
            }
            AppPhase::Running(st) => {
                if ctx.input(|i| i.viewport().close_requested()) {
                    self.control.set_window_hidden(true);
                    self.pending_reveal = false;
                    self.warmup_frames = 0;
                    ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
                    ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false));
                    return;
                }
                let is_minimized = ctx.input(|i| i.viewport().minimized == Some(true));
                // Allow initial warmup frames (even while hidden or restoring from minimized) so
                // OpenGL swaps a fully-painted UI buffer before Windows reveals the surface!
                if self.warmup_frames == 0 && !self.pending_reveal && (self.control.is_window_hidden() || is_minimized) {
                    ctx.request_repaint_after(std::time::Duration::from_secs(6));
                    return;
                }

                if st.last_refresh.elapsed() >= std::time::Duration::from_secs(2) {
                    st.reload_now();
                }
                ctx.request_repaint_after(std::time::Duration::from_secs(2));

                st.render_dashboard(ctx, &self.control);
                None
            }
        };

        // Reveal ONLY after Frame 0 has swapped painted UI pixels into the hidden GL surface (warmup <= 3),
        // preventing any solid-black borderless window flash or single-click stalled redraw on Windows!
        if self.pending_reveal && !self.control.is_window_hidden() && self.warmup_frames <= 3 {
            ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
            ctx.send_viewport_cmd(egui::ViewportCommand::Visible(true));
            ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
            self.pending_reveal = false;
            let _ = crate::desktop::tray::wake_eframe_window_on_show(true);
        }
        if self.warmup_frames > 0 {
            self.warmup_frames -= 1;
            ctx.request_repaint();
        }

        if let Some((svc, chosen_dir)) = transition_svc {
            let ext_path = svc.extension_dir().to_string_lossy().to_string();
            ctx.copy_text(ext_path.clone());
            let toast = format!(
                "Auto-setup completed at {} (Extension copied to clipboard: {})",
                chosen_dir.display(),
                ext_path
            );
            self.phase = AppPhase::Running(Box::new(RunningState::new(svc, toast)));
        }
    }
}

impl RunningState {
    fn render_dashboard(&mut self, ctx: &egui::Context, control: &NativeUiControl) {
        egui::CentralPanel::default()
            .frame(
                egui::Frame::new()
                    .fill(BG_ONYX)
                    .stroke(egui::Stroke::new(1.0_f32, BORDER_AMETHYST))
                    .inner_margin(egui::Margin::same(12)),
            )
            .show(ctx, |ui| {
            let avail = ui.available_size();
            let gap = 12.0;
            // Exact ~3/7 Horizontal split (left capped cleanly, right expands to 70%+)
            let left_w = ((avail.x - gap) * 0.28).clamp(260.0, 330.0);
            let right_w = (avail.x - gap - left_w).max(500.0);
            // Exact 6/4 Vertical split (60% top / 40% bottom)
            let top_h = ((avail.y - gap) * 0.60).max(230.0);
            let bot_h = (avail.y - gap - top_h).max(165.0);

            ui.horizontal_top(|ui| {
                // LEFT COLUMN (30% width)
                ui.vertical(|ui| {
                    ui.set_width(left_w);

                    // Left-Top (30% x 60%): Controls & Model + Thinking Effort
                    ui.allocate_ui_with_layout(
                        egui::vec2(left_w, top_h),
                        egui::Layout::top_down(egui::Align::LEFT),
                        |ui| {
                            card_frame().show(ui, |ui| {
                                ui.set_min_size(egui::vec2(left_w - 30.0, top_h - 30.0));
                                ui.set_max_size(egui::vec2(left_w - 28.0, top_h - 28.0));
                                let inner_w = (left_w - 36.0).max(210.0);
                                let half_w = ((inner_w - 8.0) / 2.0).max(102.0);
                                let third_w = ((inner_w - 16.0) / 3.0).max(64.0);

                                let hdr_resp = ui
                                    .horizontal(|ui| {
                                        ui.label(
                                            egui::RichText::new("CONTROLS & MODEL")
                                                .color(ACCENT_LAVENDER)
                                                .strong(),
                                        );
                                        ui.with_layout(
                                            egui::Layout::right_to_left(egui::Align::Center),
                                            |ui| {
                                                ui.label(
                                                    egui::RichText::new(format!(
                                                        "v{}",
                                                        crate::APP_VERSION
                                                    ))
                                                    .small()
                                                    .color(TEXT_MUTED),
                                                );
                                            },
                                        );
                                    })
                                    .response
                                    .interact(egui::Sense::drag());
                                if hdr_resp.drag_started() {
                                    ctx.send_viewport_cmd(egui::ViewportCommand::StartDrag);
                                }
                                ui.separator();

                                let left_top_scroll_h = ui.available_height().max(80.0);
                                egui::ScrollArea::vertical()
                                    .id_salt("left_top_scroll")
                                    .max_height(left_top_scroll_h)
                                    .auto_shrink([false, false])
                                    .show(ui, |ui| {
                                        let master_on = self.snapshot.master_switch;
                                        let m_btn = if master_on {
                                            success_button("Master Switch: ON")
                                        } else {
                                            danger_button("Master Switch: OFF")
                                        };
                                        if ui.add_sized([inner_w, 32.0], m_btn).clicked() {
                                            match self.svc.set_master_switch(!master_on) {
                                                Ok(_) => {
                                                    self.toast = "Master Switch updated".into();
                                                    self.reload_now();
                                                }
                                                Err(e) => self.toast = format!("Error: {e}"),
                                            }
                                        }

                                        ui.add_space(4.0);
                                        ui.label(
                                            egui::RichText::new("Model Policy:")
                                                .small()
                                                .color(TEXT_MUTED),
                                        );
                                        ui.horizontal(|ui| {
                                            let is_manual = self.snapshot.manual_slot_models;
                                            let auto_btn = if !is_manual {
                                                primary_button("Auto (All)")
                                            } else {
                                                egui::Button::new("Auto (All)").fill(BTN_IDLE)
                                            };
                                            if ui
                                                .add_sized([half_w, 26.0], auto_btn)
                                                .on_hover_text("All Chrome accounts follow the global / VS Code Orchestrator model")
                                                .clicked()
                                                && is_manual
                                            {
                                                let _ = self.svc.set_manual_slot_models(false);
                                                self.toast = "Model Policy: Auto (All Profiles)".into();
                                                self.reload_now();
                                            }
                                            let man_btn = if is_manual {
                                                primary_button("Manual")
                                            } else {
                                                egui::Button::new("Manual").fill(BTN_IDLE)
                                            };
                                            if ui
                                                .add_sized([half_w, 26.0], man_btn)
                                                .on_hover_text("Pick custom Model & Effort individually on each Chrome profile card")
                                                .clicked()
                                                && !is_manual
                                            {
                                                let _ = self.svc.set_manual_slot_models(true);
                                                self.toast = "Model Policy: Manual (Per-Profile Model & Effort)".into();
                                                self.reload_now();
                                            }
                                        });
                                        if self.snapshot.manual_slot_models {
                                            ui.label(
                                                egui::RichText::new("Manual active: configure Model + Effort on each profile card ->")
                                                    .small()
                                                    .color(ACCENT_VIOLET_SOFT),
                                            );
                                        }

                                        ui.add_space(4.0);
                                        let multi_prov = self.snapshot.providers.len() > 1;
                                        let active_prov_lbl = if multi_prov {
                                            "Active AI Model:"
                                        } else {
                                            "Gemini Model:"
                                        };
                                        ui.label(
                                            egui::RichText::new(if self.snapshot.manual_slot_models {
                                                "Default Fallback Model:"
                                            } else {
                                                active_prov_lbl
                                            })
                                            .small()
                                            .color(TEXT_MUTED),
                                        );
                                        let allowed_catalog: Vec<DiscoveredModel> = self
                                            .snapshot
                                            .available_models
                                            .iter()
                                            .filter(|m| {
                                                !(self.snapshot.gemini_session_mode == GeminiSessionMode::Task
                                                    && m.provider == "gemini"
                                                    && m.tier.as_deref() == Some("ultra"))
                                            })
                                            .cloned()
                                            .collect();
                                        let matched_cur = match_discovered_model(
                                            &allowed_catalog,
                                            &self.snapshot.selected_model,
                                            None,
                                        );
                                        let mut chosen_model = matched_cur
                                            .map(|m| m.name.clone())
                                            .or_else(|| allowed_catalog.first().map(|m| m.name.clone()))
                                            .unwrap_or_else(|| self.snapshot.selected_model.clone());
                                        let prev_resolved_model = chosen_model.clone();
                                        let selected_label = truncate_chars(&chosen_model, 24);
                                        egui::ComboBox::from_id_salt("global_model_combo")
                                            .width(inner_w)
                                            .truncate()
                                            .selected_text(selected_label)
                                            .show_ui(ui, |ui| {
                                                for m in &allowed_catalog {
                                                    let lbl = if multi_prov {
                                                        let ptag = match m.provider.as_str() {
                                                            "claude" => "Claude",
                                                            "deepseek" => "DeepSeek",
                                                            _ => "Gemini",
                                                        };
                                                        format!("{} ({ptag})", truncate_chars(&m.name, 24))
                                                    } else {
                                                        truncate_chars(&m.name, 26)
                                                    };
                                                    ui.selectable_value(
                                                        &mut chosen_model,
                                                        m.name.clone(),
                                                        lbl,
                                                    );
                                                }
                                            });
                                        if chosen_model != prev_resolved_model {
                                            match self.svc.set_selected_model_and_effort(
                                                &chosen_model,
                                                &self.snapshot.thinking_level,
                                            ) {
                                                Ok(_) => {
                                                    self.toast =
                                                        format!("Selected: {}", self.svc.snapshot().effective_model);
                                                    self.reload_now();
                                                }
                                                Err(e) => self.toast = format!("Model error: {e}"),
                                            }
                                        }

                                        let chosen_supports_effort = match_discovered_model(&allowed_catalog, &chosen_model, None)
                                            .map(|m| m.supports_effort)
                                            .unwrap_or_else(|| {
                                                matches!(
                                                    crate::config::SystemConfig::resolve_semantic_tier(&chosen_model),
                                                    "fast" | "pro"
                                                )
                                            });
                                        if self.snapshot.gemini_session_mode == GeminiSessionMode::Chat
                                            && chosen_supports_effort
                                        {
                                            ui.add_space(4.0);
                                            ui.label(
                                                egui::RichText::new("Thinking Level (Effort):")
                                                    .small()
                                                    .color(TEXT_MUTED),
                                            );
                                            let mut chosen_effort = self.snapshot.thinking_level.clone();
                                            ui.horizontal(|ui| {
                                                for lvl in AVAILABLE_THINKING_LEVELS {
                                                    let active = chosen_effort.eq_ignore_ascii_case(lvl);
                                                    let btn = if active {
                                                        primary_button(*lvl)
                                                    } else {
                                                        egui::Button::new(*lvl).fill(BTN_IDLE)
                                                    };
                                                    if ui.add_sized([third_w, 26.0], btn).clicked() {
                                                        chosen_effort = (*lvl).to_string();
                                                    }
                                                }
                                            });
                                            if chosen_effort != self.snapshot.thinking_level {
                                                match self
                                                    .svc
                                                    .set_selected_model_and_effort(&chosen_model, &chosen_effort)
                                                {
                                                    Ok(_) => {
                                                        self.toast =
                                                            format!("Thinking level: {chosen_effort}");
                                                        self.reload_now();
                                                    }
                                                    Err(e) => self.toast = format!("Effort error: {e}"),
                                                }
                                            }
                                        }

                                        ui.add_space(4.0);
                                        ui.label(
                                            egui::RichText::new("Usage Refresh (passive when open):")
                                                .small()
                                                .color(TEXT_MUTED),
                                        );
                                        let mut qsec = self.snapshot.quota_refresh_interval_sec;
                                        let q_label = if qsec == 0 {
                                            "Off".to_string()
                                        } else {
                                            format!("Every {qsec}s")
                                        };
                                        egui::ComboBox::from_id_salt("quota_interval_combo")
                                            .width(inner_w)
                                            .selected_text(q_label)
                                            .show_ui(ui, |ui| {
                                                for (val, lbl) in [
                                                    (300u64, "Every 5m (Default)"),
                                                    (180, "Every 3m"),
                                                    (60, "Every 60s"),
                                                    (600, "Every 10m"),
                                                    (0, "Off"),
                                                ] {
                                                    ui.selectable_value(&mut qsec, val, lbl);
                                                }
                                            });
                                        if qsec != self.snapshot.quota_refresh_interval_sec {
                                            let _ = self.svc.set_quota_refresh_interval(qsec);
                                            self.toast = format!("Usage refresh interval: {qsec}s");
                                            self.reload_now();
                                        }

                                        if ui
                                            .add_sized(
                                                [inner_w, 26.0],
                                                egui::Button::new(if self.snapshot.quota_auto_reset_tracker {
                                                    "Quota Auto-Reset (Opt): ON"
                                                } else {
                                                    "Quota Auto-Reset (Opt): OFF"
                                                })
                                                .fill(if self.snapshot.quota_auto_reset_tracker {
                                                    BTN_ACTIVE
                                                } else {
                                                    BTN_IDLE
                                                }),
                                            )
                                            .on_hover_text(
                                                "Optional: automatically restore Exhausted / Auto-Fallback slots once their reset window passes",
                                            )
                                            .clicked()
                                        {
                                            if let Ok(on) = self.svc.toggle_quota_auto_reset_tracker() {
                                                self.toast = format!(
                                                    "Quota Auto-Reset Tracker: {}",
                                                    if on { "ON" } else { "OFF" }
                                                );
                                                self.reload_now();
                                            }
                                        }

                                        ui.add_space(4.0);
                                        ui.label(
                                            egui::RichText::new("Tool Turns Limit:")
                                                .small()
                                                .color(TEXT_MUTED),
                                        );
                                        let mut tlim = self.snapshot.max_worker_tool_turns;
                                        let t_label = if tlim == 0 {
                                            "Unlimited (∞) — Smart Loop Breaker".to_string()
                                        } else {
                                            format!("{tlim} turns / job")
                                        };
                                        egui::ComboBox::from_id_salt("tool_turns_limit_combo")
                                            .width(inner_w)
                                            .selected_text(t_label)
                                            .show_ui(ui, |ui| {
                                                for (val, lbl) in [
                                                    (0u32, "Unlimited (∞) — Smart Loop Breaker"),
                                                    (24, "24 turns / job"),
                                                    (48, "48 turns / job"),
                                                    (64, "64 turns / job"),
                                                ] {
                                                    ui.selectable_value(&mut tlim, val, lbl);
                                                }
                                            });
                                        if tlim != self.snapshot.max_worker_tool_turns {
                                            if let Ok(saved) = self.svc.set_max_worker_tool_turns(tlim) {
                                                self.toast = if saved == 0 {
                                                    "Tool turns: Unlimited (∞)".to_string()
                                                } else {
                                                    format!("Tool turns limit: {saved}")
                                                };
                                                self.reload_now();
                                            }
                                        }

                                        ui.label(
                                            egui::RichText::new(
                                                "Fair Round-Robin • Highest Usage First",
                                            )
                                            .small()
                                            .color(ACCENT_VIOLET_SOFT),
                                        );

                                        ui.add_space(4.0);
                                        let (arch_lbl, arch_tip) = match self.snapshot.architect_mode {
                                            ArchitectMode::IdeLed => (
                                                "Mode: IDE Orchestrator",
                                                "Antigravity IDE decomposes tasks and dispatches subtasks to Chrome workers",
                                            ),
                                            ArchitectMode::WebLed => (
                                                "Mode: Web Orchestrator",
                                                "Dispatches an architect job to Gemini Web to build a plan before worker execution",
                                            ),
                                        };
                                        if ui
                                            .add_sized([inner_w, 28.0], egui::Button::new(arch_lbl))
                                            .on_hover_text(arch_tip)
                                            .clicked()
                                        {
                                            let _ = self.svc.toggle_architect_mode();
                                            self.reload_now();
                                        }

                                        ui.horizontal(|ui| {
                                            if ui
                                                .add_sized(
                                                    [half_w, 28.0],
                                                    egui::Button::new(if self.snapshot.asset_diet_enabled {
                                                        "Asset Diet: ON"
                                                    } else {
                                                        "Asset Diet: OFF"
                                                    }),
                                                )
                                                .on_hover_text(
                                                    "Blocks background media, Google telemetry & heavy images on Gemini tabs via declarativeNetRequest",
                                                )
                                                .clicked()
                                            {
                                                let _ = self.svc.toggle_asset_diet();
                                                self.reload_now();
                                            }
                                            let st_lbl = match self.snapshot.storage_mode {
                                                StorageMode::LocalDirect => "Store: Local",
                                                StorageMode::DriveSyncBridge => "Store: Drive",
                                            };
                                            if ui
                                                .add_sized([half_w, 28.0], egui::Button::new(st_lbl))
                                                .on_hover_text(
                                                    "Switch between local workspace storage (<workspace>/agent-workspace/) and Google Drive Sync Bridge",
                                                )
                                                .clicked()
                                            {
                                                if self.snapshot.storage_mode == StorageMode::LocalDirect
                                                    && self.snapshot.drive_sync_dir.trim().is_empty()
                                                {
                                                    self.drive_modal.path_input =
                                                        detect_google_drive_paths()
                                                            .into_iter()
                                                            .next()
                                                            .unwrap_or_else(|| r"G:\My Drive\SubAgentsBridge".to_string());
                                                    self.drive_modal.account_input =
                                                        self.snapshot.drive_account.clone();
                                                    self.drive_modal.error_msg.clear();
                                                    self.drive_modal.open = true;
                                                } else {
                                                    let _ = self.svc.toggle_storage_mode();
                                                    self.reload_now();
                                                }
                                            }
                                        });

                                        match self.snapshot.storage_mode {
                                            StorageMode::LocalDirect => {
                                                ui.label(
                                                    egui::RichText::new(
                                                        "Local: <workspace>/agent-workspace/ (hidden)",
                                                    )
                                                    .small()
                                                    .color(TEXT_MUTED),
                                                );
                                            }
                                            StorageMode::DriveSyncBridge => {
                                                let acc = if self.snapshot.drive_account.trim().is_empty() {
                                                    "Unset account"
                                                } else {
                                                    self.snapshot.drive_account.trim()
                                                };
                                                let dir = if self.snapshot.drive_sync_dir.trim().is_empty() {
                                                    "Unset folder"
                                                } else {
                                                    self.snapshot.drive_sync_dir.trim()
                                                };
                                                ui.horizontal(|ui| {
                                                    ui.label(
                                                        egui::RichText::new(format!(
                                                            "Drive ({}): {}",
                                                            truncate_chars(acc, 16),
                                                            truncate_chars(dir, 20)
                                                        ))
                                                        .small()
                                                        .color(ACCENT_LAVENDER),
                                                    )
                                                    .on_hover_text(format!("Account: {acc}\nPath: {dir}"));
                                                    if ui.small_button("Configure").clicked() {
                                                        self.drive_modal.path_input =
                                                            self.snapshot.drive_sync_dir.clone();
                                                        self.drive_modal.account_input =
                                                            self.snapshot.drive_account.clone();
                                                        self.drive_modal.error_msg.clear();
                                                        self.drive_modal.open = true;
                                                    }
                                                });
                                            }
                                        }

                                        ui.add_space(2.0);
                                        ui.horizontal(|ui| {
                                            let hide_on = self.snapshot.hide_chrome_windows;
                                            let hide_btn = egui::Button::new(if hide_on {
                                                "Hide Chrome: ON"
                                            } else {
                                                "Hide Chrome: OFF"
                                            })
                                            .fill(if hide_on {
                                                STATUS_OK_DARK
                                            } else {
                                                BTN_IDLE
                                            });
                                            if ui
                                                .add_sized([half_w, 28.0], hide_btn)
                                                .on_hover_text(
                                                    "Hides Chrome worker windows invisibly at 1280x720 (no Taskbar button, zero throttling; auto-reveals if verification is needed)",
                                                )
                                                .clicked()
                                            {
                                                match self.svc.toggle_hide_chrome_windows() {
                                                    Ok(v) => {
                                                        self.toast = if v {
                                                            "Chrome worker windows hidden (click-through)".into()
                                                        } else {
                                                            "Chrome worker windows shown".into()
                                                        };
                                                        self.reload_now();
                                                    }
                                                    Err(e) => self.toast = format!("Window toggle error: {e}"),
                                                }
                                            }

                                            let zdom_on = self.snapshot.zero_dom_mode;
                                            let zdom_btn = egui::Button::new(if zdom_on {
                                                "Zero-DOM Turbo: ON"
                                            } else {
                                                "Zero-DOM Turbo: OFF"
                                            })
                                            .fill(if zdom_on {
                                                BTN_ACTIVE
                                            } else {
                                                BTN_IDLE
                                            });
                                            if ui
                                                .add_sized([half_w, 28.0], zdom_btn)
                                                .on_hover_text(
                                                    "Ultra-low RAM direct Chrome fetch() engine (parks tabs on about:blank; auto-falls back to hidden tab for PDF/media uploads)",
                                                )
                                                .clicked()
                                            {
                                                match self.svc.toggle_zero_dom_mode() {
                                                    Ok(v) => {
                                                        self.toast = if v {
                                                            "Zero-DOM Turbo ON (Ultra-Low RAM + Auto-Fallback)".into()
                                                        } else {
                                                            "Zero-DOM Turbo OFF (Native Hidden Tab Mode)".into()
                                                        };
                                                        self.reload_now();
                                                    }
                                                    Err(e) => self.toast = format!("Zero-DOM toggle error: {e}"),
                                                }
                                            }
                                        });

                                        ui.add_space(2.0);
                                        ui.horizontal(|ui| {

                                            let (wmode_lbl, wmode_tip, wmode_fill) =
                                                match self.snapshot.worker_write_mode {
                                                    WorkerWriteMode::AutonomousCrud => (
                                                        "Worker: Auto CRUD",
                                                        "Chrome workers apply file Create/Update/Patch/Delete directly via Daemon with auto-backup & verify loop",
                                                        BTN_ACTIVE,
                                                    ),
                                                    WorkerWriteMode::Staged => (
                                                        "Worker: Staged",
                                                        "Workers stage changes in agent-workspace/; Antigravity IDE applies explicitly via apply_blindbox",
                                                        BTN_IDLE,
                                                    ),
                                                };
                                            if ui
                                                .add_sized(
                                                    [half_w, 28.0],
                                                    egui::Button::new(wmode_lbl).fill(wmode_fill),
                                                )
                                                .on_hover_text(wmode_tip)
                                                .clicked()
                                            {
                                                match self.svc.toggle_worker_write_mode() {
                                                    Ok(_) => {
                                                        self.toast = "Worker write mode updated".into();
                                                        self.reload_now();
                                                    }
                                                    Err(e) => self.toast = format!("Mode error: {e}"),
                                                }
                                            }
                                        });

                                        ui.add_space(2.0);
                                        ui.horizontal(|ui| {
                                            ui.spacing_mut().item_spacing.x = 6.0;
                                            let half = ((inner_w - 6.0) / 2.0).max(90.0);
                                            let shell_on = self.snapshot.allow_worker_shell;
                                            if ui
                                                .add_sized(
                                                    [half, 26.0],
                                                    egui::Button::new(if shell_on {
                                                        "Shell: ON"
                                                    } else {
                                                        "Shell: OFF"
                                                    })
                                                    .fill(if shell_on {
                                                        STATUS_OK_DARK
                                                    } else {
                                                        BTN_IDLE
                                                    }),
                                                )
                                                .on_hover_text(
                                                    "Allows Chrome workers to run local terminal & UI test commands (<run_cmd>) inside the workspace",
                                                )
                                                .clicked()
                                            {
                                                match self.svc.toggle_allow_worker_shell() {
                                                    Ok(v) => {
                                                        self.toast = if v {
                                                            "Worker Shell enabled".into()
                                                        } else {
                                                            "Worker Shell disabled".into()
                                                        };
                                                        self.reload_now();
                                                    }
                                                    Err(e) => self.toast = format!("Shell toggle error: {e}"),
                                                }
                                            }
                                            let sq_on = self.snapshot.smart_quota_routing;
                                            if ui
                                                .add_sized(
                                                    [half, 26.0],
                                                    egui::Button::new(if sq_on {
                                                        "Smart Quota: ON"
                                                    } else {
                                                        "Smart Quota: OFF"
                                                    })
                                                    .fill(if sq_on {
                                                        STATUS_OK_DARK
                                                    } else {
                                                        BTN_IDLE
                                                    }),
                                                )
                                                .on_hover_text(
                                                    "Tiered Quota Routing: read-only parallel sub-workers use 4 Hydrogen (3-5x quota savings) + auto-fallback to 4 Hydrogen if Neon/Carbon hits 0%",
                                                )
                                                .clicked()
                                            {
                                                match self.svc.toggle_smart_quota_routing() {
                                                    Ok(v) => {
                                                        self.toast = if v {
                                                            "Smart Quota Routing enabled".into()
                                                        } else {
                                                            "Smart Quota Routing disabled".into()
                                                        };
                                                        self.reload_now();
                                                    }
                                                    Err(e) => self.toast = format!("Smart Quota error: {e}"),
                                                }
                                            }
                                        });

                                        ui.add_space(4.0);
                                        ui.label(
                                            egui::RichText::new("Account Routing (Hybrid / Drain / RR):")
                                                .size(11.0)
                                                .color(TEXT_MUTED),
                                        );
                                        ui.horizontal(|ui| {
                                            ui.spacing_mut().item_spacing.x = 4.0;
                                            let third = ((inner_w - 8.0) / 3.0).max(58.0);
                                            let cur_lb = self.snapshot.load_balancing_mode;
                                            let routing_opts = [
                                                (LoadBalancingMode::StickySession, "Sticky", "Ghim 1 acc khỏe theo từng phiên chat + tự tràn sang acc khác khi spawn song song hoặc tụt <15%"),
                                                (LoadBalancingMode::DrainOneByOne, "Drain 1-Acc", "Đốt cạn từng tài khoản tới <=5% quota rồi mới chuyển sang tài khoản tiếp theo"),
                                                (LoadBalancingMode::RoundRobin, "Round-Robin", "Xoay vòng chia đều tải cho cả 5 tài khoản (tối ưu hồi cửa sổ 5h song song)"),
                                            ];
                                            for (mode_val, lbl, tip) in routing_opts {
                                                let active = cur_lb == mode_val
                                                    || (mode_val == LoadBalancingMode::DrainOneByOne
                                                        && cur_lb == LoadBalancingMode::PriorityFirst);
                                                if ui
                                                    .add_sized(
                                                        [third, 24.0],
                                                        egui::Button::new(egui::RichText::new(lbl).size(11.0))
                                                            .fill(if active { ACCENT_PURPLE } else { BTN_IDLE }),
                                                    )
                                                    .on_hover_text(tip)
                                                    .clicked()
                                                {
                                                    match self.svc.set_load_balancing_mode(mode_val) {
                                                        Ok(()) => {
                                                            self.toast = format!("Account Routing: {lbl}");
                                                            self.reload_now();
                                                        }
                                                        Err(e) => self.toast = format!("Routing error: {e}"),
                                                    }
                                                }
                                            }
                                        });

                                        ui.add_space(2.0);
                                        ui.horizontal(|ui| {
                                            ui.spacing_mut().item_spacing.x = 6.0;
                                            let half = ((inner_w - 6.0) / 2.0).max(80.0);
                                            let noc_on = self.snapshot.notify_on_complete;
                                            if ui
                                                .add_sized(
                                                    [half, 26.0],
                                                    egui::Button::new(if noc_on {
                                                        "Notify Done: ON"
                                                    } else {
                                                        "Notify Done: OFF"
                                                    })
                                                    .fill(if noc_on {
                                                        STATUS_OK_DARK
                                                    } else {
                                                        BTN_IDLE
                                                    }),
                                                )
                                                .on_hover_text(
                                                    "Antigravity-style desktop notification when a task finishes (VS Code, MCP, CLI)",
                                                )
                                                .clicked()
                                            {
                                                if let Ok(v) = self.svc.toggle_notify_on_complete() {
                                                    self.toast = if v {
                                                        "Completion Notifications enabled".into()
                                                    } else {
                                                        "Completion Notifications muted".into()
                                                    };
                                                    self.reload_now();
                                                }
                                            }
                                            let snd_on = self.snapshot.completion_sound;
                                            if ui
                                                .add_sized(
                                                    [half, 26.0],
                                                    egui::Button::new(if snd_on {
                                                        "Sound: ON"
                                                    } else {
                                                        "Sound: OFF"
                                                    })
                                                    .fill(if snd_on {
                                                        STATUS_OK_DARK
                                                    } else {
                                                        BTN_IDLE
                                                    }),
                                                )
                                                .on_hover_text(
                                                    "Play subtle chime when a task completes",
                                                )
                                                .clicked()
                                            {
                                                if let Ok(v) = self.svc.toggle_completion_sound() {
                                                    self.toast = if v {
                                                        "Completion Sound enabled".into()
                                                    } else {
                                                        "Completion Sound muted".into()
                                                    };
                                                    self.reload_now();
                                                }
                                            }
                                        });

                                        ui.add_space(2.0);
                                        let auto_mcp_on = self.snapshot.auto_mcp_delegation;
                                        let auto_mcp_btn = egui::Button::new(
                                            egui::RichText::new(if auto_mcp_on {
                                                "Auto MCP Sub-Agents: ON"
                                            } else {
                                                "Auto MCP Sub-Agents: OFF"
                                            })
                                            .strong(),
                                        )
                                        .fill(if auto_mcp_on { ACCENT_PURPLE } else { BTN_IDLE });
                                        if ui.add_sized([inner_w, 30.0], auto_mcp_btn).clicked() {
                                            match self.svc.toggle_auto_mcp_delegation() {
                                                Ok(v) => {
                                                    self.toast = if v {
                                                        "Auto MCP Sub-Agents enabled".into()
                                                    } else {
                                                        "Auto MCP Sub-Agents disabled".into()
                                                    };
                                                    self.reload_now();
                                                }
                                                Err(e) => self.toast = format!("Auto MCP error: {e}"),
                                            }
                                        }
                                    });
                            });
                        },
                    );

                    ui.add_space(gap);

                    // Left-Bottom (30% x 40%): Bridge Setup
                    ui.allocate_ui_with_layout(
                        egui::vec2(left_w, bot_h),
                        egui::Layout::top_down(egui::Align::LEFT),
                        |ui| {
                            card_frame().show(ui, |ui| {
                                ui.set_min_size(egui::vec2(left_w - 30.0, bot_h - 30.0));
                                ui.set_max_size(egui::vec2(left_w - 28.0, bot_h - 28.0));
                                let inner_w = (left_w - 36.0).max(210.0);
                                let half_w = ((inner_w - 8.0) / 2.0).max(98.0);

                                ui.label(
                                    egui::RichText::new("BRIDGE SETUP")
                                        .color(ACCENT_LAVENDER)
                                        .strong(),
                                );
                                ui.separator();

                                let left_bot_scroll_h = ui.available_height().max(80.0);
                                egui::ScrollArea::vertical()
                                    .id_salt("left_bot_scroll")
                                    .max_height(left_bot_scroll_h)
                                    .auto_shrink([false, false])
                                    .show(ui, |ui| {
                                        let dir_str = self.svc.bridge_root.display().to_string();
                                        ui.label(
                                            egui::RichText::new(format!(
                                                "Data Dir: {}",
                                                truncate_chars(&dir_str, 32)
                                            ))
                                            .small()
                                            .color(TEXT_MUTED),
                                        )
                                        .on_hover_text(dir_str);
                                        ui.label(
                                            egui::RichText::new("VS Code Terminal CLI: orbit \"<task>\"")
                                                .small()
                                                .color(ACCENT_VIOLET_SOFT),
                                        )
                                        .on_hover_text(
                                            "Open any VS Code Terminal and run: orbit \"your task\" (auto-added to User PATH)",
                                        );

                                        if !self.toast.is_empty() {
                                            ui.label(
                                                egui::RichText::new(truncate_chars(&self.toast, 40))
                                                    .small()
                                                    .color(ACCENT_LAVENDER),
                                            )
                                            .on_hover_text(&self.toast);
                                        }

                                        ui.add_space(4.0);
                                        if ui
                                            .add_sized([inner_w, 30.0], primary_button("Repair / Re-Setup Bridge"))
                                            .on_hover_text(
                                                "Repairs Chrome Native Host Registry, Antigravity mcp_config.json, global GEMINI.md, Startup key & Extension files",
                                            )
                                            .clicked()
                                        {
                                            let ext = self.svc.extension_dir().to_string_lossy().to_string();
                                            ctx.copy_text(ext);
                                            match self.svc.re_run_auto_setup() {
                                                Ok(msg) => {
                                                    invalidate_disk_probe_cache();
                                                    self.toast = msg;
                                                    self.reload_now();
                                                }
                                                Err(e) => self.toast = format!("Auto Setup error: {e}"),
                                            }
                                        }

                                        ui.add_space(2.0);
                                        if ui
                                            .add_sized(
                                                [inner_w, 26.0],
                                                egui::Button::new("Install VS Code Chat Sidebar")
                                                    .fill(BTN_IDLE),
                                            )
                                            .on_hover_text(
                                                "Installs OrbitAgents Chat Sidebar directly into VS Code (~/.vscode/extensions/) — no Copilot needed!",
                                            )
                                            .clicked()
                                        {
                                            match self.svc.install_vscode_sidebar() {
                                                Ok(_) => {
                                                    self.toast = "VS Code Sidebar installed! Reload VS Code (Ctrl+Shift+P -> Reload Window)".into();
                                                }
                                                Err(e) => self.toast = format!("VS Code Sidebar error: {e}"),
                                            }
                                        }

                                        ui.add_space(2.0);
                                        let win_start_on = self.snapshot.start_with_windows;
                                        let win_btn = if win_start_on {
                                            success_button("Start with Windows: ON")
                                        } else {
                                            egui::Button::new("Start with Windows: OFF").fill(BTN_IDLE)
                                        };
                                        if ui
                                            .add_sized([inner_w, 26.0], win_btn)
                                            .on_hover_text(
                                                "Automatically launch OrbitAgents silently in System Tray at Windows sign-in",
                                            )
                                            .clicked()
                                        {
                                            match self.svc.toggle_start_with_windows() {
                                                Ok(v) => {
                                                    self.toast = if v {
                                                        "Enabled Windows Auto-Start".into()
                                                    } else {
                                                        "Disabled Windows Auto-Start".into()
                                                    };
                                                    self.reload_now();
                                                }
                                                Err(e) => self.toast = format!("Startup error: {e}"),
                                            }
                                        }

                                        ui.add_space(2.0);
                                        ui.horizontal(|ui| {
                                            if ui
                                                .add_sized([half_w, 28.0], egui::Button::new("Register Host"))
                                                .on_hover_text(
                                                    "Writes HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.blindbox.broker so Chrome Extension can connect directly to OrbitAgents.exe",
                                                )
                                                .clicked()
                                            {
                                                match self.svc.register_chrome_native_host() {
                                                    Ok(p) => {
                                                        self.toast = format!(
                                                            "Registered HKCU host -> {}",
                                                            p.display()
                                                        )
                                                    }
                                                    Err(e) => self.toast = format!("Registry error: {e}"),
                                                }
                                            }
                                            if ui
                                                .add_sized([half_w, 28.0], egui::Button::new("Unregister Host"))
                                                .on_hover_text(
                                                    "Deletes the HKCU NativeMessagingHosts key to disconnect Chrome Native Messaging",
                                                )
                                                .clicked()
                                            {
                                                let _ = self.svc.unregister_chrome_native_host();
                                                self.toast = "Removed HKCU Chrome host key".into();
                                            }
                                        });

                                        ui.horizontal(|ui| {
                                            ui.spacing_mut().item_spacing.x = 6.0;
                                            let half_w = ((inner_w - 6.0) / 2.0).max(80.0);
                                            if ui
                                                .add_sized([half_w, 28.0], egui::Button::new("Copy MCP JSON"))
                                                .clicked()
                                            {
                                                let snip = self.svc.build_mcp_snippet_json();
                                                ctx.copy_text(snip);
                                                self.toast = "Copied Antigravity MCP JSON".into();
                                            }
                                            if ui
                                                .add_sized([half_w, 28.0], egui::Button::new("MCP Presets"))
                                                .on_hover_text(
                                                    "1-click toggle recommended External MCP servers (Playwright, GitHub, Memory, Fetch) cleanly without context bloat",
                                                )
                                                .clicked()
                                            {
                                                let cur = crate::mcp_client::read_global_mcp_config_map();
                                                self.mcp_modal.env_inputs.clear();
                                                for preset in crate::mcp_client::recommended_mcp_presets() {
                                                    if let Some(k) = preset.env_key {
                                                        let val = cur
                                                            .get(preset.id)
                                                            .and_then(|c| c.env.get(k))
                                                            .cloned()
                                                            .unwrap_or_default();
                                                        self.mcp_modal.env_inputs.insert(preset.id.to_string(), val);
                                                    }
                                                }
                                                self.mcp_modal.error_msg.clear();
                                                self.mcp_modal.open = true;
                                            }
                                        });

                                        ui.add_space(2.0);
                                        ui.horizontal(|ui| {
                                            ui.spacing_mut().item_spacing.x = 6.0;
                                            let half_w = ((inner_w - 6.0) / 2.0).max(80.0);
                                            let skill_lbl = if let Some(ref cat) = self.skills_modal.catalog {
                                                if cat.folder_count > 0 {
                                                    format!("Skills ({}+{})", cat.builtin_count, cat.folder_count)
                                                } else {
                                                    format!("Agent Skills ({})", cat.total)
                                                }
                                            } else {
                                                "Agent Skills".to_string()
                                            };
                                            if ui
                                                .add_sized(
                                                    [half_w, 28.0],
                                                    egui::Button::new(skill_lbl).fill(BTN_IDLE),
                                                )
                                                .on_hover_text(
                                                    "Load multiple custom skills from your OrbitAgents skills folder (no restart needed)",
                                                )
                                                .clicked()
                                            {
                                                let cat = crate::crud::list_orbit_skills_catalog(None);
                                                self.skills_modal.status_msg = format!(
                                                    "Loaded {} skills ({} folder + {} built-in + {} global)",
                                                    cat.total, cat.folder_count, cat.builtin_count, cat.global_count
                                                );
                                                self.skills_modal.catalog = Some(cat);
                                                self.skills_modal.open = true;
                                            }
                                            if ui
                                                .add_sized(
                                                    [half_w, 28.0],
                                                    egui::Button::new("Open Skills Dir").fill(BTN_IDLE),
                                                )
                                                .on_hover_text(
                                                    "Open the OrbitAgents skills folder in File Explorer to drop custom SKILL.md or .md files",
                                                )
                                                .clicked()
                                            {
                                                match crate::crud::open_orbit_skills_folder() {
                                                    Ok(dir) => {
                                                        self.toast = format!(
                                                            "Opened skills folder -> {}",
                                                            dir.display()
                                                        );
                                                    }
                                                    Err(e) => self.toast = e,
                                                }
                                            }
                                        });

                                        ui.add_space(2.0);
                                        ui.horizontal(|ui| {
                                            ui.spacing_mut().item_spacing.x = 6.0;
                                            let half_w = ((inner_w - 6.0) / 2.0).max(80.0);
                                            if ui
                                                .add_sized([half_w, 28.0], primary_button("Restart App"))
                                                .on_hover_text(
                                                    "Cleanly restarts OrbitAgents using the latest build on disk",
                                                )
                                                .clicked()
                                            {
                                                self.toast = "Restarting OrbitAgents...".into();
                                                control.request_shutdown();
                                                self.svc.request_app_restart();
                                                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                                            }
                                            if ui
                                                .add_sized([half_w, 28.0], danger_button("Quit App"))
                                                .on_hover_text(
                                                    "Shuts down OrbitAgents and closes all active Chrome worker windows",
                                                )
                                                .clicked()
                                            {
                                                control.request_shutdown();
                                                self.svc.request_app_quit();
                                                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                                            }
                                        });
                                    });
                            });
                        },
                    );
                });

                ui.add_space(gap);

                // RIGHT COLUMN (70% width)
                ui.vertical(|ui| {
                    ui.set_width(right_w);

                    let right_top_h = if self.show_activity_panel { top_h } else { avail.y };

                    // Right-Top: Chrome Accounts & Quota + Inline Frameless Window Controls
                    ui.allocate_ui_with_layout(
                        egui::vec2(right_w, right_top_h),
                        egui::Layout::top_down(egui::Align::LEFT),
                        |ui| {
                            card_frame().show(ui, |ui| {
                                ui.set_min_size(egui::vec2(right_w - 30.0, right_top_h - 30.0));
                                ui.set_max_size(egui::vec2(right_w - 28.0, right_top_h - 28.0));
                                let hdr_rect_resp = ui
                                    .horizontal(|ui| {
                                        let online_cnt = self
                                            .snapshot
                                            .slots
                                            .iter()
                                            .filter(|s| s.state != SlotState::Offline)
                                            .count();
                                        ui.label(
                                            egui::RichText::new(format!(
                                                "CHROME ACCOUNTS ({online_cnt}/{})",
                                                self.snapshot.slots.len()
                                            ))
                                            .color(ACCENT_LAVENDER)
                                            .strong(),
                                        );
                                        ui.with_layout(
                                            egui::Layout::right_to_left(egui::Align::Center),
                                            |ui| {
                                                // Inline frameless window controls (Hide to Tray, Maximize, Minimize)
                                                if ui
                                                    .add_sized([30.0, 28.0], egui::Button::new("×"))
                                                    .on_hover_text("Hide to System Tray (keeps running)")
                                                    .clicked()
                                                {
                                                    self.control_hide_to_tray(ctx, control);
                                                }
                                                let max_lbl = if self.maximized { "❐" } else { "□" };
                                                if ui
                                                    .add_sized([30.0, 28.0], egui::Button::new(max_lbl))
                                                    .on_hover_text("Maximize / Restore")
                                                    .clicked()
                                                {
                                                    self.maximized = !self.maximized;
                                                    ctx.send_viewport_cmd(egui::ViewportCommand::Maximized(
                                                        self.maximized,
                                                    ));
                                                }
                                                if ui
                                                    .add_sized([30.0, 28.0], egui::Button::new("—"))
                                                    .on_hover_text("Minimize to Taskbar")
                                                    .clicked()
                                                {
                                                    ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(true));
                                                }
                                                ui.separator();
                                                if ui
                                                    .add_sized([124.0, 28.0], primary_button("+ Add Profile"))
                                                    .clicked()
                                                {
                                                    self.open_add_modal();
                                                }
                                                if ui
                                                    .add_sized(
                                                        [112.0, 28.0],
                                                        egui::Button::new("Refresh Quota"),
                                                    )
                                                    .on_hover_text("Scan real Gemini Usage Limits (gemini.google.com/usage) across connected profiles")
                                                    .clicked()
                                                {
                                                    let n = self.svc.refresh_all_quotas();
                                                    self.toast = format!(
                                                        "Scanning real Gemini Usage Limits on {n} connected profile(s)..."
                                                    );
                                                }
                                                let log_lbl = if self.show_activity_panel {
                                                    "Hide Logs"
                                                } else {
                                                    "Show Logs"
                                                };
                                                if ui
                                                    .add_sized(
                                                        [92.0, 28.0],
                                                        egui::Button::new(log_lbl).fill(
                                                            if self.show_activity_panel {
                                                                BTN_ACTIVE
                                                            } else {
                                                                BTN_IDLE
                                                            },
                                                        ),
                                                    )
                                                    .on_hover_text("Toggle bottom Activity & Logs panel")
                                                    .clicked()
                                                {
                                                    self.show_activity_panel =
                                                        !self.show_activity_panel;
                                                }
                                            },
                                        );
                                    })
                                    .response
                                    .interact(egui::Sense::drag());
                                if hdr_rect_resp.drag_started() {
                                    ctx.send_viewport_cmd(egui::ViewportCommand::StartDrag);
                                }
                                ui.separator();

                                if self.snapshot.slots.is_empty() || !self.snapshot.chrome_detected {
                                    subcard_frame().show(ui, |ui| {
                                        ui.horizontal_wrapped(|ui| {
                                            ui.label(
                                                egui::RichText::new("[Bridge & MCP Ready]")
                                                    .small()
                                                    .strong()
                                                    .color(STATUS_OK),
                                            );
                                            ui.label(
                                                egui::RichText::new(if self.snapshot.chrome_detected {
                                                    "[Chrome Found]"
                                                } else {
                                                    "[Chrome Missing - Install Google Chrome]"
                                                })
                                                .small()
                                                .strong()
                                                .color(if self.snapshot.chrome_detected {
                                                    STATUS_OK
                                                } else {
                                                    STATUS_DANGER
                                                }),
                                            );
                                            ui.label(
                                                egui::RichText::new(
                                                    "Plug & Play: Click '+ Add Profile' to link a Google account, then reload Antigravity IDE once.",
                                                )
                                                .small()
                                                .color(TEXT_MUTED),
                                            );
                                        });
                                    });
                                    ui.add_space(6.0);
                                }

                                if self.snapshot.slots.is_empty() {
                                    ui.add_space(20.0);
                                    ui.centered_and_justified(|ui| {
                                        ui.label(
                                            egui::RichText::new(
                                                "No Chrome profiles configured yet. Click '+ Add Profile' to sign in with Google & auto-setup Extension.",
                                            )
                                            .color(TEXT_MUTED),
                                        );
                                    });
                                } else {
                                    let readiness_map: HashMap<String, bool> = self
                                        .snapshot
                                        .readiness
                                        .iter()
                                        .map(|r| (r.slot_id.clone(), r.installed))
                                        .collect();
                                    let prof_map: HashMap<String, DiscoveredProfile> = self
                                        .snapshot
                                        .discovered_profiles
                                        .iter()
                                        .map(|p| (p.profile_directory.clone(), p.clone()))
                                        .collect();
                                    let list_h = ui.available_height().max(120.0);

                                    egui::ScrollArea::vertical()
                                        .id_salt("profiles_scroll")
                                        .max_height(list_h)
                                        .auto_shrink([false, false])
                                        .show(ui, |ui| {
                                            let slots_clone = self.snapshot.slots.clone();
                                            let row_w = (ui.available_width() - 14.0).max(260.0);
                                            let col_gap = 10.0;
                                            let num_cols = if row_w >= 620.0 { 2 } else { 1 };
                                            let col_w = ((row_w - col_gap * (num_cols as f32 - 1.0)) / num_cols as f32).floor().max(240.0);
                                            let card_body_h = if self.snapshot.manual_slot_models { 268.0 } else { 236.0 };

                                            for pair in slots_clone.chunks(num_cols) {
                                                ui.horizontal(|ui| {
                                                    ui.spacing_mut().item_spacing.x = col_gap;
                                                    for s in pair {
                                                        let ext_ok = readiness_map
                                                            .get(&s.slot_id)
                                                            .copied()
                                                            .unwrap_or(false);
                                                        let prof = prof_map.get(&s.profile_directory);
                                                        let acc_email = prof.and_then(|p| p.user_name.as_deref());
                                                        let acc_name = prof.and_then(|p| p.gaia_name.as_deref());
                                                        let logged_in = acc_email.is_some() || acc_name.is_some();
                                                        let setup_done = ext_ok && logged_in;

                                                        let account_title = match (acc_name, acc_email) {
                                                            (Some(n), Some(e)) => format!("{n} ({e})"),
                                                            (None, Some(e)) => e.to_string(),
                                                            (Some(n), None) => n.to_string(),
                                                            (None, None) => format!(
                                                                "{} (Sign in required)",
                                                                prof.map(|p| p.display_name.as_str())
                                                                    .unwrap_or(&s.profile_directory)
                                                            ),
                                                        };

                                                        let auto_or_free_badge: Option<&'static str> = s.quota.as_ref().and_then(|q| {
                                                            let is_free = q
                                                                .plan_tier
                                                                .as_deref()
                                                                .map(|t| t.to_ascii_lowercase().contains("free"))
                                                                .unwrap_or(false);
                                                            let is_auto_fb = q
                                                                .raw_label
                                                                .as_deref()
                                                                .map(|r| r.contains("auto_fallback:"))
                                                                .unwrap_or(false);
                                                            let is_auto_mdl = q
                                                                .active_model
                                                                .as_deref()
                                                                .map(|m| {
                                                                    let l = m.trim().to_ascii_lowercase();
                                                                    l == "auto" || l == "tự động"
                                                                })
                                                                .unwrap_or(false);
                                                            if is_auto_fb {
                                                                Some("[Auto Fallback]")
                                                            } else if is_free {
                                                                Some("[Free/Auto]")
                                                            } else if is_auto_mdl {
                                                                Some("[Auto]")
                                                            } else {
                                                                None
                                                            }
                                                        });

                                                        subcard_frame().show(ui, |ui| {
                                                            ui.set_min_width((col_w - 22.0).max(210.0));
                                                            ui.set_max_width((col_w - 22.0).max(210.0));
                                                            ui.set_min_height(card_body_h);
                                                            let inner_w = (col_w - 26.0).max(200.0);

                                                            ui.vertical(|ui| {
                                                                ui.spacing_mut().item_spacing.y = 5.0;
                                                                // 1. Account Header
                                                                ui.label(
                                                                    egui::RichText::new(truncate_chars(&account_title, 34))
                                                                        .size(13.5)
                                                                        .strong()
                                                                        .color(TEXT_PRIMARY),
                                                                )
                                                                .on_hover_text(&account_title);
                                                                ui.horizontal(|ui| {
                                                                    ui.label(
                                                                        egui::RichText::new(format!("{:?}", s.state))
                                                                            .color(state_color(s.state))
                                                                            .small()
                                                                            .strong(),
                                                                    );
                                                                    ui.label(
                                                                        egui::RichText::new(if setup_done { "[Ready]" } else { "[Needs Setup]" })
                                                                            .color(if setup_done { STATUS_OK } else { STATUS_WARN })
                                                                            .small(),
                                                                    );
                                                                    if let Some(badge) = auto_or_free_badge {
                                                                        ui.label(
                                                                            egui::RichText::new(badge)
                                                                                .color(STATUS_WARN)
                                                                                .small()
                                                                                .strong(),
                                                                        );
                                                                    }
                                                                    ui.label(
                                                                        egui::RichText::new(format!("{} • {} runs", s.profile_directory, s.jobs_dispatched))
                                                                            .small()
                                                                            .color(TEXT_MUTED),
                                                                    );
                                                                });
                                                                ui.separator();

                                                                // 2. Stacked Uniform Provider Slots (Gemini / Claude / DeepSeek)
                                                                let q_opt = s.quota.as_ref();
                                                                let bar_w = (inner_w - 16.0).max(160.0);

                                                                // --- Google Gemini Row ---
                                                                let gem_exh = q_opt
                                                                    .map(|q| q.status == QuotaStatus::Exhausted || q.remaining_percent.map(|p| p <= 0.0).unwrap_or(false))
                                                                    .unwrap_or(false);
                                                                let gem_rem = q_opt.and_then(|q| q.remaining_percent);
                                                                let gem_wk = q_opt.and_then(|q| q.weekly_remaining_percent);
                                                                let gem_mdl = q_opt.and_then(|q| q.active_model.as_deref()).unwrap_or("Ready");
                                                                let gem_status = if gem_exh {
                                                                    QuotaStatus::Exhausted
                                                                } else if gem_rem.map(|p| p <= 20.0).unwrap_or(false) {
                                                                    QuotaStatus::Low
                                                                } else {
                                                                    QuotaStatus::Ok
                                                                };
                                                                egui::Frame::new()
                                                                    .fill(CARD_ONYX)
                                                                    .stroke(egui::Stroke::new(1.0_f32, if gem_exh { STATUS_DANGER.gamma_multiply(0.75) } else { ACCENT_LAVENDER.gamma_multiply(0.42) }))
                                                                    .corner_radius(egui::CornerRadius::same(6))
                                                                    .inner_margin(egui::Margin::symmetric(8, 5))
                                                                    .show(ui, |ui| {
                                                                        ui.set_min_width(inner_w - 16.0);
                                                                        ui.vertical(|ui| {
                                                                            ui.spacing_mut().item_spacing.y = 3.0;
                                                                            ui.horizontal(|ui| {
                                                                                ui.label(egui::RichText::new("Google Gemini").size(10.8).strong().color(ACCENT_LAVENDER));
                                                                                ui.label(egui::RichText::new(truncate_chars(gem_mdl, 18)).size(9.8).color(TEXT_MUTED));
                                                                                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                                                                    let st_txt = if gem_exh {
                                                                                        "Hết chạy được".to_string()
                                                                                    } else if let Some(p) = gem_rem {
                                                                                        format!("{:.0}% còn lại", p.clamp(0.0, 100.0))
                                                                                    } else {
                                                                                        "Vẫn dùng được".to_string()
                                                                                    };
                                                                                    ui.label(egui::RichText::new(st_txt).size(9.6).strong().color(quota_color(gem_status)));
                                                                                });
                                                                            });
                                                                            if let Some(p5) = gem_rem {
                                                                                let is_real_usage = q_opt.map(|q| q.source == "gemini_usage_page").unwrap_or(false);
                                                                                let r5 = p5.clamp(0.0, 100.0) as f32;
                                                                                let u5 = (100.0 - r5).max(0.0);
                                                                                let tag_5h = if is_real_usage { "5h" } else { "Est." };
                                                                                let pb5 = egui::ProgressBar::new(r5 / 100.0)
                                                                                    .text(egui::RichText::new(format!("{tag_5h}: {:.0}% left ({:.0}% used)", r5, u5)).size(9.5).strong().color(TEXT_PRIMARY))
                                                                                    .fill(quota_color(gem_status))
                                                                                    .corner_radius(4.0);
                                                                                ui.add_sized([bar_w, 13.0], pb5)
                                                                                    .on_hover_text(format!("{} • Reset: {}", if is_real_usage { "Real google.com/usage" } else { "Local estimate" }, q_opt.and_then(|q| q.reset_at.as_deref()).unwrap_or("-")));
                                                                            }
                                                                            if let Some(pw) = gem_wk {
                                                                                let rw = pw.clamp(0.0, 100.0) as f32;
                                                                                let uw = (100.0 - rw).max(0.0);
                                                                                let pbw = egui::ProgressBar::new(rw / 100.0)
                                                                                    .text(egui::RichText::new(format!("Wk: {:.0}% left ({:.0}% used)", rw, uw)).size(9.5).strong().color(TEXT_PRIMARY))
                                                                                    .fill(if rw <= 0.0 { STATUS_DANGER } else { egui::Color32::from_rgb(6, 182, 212) })
                                                                                    .corner_radius(4.0);
                                                                                ui.add_sized([bar_w, 13.0], pbw)
                                                                                    .on_hover_text(format!("Weekly Reset: {}", q_opt.and_then(|q| q.weekly_reset_at.as_deref()).unwrap_or("-")));
                                                                            }
                                                                        });
                                                                    });

                                                                // --- Anthropic Claude & DeepSeek Chat Rows (always shown cleanly with status slot!) ---
                                                                for (pid, title, accent) in [
                                                                    ("claude", "Anthropic Claude", egui::Color32::from_rgb(245, 158, 11)),
                                                                    ("deepseek", "DeepSeek Chat", egui::Color32::from_rgb(56, 189, 248)),
                                                                ] {
                                                                    let pa_opt = s.provider_accounts.get(pid);
                                                                    let live_mdl = q_opt
                                                                        .and_then(|q| q.available_models.as_ref())
                                                                        .and_then(|ms| ms.iter().find(|m| m.provider.eq_ignore_ascii_case(pid) && m.selected))
                                                                        .or_else(|| {
                                                                            q_opt
                                                                                .and_then(|q| q.available_models.as_ref())
                                                                                .and_then(|ms| ms.iter().find(|m| m.provider.eq_ignore_ascii_case(pid)))
                                                                        })
                                                                        .map(|m| m.name.clone());
                                                                    let present = pa_opt.is_some() || live_mdl.is_some();
                                                                    let is_logged_out = pa_opt
                                                                        .map(|pa| pa.auth_status == crate::broker::models::ProviderAuthStatus::LoginRequired)
                                                                        .unwrap_or(false);
                                                                    let is_exh = pa_opt
                                                                        .map(|pa| {
                                                                            pa.auth_status == crate::broker::models::ProviderAuthStatus::RateLimited
                                                                                || pa.meter.session_remaining_percent.map(|p| p <= 0.0).unwrap_or(false)
                                                                        })
                                                                        .unwrap_or(false);
                                                                    let rem_opt = pa_opt.and_then(|pa| pa.meter.session_remaining_percent);
                                                                    let req_1h = pa_opt.map(|pa| pa.meter.requests_last_1h).unwrap_or(0);
                                                                    let rst_opt = pa_opt.and_then(|pa| pa.meter.session_reset_at.as_deref());
                                                                    let act_lbl = pa_opt
                                                                        .and_then(|pa| pa.active_model.as_deref())
                                                                        .or(live_mdl.as_deref())
                                                                        .unwrap_or("—");
                                                                    let b_col = if is_exh {
                                                                        STATUS_DANGER.gamma_multiply(0.75)
                                                                    } else if is_logged_out {
                                                                        STATUS_WARN.gamma_multiply(0.65)
                                                                    } else if present {
                                                                        accent.gamma_multiply(0.45)
                                                                    } else {
                                                                        BORDER_AMETHYST.gamma_multiply(0.7)
                                                                    };

                                                                    egui::Frame::new()
                                                                        .fill(CARD_ONYX)
                                                                        .stroke(egui::Stroke::new(1.0_f32, b_col))
                                                                        .corner_radius(egui::CornerRadius::same(6))
                                                                        .inner_margin(egui::Margin::symmetric(8, 5))
                                                                        .show(ui, |ui| {
                                                                            ui.set_min_width(inner_w - 16.0);
                                                                            ui.vertical(|ui| {
                                                                                ui.spacing_mut().item_spacing.y = 2.5;
                                                                                ui.horizontal(|ui| {
                                                                                    ui.label(
                                                                                        egui::RichText::new(title)
                                                                                            .size(10.8)
                                                                                            .strong()
                                                                                            .color(if present && !is_logged_out { accent } else { TEXT_MUTED }),
                                                                                    );
                                                                                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                                                                        let (st_txt, st_col) = if is_logged_out {
                                                                                            ("Chưa đăng nhập".to_string(), STATUS_WARN)
                                                                                        } else if !present {
                                                                                            ("Chưa kiểm tra · Setup".to_string(), TEXT_MUTED)
                                                                                        } else if is_exh {
                                                                                            ("Hết chạy được".to_string(), STATUS_DANGER)
                                                                                        } else if let Some(p) = rem_opt {
                                                                                            (format!("{:.0}% còn lại", p.clamp(0.0, 100.0)), if p <= 20.0 { STATUS_WARN } else { STATUS_OK })
                                                                                        } else {
                                                                                            ("Vẫn dùng được".to_string(), STATUS_OK)
                                                                                        };
                                                                                        ui.label(egui::RichText::new(st_txt).size(9.6).strong().color(st_col));
                                                                                    });
                                                                                });
                                                                                if is_logged_out {
                                                                                    ui.label(egui::RichText::new("Chưa đăng nhập • Bấm Setup để đăng nhập profile này").size(9.2).color(STATUS_WARN));
                                                                                } else if let Some(p) = rem_opt {
                                                                                    let pr = p.clamp(0.0, 100.0) as f32;
                                                                                    let pb = egui::ProgressBar::new(pr / 100.0)
                                                                                        .text(egui::RichText::new(format!("{} · {:.0}% left", truncate_chars(act_lbl, 16), pr)).size(9.3).color(TEXT_PRIMARY))
                                                                                        .fill(if pr <= 0.0 { STATUS_DANGER } else if pr <= 20.0 { STATUS_WARN } else { accent })
                                                                                        .corner_radius(4.0);
                                                                                    ui.add_sized([bar_w, 13.0], pb)
                                                                                        .on_hover_text(format!("Reset: {}", rst_opt.unwrap_or("auto-refresh")));
                                                                                } else if !present {
                                                                                    ui.label(egui::RichText::new("Bấm Setup để đăng nhập tab trên profile này").size(9.2).color(TEXT_MUTED));
                                                                                } else if is_exh {
                                                                                    ui.label(egui::RichText::new(format!("{} • Reset: {} • ↻ Đang chờ hồi", truncate_chars(act_lbl, 16), rst_opt.unwrap_or("chưa rõ"))).size(9.2).color(STATUS_DANGER));
                                                                                } else {
                                                                                    let note = if req_1h > 0 {
                                                                                        format!("{} • Không đo % · {req_1h} req/h", truncate_chars(act_lbl, 18))
                                                                                    } else {
                                                                                        format!("{} • Không đo % · Vẫn dùng được", truncate_chars(act_lbl, 18))
                                                                                    };
                                                                                    ui.label(egui::RichText::new(note).size(9.2).color(TEXT_MUTED));
                                                                                }
                                                                            });
                                                                        });
                                                                }

                                                                // 3. Live Agent Activity Strip (inside vertical layout — zero overlap!)
                                                                if s.state == SlotState::Busy {
                                                                    let elapsed = s
                                                                        .active_job_started_at
                                                                        .map(|t| (chrono::Utc::now() - t).num_seconds().max(0))
                                                                        .unwrap_or(0);
                                                                    let hud_lbl = s
                                                                        .active_role_label
                                                                        .as_deref()
                                                                        .unwrap_or("Active Agent");
                                                                    egui::Frame::new()
                                                                        .fill(egui::Color32::from_rgb(20, 32, 52))
                                                                        .stroke(egui::Stroke::new(1.0_f32, ACCENT_VIOLET_SOFT.gamma_multiply(0.75)))
                                                                        .corner_radius(egui::CornerRadius::same(6))
                                                                        .inner_margin(egui::Margin::symmetric(8, 4))
                                                                        .show(ui, |ui| {
                                                                            ui.set_min_width(inner_w - 16.0);
                                                                            ui.horizontal(|ui| {
                                                                                ui.label(
                                                                                    egui::RichText::new("● LIVE")
                                                                                        .size(10.5)
                                                                                        .strong()
                                                                                        .color(STATUS_OK),
                                                                                );
                                                                                ui.label(
                                                                                    egui::RichText::new(format!(
                                                                                        "{}  •  {}s",
                                                                                        truncate_chars(hud_lbl, 18),
                                                                                        elapsed
                                                                                    ))
                                                                                    .size(10.5)
                                                                                    .strong()
                                                                                    .color(TEXT_PRIMARY),
                                                                                );
                                                                                if let Some(ref jid) = s.active_job_id {
                                                                                    ui.with_layout(
                                                                                        egui::Layout::right_to_left(egui::Align::Center),
                                                                                        |ui| {
                                                                                            if ui
                                                                                                .add_sized([54.0, 22.0], danger_button("Stop"))
                                                                                                .on_hover_text("Cancel active job on this Chrome profile")
                                                                                                .clicked()
                                                                                            {
                                                                                                let _ = self.svc.cancel_slot_job(jid);
                                                                                                self.toast = format!("Stopped job on {}", s.profile_directory);
                                                                                                self.reload_now();
                                                                                            }
                                                                                        },
                                                                                    );
                                                                                }
                                                                            });
                                                                        });
                                                                }

                                                                // 4. Footer Actions pinned cleanly at bottom
                                                                ui.add_space(2.0);
                                                                ui.horizontal(|ui| {
                                                                    if ui
                                                                        .add_sized([60.0, 26.0], egui::Button::new("Setup"))
                                                                        .on_hover_text("Open 1 Chrome window with Gemini, Claude & DeepSeek tabs to sign in freely")
                                                                        .clicked()
                                                                    {
                                                                        ctx.copy_text(self.svc.extension_dir().to_string_lossy().to_string());
                                                                        match self.svc.launch_setup_chrome_for_profile(&s.profile_directory, Some(&s.target_url)) {
                                                                            Ok(_) => self.toast = format!("Opened Setup window for {} (Gemini + Claude + DeepSeek)", s.profile_directory),
                                                                            Err(e) => self.toast = format!("Failed to open Chrome: {e}"),
                                                                        }
                                                                    }
                                                                    let toggle_tip = if s.enabled {
                                                                        "Enabled — click to disable this profile"
                                                                    } else {
                                                                        "Disabled — click to enable this profile"
                                                                    };
                                                                    let toggle_btn = if s.enabled {
                                                                        success_button("ON")
                                                                    } else {
                                                                        danger_button("OFF")
                                                                    };
                                                                    if ui
                                                                        .add_sized([48.0, 26.0], toggle_btn)
                                                                        .on_hover_text(toggle_tip)
                                                                        .clicked()
                                                                    {
                                                                        let _ = self.svc.toggle_slot(&s.slot_id);
                                                                        self.reload_now();
                                                                    }
                                                                    if s.state == SlotState::Quarantined
                                                                        && ui.add_sized([66.0, 26.0], primary_button("Release")).clicked()
                                                                    {
                                                                        let _ = self.svc.release_quarantine(&s.slot_id);
                                                                        self.reload_now();
                                                                    }
                                                                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                                                        let del_btn = egui::Button::new(
                                                                            egui::RichText::new("Delete").color(STATUS_DANGER_RIM),
                                                                        )
                                                                        .fill(BTN_IDLE)
                                                                        .stroke(egui::Stroke::new(1.0_f32, STATUS_DANGER.gamma_multiply(0.45)));
                                                                        if ui.add_sized([58.0, 26.0], del_btn).clicked() {
                                                                            let _ = self.svc.delete_slot(&s.slot_id);
                                                                            self.toast = format!("Deleted {}", s.slot_id);
                                                                            self.reload_now();
                                                                        }
                                                                    });
                                                                });
                                                    if self.snapshot.manual_slot_models {
                                                        ui.add_space(4.0);
                                                        ui.horizontal(|ui| {
                                                            ui.label(
                                                                egui::RichText::new("Manual Model:")
                                                                    .small()
                                                                    .color(TEXT_MUTED),
                                                            );
                                                            let slot_prov = s
                                                                .quota
                                                                .as_ref()
                                                                .and_then(|q| q.provider.as_deref())
                                                                .unwrap_or("gemini");
                                                            let slot_catalog: Vec<&DiscoveredModel> = self
                                                                .snapshot
                                                                .available_models
                                                                .iter()
                                                                .filter(|m| m.provider == slot_prov)
                                                                .collect();
                                                            let cur_raw = self
                                                                .snapshot
                                                                .slot_models
                                                                .get(&s.slot_id)
                                                                .map(|v| v.as_str())
                                                                .unwrap_or("");
                                                            let cur_lower = cur_raw.trim().to_ascii_lowercase();
                                                            let mut cur_base = if cur_lower.is_empty()
                                                                || cur_lower == "follow"
                                                                || cur_lower == "follow_all"
                                                                || cur_lower == "global"
                                                            {
                                                                "Follow All".to_string()
                                                            } else if let Some(m) = match_discovered_model(
                                                                &self.snapshot.available_models,
                                                                cur_raw,
                                                                Some(slot_prov),
                                                            ) {
                                                                m.name.clone()
                                                            } else {
                                                                cur_raw.split('(').next().unwrap_or(cur_raw).trim().to_string()
                                                            };
                                                            let mut cur_eff = if cur_lower.contains("low") || cur_lower.contains("thấp") {
                                                                "Low".to_string()
                                                            } else if cur_lower.contains("medium") || cur_lower.contains("med") || cur_lower.contains("trung bình") {
                                                                "Medium".to_string()
                                                            } else if cur_lower.contains("high") || cur_lower.contains("cao") {
                                                                "High".to_string()
                                                            } else {
                                                                self.snapshot.thinking_level.clone()
                                                            };
                                                            let prev_base = cur_base.clone();
                                                            let prev_eff = cur_eff.clone();

                                                            egui::ComboBox::from_id_salt(format!("slot_mdl_{}", s.slot_id))
                                                                .width(136.0)
                                                                .selected_text(&cur_base)
                                                                .show_ui(ui, |ui| {
                                                                    ui.selectable_value(&mut cur_base, "Follow All".to_string(), "Follow All");
                                                                    for m in &slot_catalog {
                                                                        ui.selectable_value(&mut cur_base, m.name.clone(), &m.name);
                                                                    }
                                                                });

                                                            let needs_effort = if cur_base == "Follow All" {
                                                                false
                                                            } else {
                                                                match_discovered_model(&self.snapshot.available_models, &cur_base, Some(slot_prov))
                                                                    .map(|m| m.supports_effort)
                                                                    .unwrap_or_else(|| {
                                                                        matches!(
                                                                            crate::config::SystemConfig::resolve_semantic_tier(&cur_base),
                                                                            "fast" | "pro"
                                                                        )
                                                                    })
                                                            };
                                                            if needs_effort {
                                                                ui.label(
                                                                    egui::RichText::new("Effort:")
                                                                        .small()
                                                                        .color(TEXT_MUTED),
                                                                );
                                                                egui::ComboBox::from_id_salt(format!("slot_eff_{}", s.slot_id))
                                                                    .width(90.0)
                                                                    .selected_text(&cur_eff)
                                                                    .show_ui(ui, |ui| {
                                                                        for lvl in AVAILABLE_THINKING_LEVELS {
                                                                            ui.selectable_value(&mut cur_eff, (*lvl).to_string(), *lvl);
                                                                        }
                                                                    });
                                                            }

                                                            if cur_base != prev_base || (needs_effort && cur_eff != prev_eff) {
                                                                let new_val: Option<String> = if cur_base == "Follow All" {
                                                                    None
                                                                } else if !needs_effort {
                                                                    Some(cur_base.clone())
                                                                } else {
                                                                    Some(format!("{cur_base} ({cur_eff})"))
                                                                };
                                                                let _ = self.svc.set_slot_model(&s.slot_id, new_val.as_deref());
                                                                self.toast = format!(
                                                                    "{}: {}",
                                                                    s.profile_directory,
                                                                    new_val.as_deref().unwrap_or("Follow All")
                                                                );
                                                                self.reload_now();
                                                            }
                                                        });
                                                    }
                                                            }); // end card ui.vertical
                                                });
                                                } // end for s in pair
                                                }); // end horizontal row
                                                ui.add_space(6.0);
                                            } // end for pair in chunks
                                        });
                                }
                            });
                        },
                    );

                    if self.show_activity_panel {
                        ui.add_space(gap);

                        // Right-Bottom (70% x 40%): Activity & Load Monitor
                        ui.allocate_ui_with_layout(
                            egui::vec2(right_w, bot_h),
                            egui::Layout::top_down(egui::Align::LEFT),
                            |ui| {
                                card_frame().show(ui, |ui| {
                                    ui.set_min_size(egui::vec2(right_w - 30.0, bot_h - 30.0));
                                    ui.horizontal(|ui| {
                                        ui.label(
                                            egui::RichText::new("ACTIVITY & LOAD MONITOR")
                                                .color(ACCENT_LAVENDER)
                                                .strong(),
                                        );
                                        ui.separator();
                                        ui.selectable_value(
                                            &mut self.bottom_tab,
                                            BottomTab::Jobs,
                                            format!("Jobs ({})", self.snapshot.jobs.len()),
                                        );
                                        ui.selectable_value(
                                            &mut self.bottom_tab,
                                            BottomTab::Logs,
                                            format!("Logs ({})", self.logs.len()),
                                        );
                                        ui.with_layout(
                                            egui::Layout::right_to_left(egui::Align::Center),
                                            |ui| {
                                                if ui
                                                    .add_sized([58.0, 24.0], egui::Button::new("Hide"))
                                                    .on_hover_text("Collapse bottom activity panel")
                                                    .clicked()
                                                {
                                                    self.show_activity_panel = false;
                                                }
                                            },
                                        );
                                    });
                                    ui.separator();

                                    match self.bottom_tab {
                                        BottomTab::Jobs => {
                                            let dist_summary: Vec<String> = self
                                                .snapshot
                                                .slots
                                                .iter()
                                                .map(|s| format!("{}: {}", s.profile_directory, s.jobs_dispatched))
                                                .collect();
                                            if !dist_summary.is_empty() {
                                                subcard_frame().show(ui, |ui| {
                                                    ui.set_min_width(right_w - 58.0);
                                                    ui.label(
                                                        egui::RichText::new(format!(
                                                            "Fair distribution across profiles  •  {}",
                                                            dist_summary.join("  |  ")
                                                        ))
                                                        .small()
                                                        .color(ACCENT_LAVENDER),
                                                    );
                                                });
                                                ui.add_space(4.0);
                                            }
                                            let jobs_h = ui.available_height().max(80.0);
                                            egui::ScrollArea::vertical()
                                                .id_salt("jobs_scroll")
                                                .max_height(jobs_h)
                                                .auto_shrink([false, false])
                                                .show(ui, |ui| {
                                                    if self.snapshot.jobs.is_empty() {
                                                        ui.label(
                                                            egui::RichText::new("No jobs dispatched from Antigravity MCP yet.")
                                                                .color(TEXT_MUTED),
                                                        );
                                                    } else {
                                                        egui::Grid::new("jobs_grid")
                                                            .striped(true)
                                                            .min_col_width(90.0)
                                                            .show(ui, |ui| {
                                                                ui.label(egui::RichText::new("Job ID").strong());
                                                                ui.label(egui::RichText::new("Role").strong());
                                                                ui.label(egui::RichText::new("Slot").strong());
                                                                ui.label(egui::RichText::new("Status").strong());
                                                                ui.label(egui::RichText::new("Attempt").strong());
                                                                ui.label(egui::RichText::new("Error").strong());
                                                                ui.end_row();

                                                                for j in self.snapshot.jobs.iter().take(25) {
                                                                    ui.label(egui::RichText::new(&j.job_id).monospace().small().color(TEXT_PRIMARY));
                                                                    ui.label(egui::RichText::new(&j.role_required).small().color(TEXT_MUTED));
                                                                    ui.label(egui::RichText::new(j.assigned_slot_id.as_deref().unwrap_or("-")).small().color(TEXT_PRIMARY));
                                                                    let st_str = format!("{:?}", j.status);
                                                                    let st_col = match st_str.as_str() {
                                                                        "Completed" => STATUS_OK,
                                                                        "Running" | "Dispatched" | "Extracting" => ACCENT_VIOLET_SOFT,
                                                                        "DeadLetter" | "Cancelled" => STATUS_DANGER,
                                                                        _ => STATUS_WARN,
                                                                    };
                                                                    ui.label(egui::RichText::new(st_str).small().strong().color(st_col));
                                                                    ui.label(egui::RichText::new(format!("{}/{}", j.attempt, j.max_retries)).monospace().small().color(TEXT_MUTED));
                                                                    match j.error_code.as_deref() {
                                                                        Some(ec) if !ec.is_empty() => {
                                                                            ui.label(egui::RichText::new(ec).small().strong().color(STATUS_DANGER));
                                                                        }
                                                                        _ => {
                                                                            ui.label(egui::RichText::new("-").small().color(TEXT_MUTED));
                                                                        }
                                                                    }
                                                                    ui.end_row();
                                                                }
                                                            });
                                                    }
                                                });
                                        }
                                        BottomTab::Logs => {
                                            let logs_h = ui.available_height().max(80.0);
                                            egui::ScrollArea::vertical()
                                                .id_salt("logs_scroll")
                                                .max_height(logs_h)
                                                .auto_shrink([false, false])
                                                .show(ui, |ui| {
                                                    if self.logs.is_empty() {
                                                        ui.label(
                                                            egui::RichText::new("No log entries yet.")
                                                                .color(TEXT_MUTED),
                                                        );
                                                    } else {
                                                        for line in &self.logs {
                                                            ui.label(
                                                                egui::RichText::new(line)
                                                                    .small()
                                                                    .monospace()
                                                                    .color(TEXT_MUTED),
                                                            );
                                                        }
                                                    }
                                                });
                                        }
                                    }
                                });
                            },
                        );
                    }
                });
            });
        });

        // Dimmed backdrop scrim whenever any modal popup is active
        if self.modal.open || self.drive_modal.open || self.mcp_modal.open || self.skills_modal.open {
            paint_modal_backdrop(ctx);
        }

        // Guided 1-by-1 "+ Add Chrome Worker Profile" Modal
        if self.modal.open {
            let mut open = self.modal.open;
            egui::Window::new("+ Add Chrome Worker Profile")
                .open(&mut open)
                .collapsible(false)
                .resizable(false)
                .frame(modal_frame())
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, egui::vec2(0.0, 0.0))
                .fixed_size(egui::vec2(480.0, 360.0))
                .show(ctx, |ui| {
                    ui.horizontal(|ui| {
                        if ui
                            .selectable_label(
                                self.modal.mode == AddProfileMode::Existing,
                                "Select Existing Profile",
                            )
                            .clicked()
                        {
                            self.modal.mode = AddProfileMode::Existing;
                            if !self.modal.selected_existing.is_empty() {
                                self.modal.slot_id =
                                    BridgeUiService::sanitize_slot_id(&self.modal.selected_existing);
                            }
                        }
                        if ui
                            .selectable_label(
                                self.modal.mode == AddProfileMode::NewCustom,
                                "Create New Profile",
                            )
                            .clicked()
                        {
                            self.modal.mode = AddProfileMode::NewCustom;
                            self.modal.slot_id =
                                BridgeUiService::sanitize_slot_id(&self.modal.custom_dir);
                        }
                    });
                    ui.separator();

                    let configured: HashSet<String> = self
                        .snapshot
                        .slots
                        .iter()
                        .map(|s| s.profile_directory.clone())
                        .collect();
                    let available: Vec<DiscoveredProfile> = self
                        .snapshot
                        .discovered_profiles
                        .iter()
                        .filter(|p| !configured.contains(&p.profile_directory))
                        .cloned()
                        .collect();

                    if self.modal.mode == AddProfileMode::Existing {
                        ui.label("Chrome Profile (Local State):");
                        let sel_text = if self.modal.selected_existing.is_empty() {
                            "(No unconfigured profiles left)".to_string()
                        } else {
                            self.modal.selected_existing.clone()
                        };
                        egui::ComboBox::from_id_salt("modal_existing_prof")
                            .width(420.0)
                            .selected_text(sel_text)
                            .show_ui(ui, |ui| {
                                for p in &available {
                                    let lbl = match &p.user_name {
                                        Some(u) => format!("{} — {} ({})", p.profile_directory, p.display_name, u),
                                        None => format!("{} — {}", p.profile_directory, p.display_name),
                                    };
                                    if ui
                                        .selectable_value(
                                            &mut self.modal.selected_existing,
                                            p.profile_directory.clone(),
                                            lbl,
                                        )
                                        .clicked()
                                    {
                                        self.modal.slot_id = BridgeUiService::sanitize_slot_id(
                                            &p.profile_directory,
                                        );
                                    }
                                }
                            });
                    } else {
                        ui.label("New Profile Directory Name (e.g. Worker_1):");
                        if ui.text_edit_singleline(&mut self.modal.custom_dir).changed() {
                            self.modal.slot_id =
                                BridgeUiService::sanitize_slot_id(&self.modal.custom_dir);
                        }
                    }

                    ui.horizontal(|ui| {
                        ui.vertical(|ui| {
                            ui.label("Slot ID:");
                            ui.text_edit_singleline(&mut self.modal.slot_id);
                        });
                        ui.vertical(|ui| {
                            ui.label("Role:");
                            egui::ComboBox::from_id_salt("modal_role")
                                .selected_text(&self.modal.role)
                                .show_ui(ui, |ui| {
                                    for r in AVAILABLE_ROLES {
                                        ui.selectable_value(&mut self.modal.role, (*r).to_string(), *r);
                                    }
                                });
                        });
                    });

                    ui.horizontal(|ui| {
                        ui.vertical(|ui| {
                            ui.label("Priority:");
                            ui.text_edit_singleline(&mut self.modal.priority_str);
                        });
                    });

                    ui.label("Target URL:");
                    ui.text_edit_singleline(&mut self.modal.target_url);

                    ui.label("Proxy URL (optional):");
                    ui.text_edit_singleline(&mut self.modal.proxy_url);

                    ui.separator();
                    ui.horizontal(|ui| {
                        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                            if ui
                                .add_sized([215.0, 30.0], primary_button("Save & Launch Chrome Setup"))
                                .clicked()
                            {
                                self.save_modal_profile(ctx, true);
                            }
                            if ui.add_sized([92.0, 30.0], egui::Button::new("Save Only")).clicked() {
                                self.save_modal_profile(ctx, false);
                            }
                            if ui.add_sized([76.0, 30.0], egui::Button::new("Cancel")).clicked() {
                                self.modal.open = false;
                            }
                        });
                    });
                });
            if !open {
                self.modal.open = false;
            }
        }

        // Google Drive Storage Bridge Configuration Modal
        if self.drive_modal.open {
            let mut d_open = self.drive_modal.open;
            egui::Window::new("Google Drive Storage Bridge")
                .open(&mut d_open)
                .collapsible(false)
                .resizable(false)
                .frame(modal_frame())
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, egui::vec2(0.0, 0.0))
                .fixed_size(egui::vec2(500.0, 325.0))
                .show(ctx, |ui| {
                    ui.label(
                        egui::RichText::new(
                            "Configure the local Google Drive for Desktop sync folder used when Store: Drive is active.",
                        )
                        .small()
                        .color(TEXT_MUTED),
                    );
                    ui.add_space(6.0);

                    ui.label("Google Drive Account (email or label):");
                    let discovered_emails: Vec<String> = self
                        .snapshot
                        .discovered_profiles
                        .iter()
                        .filter_map(|p| p.user_name.clone())
                        .collect();
                    ui.horizontal(|ui| {
                        ui.add_sized(
                            [250.0, 26.0],
                            egui::TextEdit::singleline(&mut self.drive_modal.account_input),
                        );
                        egui::ComboBox::from_id_salt("drive_acc_pick")
                            .width(180.0)
                            .selected_text("Pick Chrome email")
                            .show_ui(ui, |ui| {
                                for email in &discovered_emails {
                                    ui.selectable_value(
                                        &mut self.drive_modal.account_input,
                                        email.clone(),
                                        email,
                                    );
                                }
                            });
                    });

                    ui.add_space(6.0);
                    ui.label("Drive Sync Folder Path:");
                    ui.horizontal(|ui| {
                        ui.add_sized(
                            [290.0, 26.0],
                            egui::TextEdit::singleline(&mut self.drive_modal.path_input),
                        );
                        if ui.button("Browse...").clicked() {
                            if let Some(picked) = browse_windows_folder(
                                &self.drive_modal.path_input,
                                "Select Google Drive Sync folder",
                            ) {
                                self.drive_modal.path_input = picked;
                                self.drive_modal.error_msg.clear();
                            }
                        }
                        if ui.button("Auto-Detect").clicked() {
                            if let Some(first) = detect_google_drive_paths().into_iter().next() {
                                self.drive_modal.path_input = first;
                                self.drive_modal.error_msg.clear();
                            } else {
                                self.drive_modal.error_msg =
                                    "No default Google Drive folder detected (checked G:\\My Drive, D:\\Google Drive, %USERPROFILE%\\Google Drive)".into();
                            }
                        }
                    });

                    let p_trim = self.drive_modal.path_input.trim();
                    if !p_trim.is_empty() {
                        let exists = Path::new(p_trim).exists();
                        ui.label(
                            egui::RichText::new(if exists {
                                format!("Status: Folder exists ({p_trim})")
                            } else {
                                format!("Status: Folder will be created on Save ({p_trim})")
                            })
                            .small()
                            .color(if exists { STATUS_OK } else { STATUS_WARN }),
                        );
                    }

                    if !self.drive_modal.error_msg.is_empty() {
                        ui.label(
                            egui::RichText::new(&self.drive_modal.error_msg)
                                .small()
                                .color(STATUS_DANGER),
                        );
                    }

                    ui.separator();
                    ui.horizontal(|ui| {
                        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                            if ui
                                .add_sized([165.0, 30.0], primary_button("Save & Enable Drive"))
                                .clicked()
                            {
                                match self.svc.set_drive_config(
                                    &self.drive_modal.path_input,
                                    &self.drive_modal.account_input,
                                ) {
                                    Ok(_) => {
                                        self.drive_modal.open = false;
                                        self.toast = format!(
                                            "Drive Storage enabled: {}",
                                            self.drive_modal.path_input.trim()
                                        );
                                        self.reload_now();
                                    }
                                    Err(e) => {
                                        self.drive_modal.error_msg = e;
                                    }
                                }
                            }
                            if ui.add_sized([76.0, 30.0], egui::Button::new("Cancel")).clicked() {
                                self.drive_modal.open = false;
                            }
                        });
                    });
                });
            if !d_open {
                self.drive_modal.open = false;
            }
        }

        if self.mcp_modal.open {
            let mut m_open = self.mcp_modal.open;
            let cur_map = crate::mcp_client::read_global_mcp_config_map();
            egui::Window::new("External MCP Presets (Zero-Bloat)")
                .open(&mut m_open)
                .collapsible(false)
                .resizable(false)
                .frame(modal_frame())
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, egui::vec2(0.0, 0.0))
                .default_width(530.0)
                .show(ctx, |ui| {
                    ui.label(
                        egui::RichText::new(
                            "Enable only the 1-2 external MCP servers you currently need so prompt context stays crisp. Saved into mcp_servers.json (live on next turn).",
                        )
                        .small()
                        .color(TEXT_MUTED),
                    );
                    ui.add_space(8.0);
                    for preset in crate::mcp_client::recommended_mcp_presets() {
                        let enabled = cur_map
                            .get(preset.id)
                            .map(|c| !c.disabled)
                            .unwrap_or(false);
                        egui::Frame::new()
                            .fill(CARD_ONYX)
                            .stroke(egui::Stroke::new(
                                1.0_f32,
                                if enabled { STATUS_OK.gamma_multiply(0.65) } else { BORDER_AMETHYST },
                            ))
                            .corner_radius(egui::CornerRadius::same(8))
                            .inner_margin(egui::Margin::symmetric(12, 9))
                            .show(ui, |ui| {
                                ui.horizontal(|ui| {
                                    ui.vertical(|ui| {
                                        ui.set_width(370.0);
                                        ui.label(egui::RichText::new(preset.title).strong().color(TEXT_PRIMARY));
                                        ui.label(egui::RichText::new(preset.description).small().color(TEXT_MUTED));
                                        if let Some(env_k) = preset.env_key {
                                            let buf = self
                                                .mcp_modal
                                                .env_inputs
                                                .entry(preset.id.to_string())
                                                .or_default();
                                            ui.horizontal(|ui| {
                                                ui.label(egui::RichText::new(format!("{env_k}:")).small().color(TEXT_MUTED));
                                                ui.add_sized(
                                                    [210.0, 24.0],
                                                    egui::TextEdit::singleline(buf).password(true).hint_text(preset.env_hint),
                                                );
                                            });
                                        }
                                    });
                                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                        let btn = if enabled {
                                            success_button("ON")
                                        } else {
                                            egui::Button::new("OFF").fill(BTN_IDLE)
                                        };
                                        if ui.add_sized([68.0, 28.0], btn).clicked() {
                                            let env_val = self
                                                .mcp_modal
                                                .env_inputs
                                                .get(preset.id)
                                                .map(String::as_str);
                                            match crate::mcp_client::toggle_global_mcp_preset(preset.id, !enabled, env_val) {
                                                Ok(p) => {
                                                    self.mcp_modal.error_msg.clear();
                                                    self.toast = format!(
                                                        "MCP preset '{}' {} ({})",
                                                        preset.id,
                                                        if !enabled { "enabled" } else { "disabled" },
                                                        p.display()
                                                    );
                                                }
                                                Err(e) => self.mcp_modal.error_msg = e,
                                            }
                                        }
                                    });
                                });
                            });
                        ui.add_space(5.0);
                    }
                    if !self.mcp_modal.error_msg.is_empty() {
                        ui.label(egui::RichText::new(&self.mcp_modal.error_msg).small().color(STATUS_DANGER));
                    }
                    ui.add_space(4.0);
                    ui.separator();
                    ui.add_space(4.0);
                    ui.horizontal(|ui| {
                        if ui.add_sized([164.0, 28.0], egui::Button::new("Open mcp_servers.json")).clicked() {
                            let p = crate::mcp_client::ensure_default_mcp_config_file();
                            crate::desktop::tray::open_url_in_default_browser(&p.to_string_lossy());
                        }
                        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                            if ui.add_sized([82.0, 28.0], egui::Button::new("Close")).clicked() {
                                self.mcp_modal.open = false;
                            }
                        });
                    });
                });
            if !m_open {
                self.mcp_modal.open = false;
            }
        }

        if self.skills_modal.open {
            let mut s_open = self.skills_modal.open;
            let cat = self
                .skills_modal
                .catalog
                .get_or_insert_with(|| crate::crud::list_orbit_skills_catalog(None))
                .clone();
            egui::Window::new("OrbitAgents — Custom Skills Folder")
                .open(&mut s_open)
                .collapsible(false)
                .resizable(false)
                .frame(modal_frame())
                .order(egui::Order::Foreground)
                .anchor(egui::Align2::CENTER_CENTER, egui::vec2(0.0, 0.0))
                .fixed_size(egui::vec2(560.0, 485.0))
                .show(ctx, |ui| {
                    ui.label(
                        egui::RichText::new(
                            "Drop multiple skills (<name>/SKILL.md or <name>.md) into this folder, then click Load / Reload Skills. OrbitAgents loads all of them automatically alongside built-in and global skills.",
                        )
                        .small()
                        .color(TEXT_MUTED),
                    );
                    ui.add_space(8.0);
                    egui::Frame::new()
                        .fill(CARD_ONYX)
                        .stroke(egui::Stroke::new(1.0_f32, BORDER_AMETHYST))
                        .corner_radius(egui::CornerRadius::same(8))
                        .inner_margin(egui::Margin::same(12))
                        .show(ui, |ui| {
                            ui.set_min_width(500.0);
                            ui.label(
                                egui::RichText::new("SKILLS FOLDER PATH")
                                    .size(10.5)
                                    .strong()
                                    .color(ACCENT_LAVENDER),
                            );
                            ui.add_space(3.0);
                            egui::Frame::new()
                                .fill(EXTREME_ONYX)
                                .stroke(egui::Stroke::new(1.0_f32, BORDER_AMETHYST))
                                .corner_radius(egui::CornerRadius::same(6))
                                .inner_margin(egui::Margin::symmetric(10, 6))
                                .show(ui, |ui| {
                                    ui.set_min_width(476.0);
                                    ui.label(
                                        egui::RichText::new(&cat.skills_dir)
                                            .monospace()
                                            .small()
                                            .color(TEXT_PRIMARY),
                                    );
                                });
                            ui.add_space(8.0);
                            ui.horizontal(|ui| {
                                ui.spacing_mut().item_spacing.x = 8.0;
                                if ui
                                    .add_sized([156.0, 30.0], primary_button("Open Skills Folder"))
                                    .clicked()
                                {
                                    match crate::crud::open_orbit_skills_folder() {
                                        Ok(dir) => {
                                            self.skills_modal.status_msg =
                                                format!("Opened {}", dir.display());
                                        }
                                        Err(e) => self.skills_modal.status_msg = e,
                                    }
                                }
                                if ui
                                    .add_sized([164.0, 30.0], success_button("Load / Reload Skills"))
                                    .clicked()
                                {
                                    let refreshed = crate::crud::list_orbit_skills_catalog(None);
                                    self.skills_modal.status_msg = format!(
                                        "Reloaded {} skills ({} folder + {} built-in + {} global)",
                                        refreshed.total,
                                        refreshed.folder_count,
                                        refreshed.builtin_count,
                                        refreshed.global_count
                                    );
                                    self.toast = self.skills_modal.status_msg.clone();
                                    self.skills_modal.catalog = Some(refreshed);
                                }
                                if ui.add_sized([92.0, 30.0], egui::Button::new("Copy Path")).clicked() {
                                    ctx.copy_text(cat.skills_dir.clone());
                                    self.skills_modal.status_msg = "Copied skills folder path".into();
                                }
                            });
                        });

                    ui.add_space(8.0);
                    ui.horizontal(|ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        render_pill_badge(
                            ui,
                            &format!("Total: {}", cat.total),
                            egui::Color32::from_rgb(24, 38, 62),
                            ACCENT_LAVENDER,
                            ACCENT_VIOLET_SOFT.gamma_multiply(0.65),
                        );
                        render_pill_badge(
                            ui,
                            &format!("Folder: {}", cat.folder_count),
                            egui::Color32::from_rgb(18, 42, 30),
                            STATUS_OK_RIM,
                            STATUS_OK.gamma_multiply(0.55),
                        );
                        render_pill_badge(
                            ui,
                            &format!("Built-in: {}", cat.builtin_count),
                            SUBCARD_ONYX,
                            TEXT_PRIMARY,
                            BTN_BORDER,
                        );
                        render_pill_badge(
                            ui,
                            &format!("Global: {}", cat.global_count),
                            egui::Color32::from_rgb(17, 37, 54),
                            egui::Color32::from_rgb(125, 211, 252),
                            egui::Color32::from_rgb(56, 189, 248).gamma_multiply(0.55),
                        );
                    });
                    if !self.skills_modal.status_msg.is_empty() {
                        ui.add_space(2.0);
                        ui.label(
                            egui::RichText::new(&self.skills_modal.status_msg)
                                .small()
                                .color(STATUS_OK),
                        );
                    }
                    ui.add_space(4.0);
                    ui.separator();
                    ui.add_space(4.0);

                    egui::ScrollArea::vertical()
                        .id_salt("skills_catalog_scroll")
                        .max_height(220.0)
                        .auto_shrink([false, false])
                        .show(ui, |ui| {
                            for sk in &cat.skills {
                                let (badge_txt, badge_bg, badge_fg, badge_stroke) = match sk.source.as_str() {
                                    "folder" => (
                                        "Folder",
                                        egui::Color32::from_rgb(18, 44, 30),
                                        STATUS_OK_RIM,
                                        STATUS_OK.gamma_multiply(0.6),
                                    ),
                                    "workspace" => (
                                        "Workspace",
                                        egui::Color32::from_rgb(24, 38, 66),
                                        ACCENT_LAVENDER,
                                        ACCENT_VIOLET_SOFT.gamma_multiply(0.65),
                                    ),
                                    "global" => (
                                        "Global",
                                        egui::Color32::from_rgb(17, 38, 56),
                                        egui::Color32::from_rgb(125, 211, 252),
                                        egui::Color32::from_rgb(56, 189, 248).gamma_multiply(0.6),
                                    ),
                                    _ => (
                                        "Built-in",
                                        SUBCARD_ONYX,
                                        TEXT_MUTED,
                                        BTN_BORDER,
                                    ),
                                };
                                egui::Frame::new()
                                    .fill(CARD_ONYX)
                                    .stroke(egui::Stroke::new(1.0_f32, BORDER_AMETHYST))
                                    .corner_radius(egui::CornerRadius::same(8))
                                    .inner_margin(egui::Margin::symmetric(10, 7))
                                    .show(ui, |ui| {
                                        ui.set_min_width(500.0);
                                        ui.horizontal(|ui| {
                                            render_pill_badge(ui, badge_txt, badge_bg, badge_fg, badge_stroke);
                                            ui.label(
                                                egui::RichText::new(&sk.name)
                                                    .strong()
                                                    .color(TEXT_PRIMARY),
                                            );
                                        });
                                        if !sk.description.is_empty() {
                                            ui.add_space(2.0);
                                            ui.label(
                                                egui::RichText::new(&sk.description)
                                                    .small()
                                                    .color(TEXT_MUTED),
                                            );
                                        }
                                    })
                                    .response
                                    .on_hover_text(if sk.path.is_empty() {
                                        sk.source_label.clone()
                                    } else {
                                        sk.path.clone()
                                    });
                                ui.add_space(5.0);
                            }
                        });

                    ui.add_space(6.0);
                    ui.separator();
                    ui.add_space(4.0);
                    ui.horizontal(|ui| {
                        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                            if ui.add_sized([84.0, 28.0], egui::Button::new("Close")).clicked() {
                                self.skills_modal.open = false;
                            }
                        });
                    });
                });
            if !s_open {
                self.skills_modal.open = false;
            }
        }
    }

    fn control_hide_to_tray(&self, ctx: &egui::Context, control: &NativeUiControl) {
        control.set_window_hidden(true);
        ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false));
    }
}

fn orbitagents_window_icon() -> Arc<egui::IconData> {
    const ICON_RGBA: &[u8] = include_bytes!("../../assets/icon_64.rgba");
    Arc::new(egui::IconData {
        rgba: ICON_RGBA.to_vec(),
        width: 64,
        height: 64,
    })
}

pub fn run_native_ui_with_setup(
    initial: InitialUiMode,
    control: NativeUiControl,
    start_hidden: bool,
) -> Result<(), String> {
    if start_hidden {
        control.set_window_hidden(true);
    }
    // Always create the borderless OpenGL window hidden initially and reveal ONLY after Frame 0 paints,
    // preventing solid-black unpainted DWM surfaces on cold boot or tray restore on Windows.
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_decorations(false)
            .with_resizable(true)
            .with_inner_size([1240.0, 760.0])
            .with_min_inner_size([960.0, 620.0])
            .with_visible(false)
            .with_icon(orbitagents_window_icon())
            .with_title(crate::APP_WINDOW_TITLE),
        ..Default::default()
    };

    eframe::run_native(
        crate::APP_WINDOW_TITLE,
        options,
        Box::new(move |cc| {
            configure_vietnamese_fonts(&cc.egui_ctx);
            configure_dark_theme(&cc.egui_ctx);
            Ok(Box::new(SubAgentsBridgeApp::from_initial(
                initial,
                control,
                start_hidden,
            )))
        }),
    )
    .map_err(|e| format!("eframe error: {e}"))
}

pub fn run_native_ui(
    svc: BridgeUiService,
    control: NativeUiControl,
    start_hidden: bool,
) -> Result<(), String> {
    run_native_ui_with_setup(InitialUiMode::Running(Box::new(svc)), control, start_hidden)
}
