use crate::bootstrap::{
    auto_provision_mcp_configs, build_single_exe_mcp_entry, check_extension_readiness_in_dir,
    default_c_drive_install_root, global_gemini_rules_path, provision_native_messaging,
    run_zero_touch_bootstrap, save_install_root, sync_global_auto_mcp_rule,
    validate_c_drive_folder, McpPatchResult, ProfileExtensionReadiness,
};
use crate::broker::models::{Envelope, QuotaStatus, SlotRuntime, SlotState};
use crate::config::{
    ArchitectMode, ConfigManager, LoadBalancingMode, SlotDefinition, SlotsConfig, StorageMode,
};
use crate::desktop::launcher::BrowserLauncher;
use crate::desktop::profiles::{discover_chrome_profiles_in, DiscoveredProfile};
use crate::desktop::tray::OperatorController;
use crate::native_msg::{
    uninstall_native_host_registry, NativeMessagingMultiplexer, PINNED_EXTENSION_ID,
};
use chrono::Utc;
use eframe::egui;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

pub const AVAILABLE_MODELS: &[&str] = &["Auto", "4 Hydrogen", "4 Neon"];
pub const AVAILABLE_THINKING_LEVELS: &[&str] = &["Low", "Medium", "High"];
pub const SLOT_MODEL_CHOICES: &[&str] = &[
    "Auto",
    "4 Hydrogen",
    "4 Neon (Low)",
    "4 Neon (Medium)",
    "4 Neon (High)",
];
pub const AVAILABLE_ROLES: &[&str] = &["coder", "architect", "debugger", "reviewer"];

// Purple Onyx Palette
const BG_ONYX: egui::Color32 = egui::Color32::from_rgb(10, 9, 16);
const PANEL_ONYX: egui::Color32 = egui::Color32::from_rgb(15, 13, 24);
const CARD_ONYX: egui::Color32 = egui::Color32::from_rgb(21, 18, 34);
const SUBCARD_ONYX: egui::Color32 = egui::Color32::from_rgb(28, 24, 45);
const EXTREME_ONYX: egui::Color32 = egui::Color32::from_rgb(13, 11, 21);
const FAINT_ONYX: egui::Color32 = egui::Color32::from_rgb(26, 22, 42);
const BORDER_AMETHYST: egui::Color32 = egui::Color32::from_rgb(52, 43, 82);
const BORDER_HOVER: egui::Color32 = egui::Color32::from_rgb(124, 88, 210);
const BTN_IDLE: egui::Color32 = egui::Color32::from_rgb(36, 30, 58);
const BTN_HOVER: egui::Color32 = egui::Color32::from_rgb(52, 42, 86);
const BTN_ACTIVE: egui::Color32 = egui::Color32::from_rgb(69, 55, 114);
const ACCENT_PURPLE: egui::Color32 = egui::Color32::from_rgb(124, 58, 237);
const ACCENT_PURPLE_DEEP: egui::Color32 = egui::Color32::from_rgb(91, 33, 182);
const ACCENT_LAVENDER: egui::Color32 = egui::Color32::from_rgb(196, 181, 253);
const ACCENT_VIOLET_SOFT: egui::Color32 = egui::Color32::from_rgb(167, 139, 250);
const TEXT_PRIMARY: egui::Color32 = egui::Color32::from_rgb(243, 240, 255);
const TEXT_MUTED: egui::Color32 = egui::Color32::from_rgb(157, 149, 184);
const STATUS_OK: egui::Color32 = egui::Color32::from_rgb(52, 211, 153);
const STATUS_OK_DARK: egui::Color32 = egui::Color32::from_rgb(22, 92, 74);
const STATUS_WARN: egui::Color32 = egui::Color32::from_rgb(251, 191, 36);
const STATUS_DANGER: egui::Color32 = egui::Color32::from_rgb(244, 63, 94);
const STATUS_DANGER_DARK: egui::Color32 = egui::Color32::from_rgb(127, 29, 58);

#[derive(Clone)]
pub struct NativeUiControl {
    show_requested: Arc<AtomicBool>,
    shutdown_requested: Arc<AtomicBool>,
    repaint_ctx: Arc<StdMutex<Option<egui::Context>>>,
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
            repaint_ctx: Arc::new(StdMutex::new(None)),
        }
    }

    pub fn request_show_window(&self) {
        self.show_requested.store(true, Ordering::SeqCst);
        let _ = crate::desktop::tray::show_native_window_by_title("Sub-Agents_Bridge");
        if let Some(ctx) = self.repaint_ctx.lock().ok().and_then(|g| g.clone()) {
            ctx.request_repaint();
        }
    }

    pub fn request_shutdown(&self) {
        self.shutdown_requested.store(true, Ordering::SeqCst);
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
    pub selected_model: String,
    pub thinking_level: String,
    pub effective_model: String,
    pub slot_models: std::collections::BTreeMap<String, String>,
    pub asset_diet_enabled: bool,
    pub auto_launch_chrome: bool,
    pub auto_mcp_delegation: bool,
    pub quota_refresh_interval_sec: u64,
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

impl BridgeUiService {
    pub fn snapshot(&self) -> BridgeSnapshot {
        let rt_cfg = self.config.get();
        let sys = rt_cfg.system.clone();
        let (slots, jobs) = self.runtime.block_on(async {
            let s = self.controller.broker().list_slots().await;
            let j = self.controller.broker().list_jobs().await;
            (s, j)
        });
        let ud = self.resolve_chrome_user_data_dir();
        let readiness = check_extension_readiness_in_dir(&rt_cfg.slots.slots, ud.as_deref());
        let discovered_profiles = ud
            .as_deref()
            .map(discover_chrome_profiles_in)
            .unwrap_or_default();

        let effective_model = sys.effective_global_model();
        BridgeSnapshot {
            master_switch: sys.master_switch,
            architect_mode: sys.architect_mode,
            storage_mode: sys.storage_mode,
            load_balancing_mode: sys.load_balancing_mode,
            selected_model: sys.selected_model,
            thinking_level: sys.thinking_level,
            effective_model,
            slot_models: sys.slot_models,
            asset_diet_enabled: sys.asset_diet_enabled,
            auto_launch_chrome: sys.auto_launch_chrome,
            auto_mcp_delegation: sys.auto_mcp_delegation,
            quota_refresh_interval_sec: sys.quota_refresh_interval_sec,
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
            return Err("Tên thư mục Chrome profile không được trống".into());
        }
        let mut current = self.config.get().slots.slots;
        if current.iter().any(|s| s.profile_directory == prof_dir) {
            return Err(format!("Profile '{prof_dir}' đã được cấu hình sẵn"));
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

        let new_slot = SlotDefinition {
            slot_id: desired_id.clone(),
            profile_directory: prof_dir,
            role: if params.role.trim().is_empty() {
                "coder".into()
            } else {
                params.role.trim().to_string()
            },
            proxy_url: params
                .proxy_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            priority: params.priority,
            enabled: true,
            target_url: Some(if params.target_url.trim().is_empty() {
                "https://gemini.google.com/app".into()
            } else {
                params.target_url.trim().to_string()
            }),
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
            return Err(format!("Không tìm thấy slot '{slot_id}'"));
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
            return Err(format!("Không tìm thấy slot '{slot_id}'"));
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
        sys.selected_model = clean;
        sys.thinking_level = clean_effort;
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

    pub fn set_slot_model(&self, slot_id: &str, model: Option<&str>) -> Result<(), String> {
        let mut sys = self.config.get().system;
        let effective = match model.map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("global")) {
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
        }
        Ok(val)
    }

    pub fn re_run_auto_setup(&self) -> Result<String, String> {
        let exe_path = std::env::current_exe()
            .unwrap_or_else(|_| self.bridge_root.join("Sub-Agents_Bridge.exe"));
        let skip = std::env::var("BLINDBOX_SKIP_HOST_PROVISION").ok().as_deref() == Some("1");
        let report =
            run_zero_touch_bootstrap(&self.bridge_root, &exe_path, skip).map_err(|e| e.to_string())?;
        let patched_ok = report.mcp_patched_files.iter().filter(|r| r.patched).count();
        Ok(format!(
            "Đã tự động setup tại {} (assets: {}, MCP: {}/{}, Chrome Native Host & GEMINI.md OK)",
            report.app_data_dir.display(),
            report.assets_updated,
            patched_ok,
            report.mcp_patched_files.len()
        ))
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
            .block_on(async { self.mux.request_quota_probe(slot_id).await })
    }

    pub fn refresh_all_quotas(&self) -> usize {
        self.runtime
            .block_on(async { self.controller.broker().probe_all_online_quotas().await })
    }

    pub fn launch_setup_chrome_for_profile(
        &self,
        profile_directory: &str,
        target_url: Option<&str>,
    ) -> Result<(), String> {
        let user_data_dir = self
            .resolve_chrome_user_data_dir()
            .ok_or_else(|| "Không tìm thấy thư mục Google Chrome User Data".to_string())?;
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
        let urls = if ext_installed {
            vec![bind_target]
        } else {
            vec!["chrome://extensions".to_string(), bind_target]
        };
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
        let _ = self.shutdown_tx.send(true);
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
    style.visuals.window_fill = BG_ONYX;
    style.visuals.panel_fill = PANEL_ONYX;
    style.visuals.extreme_bg_color = EXTREME_ONYX;
    style.visuals.faint_bg_color = FAINT_ONYX;
    style.visuals.window_stroke = egui::Stroke::new(1.0_f32, BORDER_AMETHYST);
    style.visuals.window_corner_radius = egui::CornerRadius::same(10);

    style.visuals.selection.bg_fill = ACCENT_PURPLE_DEEP;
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
    style.visuals.widgets.inactive.bg_stroke = egui::Stroke::new(1.0_f32, BORDER_AMETHYST);
    style.visuals.widgets.inactive.fg_stroke = egui::Stroke::new(1.0_f32, TEXT_PRIMARY);
    style.visuals.widgets.inactive.corner_radius = egui::CornerRadius::same(6);

    style.visuals.widgets.hovered.bg_fill = BTN_HOVER;
    style.visuals.widgets.hovered.weak_bg_fill = BTN_HOVER;
    style.visuals.widgets.hovered.bg_stroke = egui::Stroke::new(1.0_f32, BORDER_HOVER);
    style.visuals.widgets.hovered.fg_stroke = egui::Stroke::new(1.0_f32, TEXT_PRIMARY);
    style.visuals.widgets.hovered.corner_radius = egui::CornerRadius::same(6);

    style.visuals.widgets.active.bg_fill = BTN_ACTIVE;
    style.visuals.widgets.active.weak_bg_fill = BTN_ACTIVE;
    style.visuals.widgets.active.bg_stroke = egui::Stroke::new(1.0_f32, ACCENT_LAVENDER);
    style.visuals.widgets.active.fg_stroke = egui::Stroke::new(1.0_f32, TEXT_PRIMARY);
    style.visuals.widgets.active.corner_radius = egui::CornerRadius::same(6);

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

fn browse_windows_folder(initial: &str) -> Option<String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let escaped = initial.replace('\'', "''");
        let ps_script = format!(
            "Add-Type -AssemblyName System.Windows.Forms; \
             $d = New-Object System.Windows.Forms.FolderBrowserDialog; \
             $d.Description = 'Chon thu muc tren o C:\\ cho Sub-Agents_Bridge'; \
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
        let _ = initial;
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
    modal: AddProfileModalState,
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
            modal: AddProfileModalState::default(),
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
                                "Đã xong setup & tự động đóng Chrome cho {label}"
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
                self.toast = format!("Đã thêm {}", slot.slot_id);
                if launch_setup {
                    ctx.copy_text(self.svc.extension_dir().to_string_lossy().to_string());
                    self.setup_pending.insert(profile_dir.clone());
                    if let Err(err) = self
                        .svc
                        .launch_setup_chrome_for_profile(&profile_dir, Some(&self.modal.target_url))
                    {
                        self.setup_pending.remove(&profile_dir);
                        self.toast = format!("Đã lưu nhưng lỗi mở Chrome: {err}");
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
    fn from_initial(initial: InitialUiMode, control: NativeUiControl) -> Self {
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
        Self { phase, control }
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

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let prefix: String = s.chars().take(max_chars.saturating_sub(3)).collect();
    format!("{prefix}...")
}

impl eframe::App for SubAgentsBridgeApp {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.control.attach_ctx(ctx);

        if self.control.show_requested.swap(false, Ordering::SeqCst) {
            ctx.send_viewport_cmd(egui::ViewportCommand::Visible(true));
            ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
            ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
            if let AppPhase::Running(st) = &mut self.phase {
                st.reload_now();
            }
        }

        if self.control.shutdown_requested.load(Ordering::SeqCst) {
            if let AppPhase::Running(st) = &self.phase {
                st.svc.request_app_quit();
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
                                egui::RichText::new("Sub-Agents_Bridge — Thiết lập Lần Đầu (Single-App)")
                                    .color(TEXT_PRIMARY)
                                    .strong(),
                            );
                            ui.add_space(6.0);
                            ui.label(
                                egui::RichText::new(
                                    "Ứng dụng cần được cấp quyền 1 thư mục riêng trên ổ C:\\ để tự động giải nén Extension Chrome, lưu danh sách Profile, đăng ký Native Messaging Host (HKCU), cấu hình Antigravity MCP và bật tự động điều phối Sub-Agents.",
                                )
                                .color(TEXT_MUTED),
                            );
                            ui.add_space(12.0);
                            ui.label(
                                egui::RichText::new("Thư mục cài đặt & dữ liệu trên ổ C:\\:")
                                    .strong(),
                            );
                            ui.horizontal(|ui| {
                                ui.add_sized(
                                    [470.0, 30.0],
                                    egui::TextEdit::singleline(&mut setup.folder_input),
                                );
                                if ui.add_sized([128.0, 30.0], egui::Button::new("Chọn thư mục...")).clicked() {
                                    if let Some(picked) = browse_windows_folder(&setup.folder_input) {
                                        setup.folder_input = picked;
                                        setup.error_msg.clear();
                                    }
                                }
                            });
                            ui.add_space(8.0);
                            ui.label(
                                egui::RichText::new(format!(
                                    "Mặc định đề xuất: {} • Extension ID cố định: {}",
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
                                    egui::RichText::new("Cấp quyền thư mục & Tự động Setup Extension")
                                        .strong(),
                                )
                                .fill(ACCENT_PURPLE);
                                if ui.add_sized([340.0, 34.0], primary).clicked() {
                                    match validate_c_drive_folder(&setup.folder_input) {
                                        Ok(chosen) => {
                                            if let Err(e) = std::fs::create_dir_all(&chosen) {
                                                setup.error_msg =
                                                    format!("Không thể tạo thư mục {}: {e}", chosen.display());
                                            } else if let Err(e) = save_install_root(&chosen) {
                                                setup.error_msg = format!("Không thể lưu cấu hình HKCU: {e}");
                                            } else {
                                                match (setup.bootstrap_fn)(&chosen) {
                                                    Ok(svc) => {
                                                        next_svc = Some((svc, chosen));
                                                    }
                                                    Err(e) => {
                                                        setup.error_msg = format!("Lỗi khởi tạo Bridge: {e}");
                                                    }
                                                }
                                            }
                                        }
                                        Err(e) => {
                                            setup.error_msg = e;
                                        }
                                    }
                                }
                                if ui.add_sized([120.0, 34.0], egui::Button::new("Thoát")).clicked() {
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
                    ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
                    ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false));
                    return;
                }

                if st.last_refresh.elapsed() >= std::time::Duration::from_secs(1) {
                    st.reload_now();
                }
                ctx.request_repaint_after(std::time::Duration::from_secs(1));

                st.render_dashboard(ctx, &self.control);
                None
            }
        };

        if let Some((svc, chosen_dir)) = transition_svc {
            let ext_path = svc.extension_dir().to_string_lossy().to_string();
            ctx.copy_text(ext_path.clone());
            let toast = format!(
                "Đã tự động setup tại {} & copy Extension path: {}",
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
            // Exact 3/7 Horizontal split (30% left / 70% right)
            let left_w = ((avail.x - gap) * 0.30).max(280.0);
            let right_w = (avail.x - gap - left_w).max(420.0);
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
                                let inner_w = (left_w - 32.0).max(225.0);
                                let half_w = ((inner_w - 8.0) / 2.0).max(105.0);
                                let third_w = ((inner_w - 16.0) / 3.0).max(66.0);

                                let hdr_resp = ui
                                    .horizontal(|ui| {
                                        ui.label(
                                            egui::RichText::new("ĐIỀU KHIỂN & MODEL")
                                                .color(ACCENT_LAVENDER)
                                                .strong(),
                                        );
                                    })
                                    .response
                                    .interact(egui::Sense::drag());
                                if hdr_resp.drag_started() {
                                    ctx.send_viewport_cmd(egui::ViewportCommand::StartDrag);
                                }
                                ui.separator();

                                egui::ScrollArea::vertical()
                                    .id_salt("left_top_scroll")
                                    .auto_shrink([false, false])
                                    .show(ui, |ui| {
                                        let master_on = self.snapshot.master_switch;
                                        let m_btn = egui::Button::new(
                                            egui::RichText::new(if master_on {
                                                "Master Switch: ON"
                                            } else {
                                                "Master Switch: OFF"
                                            })
                                            .strong(),
                                        )
                                        .fill(if master_on {
                                            STATUS_OK_DARK
                                        } else {
                                            STATUS_DANGER_DARK
                                        });
                                        if ui.add_sized([inner_w, 34.0], m_btn).clicked() {
                                            match self.svc.set_master_switch(!master_on) {
                                                Ok(_) => {
                                                    self.toast = "Đã đổi Master Switch".into();
                                                    self.reload_now();
                                                }
                                                Err(e) => self.toast = format!("Lỗi: {e}"),
                                            }
                                        }

                                        ui.add_space(6.0);
                                        ui.label(
                                            egui::RichText::new("Model Gemini:")
                                                .small()
                                                .color(TEXT_MUTED),
                                        );
                                        let mut chosen_model = self.snapshot.selected_model.clone();
                                        let model_display = |m: &str| -> &'static str {
                                            match m {
                                                "4 Hydrogen" => "Everyday help • 4 Hydrogen",
                                                "4 Neon" => "Deeper analysis • 4 Neon",
                                                _ => "Auto • Adapts to needs",
                                            }
                                        };
                                        egui::ComboBox::from_id_salt("global_model_combo")
                                            .width(inner_w)
                                            .selected_text(model_display(&chosen_model))
                                            .show_ui(ui, |ui| {
                                                for m in AVAILABLE_MODELS {
                                                    ui.selectable_value(
                                                        &mut chosen_model,
                                                        (*m).to_string(),
                                                        model_display(m),
                                                    );
                                                }
                                            });
                                        if chosen_model != self.snapshot.selected_model {
                                            match self.svc.set_selected_model_and_effort(
                                                &chosen_model,
                                                &self.snapshot.thinking_level,
                                            ) {
                                                Ok(_) => {
                                                    self.toast =
                                                        format!("Đã chọn: {}", self.svc.snapshot().effective_model);
                                                    self.reload_now();
                                                }
                                                Err(e) => self.toast = format!("Lỗi chọn model: {e}"),
                                            }
                                        }

                                        ui.add_space(4.0);
                                        ui.label(
                                            egui::RichText::new("Thinking level (Effort):")
                                                .small()
                                                .color(TEXT_MUTED),
                                        );
                                        let mut chosen_effort = self.snapshot.thinking_level.clone();
                                        ui.horizontal(|ui| {
                                            for lvl in AVAILABLE_THINKING_LEVELS {
                                                let active = chosen_effort.eq_ignore_ascii_case(lvl);
                                                let btn = egui::Button::new(*lvl).fill(if active {
                                                    ACCENT_PURPLE
                                                } else {
                                                    BTN_IDLE
                                                });
                                                if ui.add_sized([third_w, 28.0], btn).clicked() {
                                                    chosen_effort = (*lvl).to_string();
                                                }
                                            }
                                        });
                                        if chosen_effort != self.snapshot.thinking_level {
                                            let next_model = if self.snapshot.selected_model == "Auto" {
                                                "4 Neon".to_string()
                                            } else {
                                                self.snapshot.selected_model.clone()
                                            };
                                            match self
                                                .svc
                                                .set_selected_model_and_effort(&next_model, &chosen_effort)
                                            {
                                                Ok(_) => {
                                                    self.toast =
                                                        format!("Thinking level: {chosen_effort}");
                                                    self.reload_now();
                                                }
                                                Err(e) => self.toast = format!("Lỗi effort: {e}"),
                                            }
                                        }

                                        ui.add_space(4.0);
                                        ui.label(
                                            egui::RichText::new("Chu kỳ đo Usage (tĩnh khi tab mở):")
                                                .small()
                                                .color(TEXT_MUTED),
                                        );
                                        let mut qsec = self.snapshot.quota_refresh_interval_sec;
                                        let q_label = if qsec == 0 {
                                            "Tắt tự đo".to_string()
                                        } else {
                                            format!("Mỗi {qsec} giây")
                                        };
                                        egui::ComboBox::from_id_salt("quota_interval_combo")
                                            .width(inner_w)
                                            .selected_text(q_label)
                                            .show_ui(ui, |ui| {
                                                for (val, lbl) in [
                                                    (10u64, "Mỗi 10 giây (Mặc định)"),
                                                    (30, "Mỗi 30 giây"),
                                                    (60, "Mỗi 60 giây"),
                                                    (120, "Mỗi 120 giây"),
                                                    (0, "Tắt tự đo"),
                                                ] {
                                                    ui.selectable_value(&mut qsec, val, lbl);
                                                }
                                            });
                                        if qsec != self.snapshot.quota_refresh_interval_sec {
                                            let _ = self.svc.set_quota_refresh_interval(qsec);
                                            self.toast = format!("Chu kỳ đo Usage: {qsec}s");
                                            self.reload_now();
                                        }

                                        ui.label(
                                            egui::RichText::new(
                                                "Chia đều tự động • Ưu tiên acc còn nhiều usage",
                                            )
                                            .small()
                                            .color(ACCENT_VIOLET_SOFT),
                                        );

                                        ui.add_space(4.0);
                                        ui.horizontal(|ui| {
                                            if ui
                                                .add_sized(
                                                    [half_w, 28.0],
                                                    egui::Button::new(if self.snapshot.auto_launch_chrome {
                                                        "Auto Chrome: ON"
                                                    } else {
                                                        "Auto Chrome: OFF"
                                                    }),
                                                )
                                                .clicked()
                                            {
                                                let _ = self.svc.toggle_auto_launch_chrome();
                                                self.reload_now();
                                            }
                                            if ui
                                                .add_sized(
                                                    [half_w, 28.0],
                                                    egui::Button::new(if self.snapshot.asset_diet_enabled {
                                                        "Asset Diet: ON"
                                                    } else {
                                                        "Asset Diet: OFF"
                                                    }),
                                                )
                                                .clicked()
                                            {
                                                let _ = self.svc.toggle_asset_diet();
                                                self.reload_now();
                                            }
                                        });
                                        ui.horizontal(|ui| {
                                            let arch_lbl = match self.snapshot.architect_mode {
                                                ArchitectMode::IdeLed => "Mode: IDE-led",
                                                ArchitectMode::WebLed => "Mode: Web-led",
                                            };
                                            if ui.add_sized([half_w, 28.0], egui::Button::new(arch_lbl)).clicked() {
                                                let _ = self.svc.toggle_architect_mode();
                                                self.reload_now();
                                            }
                                            let st_lbl = match self.snapshot.storage_mode {
                                                StorageMode::LocalDirect => "Store: Local",
                                                StorageMode::DriveSyncBridge => "Store: Drive",
                                            };
                                            if ui.add_sized([half_w, 28.0], egui::Button::new(st_lbl)).clicked() {
                                                let _ = self.svc.toggle_storage_mode();
                                                self.reload_now();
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
                                                        "Đã bật Auto MCP Sub-Agents".into()
                                                    } else {
                                                        "Đã tắt Auto MCP Sub-Agents".into()
                                                    };
                                                    self.reload_now();
                                                }
                                                Err(e) => self.toast = format!("Lỗi Auto MCP: {e}"),
                                            }
                                        }
                                    });
                            });
                        },
                    );

                    ui.add_space(gap);

                    // Left-Bottom (30% x 40%): Setup & Controls
                    ui.allocate_ui_with_layout(
                        egui::vec2(left_w, bot_h),
                        egui::Layout::top_down(egui::Align::LEFT),
                        |ui| {
                            card_frame().show(ui, |ui| {
                                ui.set_min_size(egui::vec2(left_w - 30.0, bot_h - 30.0));
                                let inner_w = (left_w - 32.0).max(225.0);
                                let half_w = ((inner_w - 8.0) / 2.0).max(105.0);

                                ui.label(
                                    egui::RichText::new("THIẾT LẬP CẦU NỐI")
                                        .color(ACCENT_LAVENDER)
                                        .strong(),
                                );
                                ui.separator();

                                egui::ScrollArea::vertical()
                                    .id_salt("left_bot_scroll")
                                    .auto_shrink([false, false])
                                    .show(ui, |ui| {
                                        let dir_str = self.svc.bridge_root.display().to_string();
                                        ui.label(
                                            egui::RichText::new(format!(
                                                "Dữ liệu: {}",
                                                truncate_chars(&dir_str, 34)
                                            ))
                                            .small()
                                            .color(TEXT_MUTED),
                                        )
                                        .on_hover_text(dir_str);

                                        if !self.toast.is_empty() {
                                            ui.label(
                                                egui::RichText::new(truncate_chars(&self.toast, 42))
                                                    .small()
                                                    .color(ACCENT_LAVENDER),
                                            )
                                            .on_hover_text(&self.toast);
                                        }

                                        ui.add_space(4.0);
                                        if ui
                                            .add_sized(
                                                [inner_w, 30.0],
                                                egui::Button::new(
                                                    egui::RichText::new("Setup lại Extension & MCP")
                                                        .strong(),
                                                )
                                                .fill(ACCENT_PURPLE),
                                            )
                                            .clicked()
                                        {
                                            let ext = self.svc.extension_dir().to_string_lossy().to_string();
                                            ctx.copy_text(ext);
                                            match self.svc.re_run_auto_setup() {
                                                Ok(msg) => {
                                                    self.toast = msg;
                                                    self.reload_now();
                                                }
                                                Err(e) => self.toast = format!("Lỗi Auto Setup: {e}"),
                                            }
                                        }

                                        ui.add_space(2.0);
                                        ui.horizontal(|ui| {
                                            if ui
                                                .add_sized([half_w, 28.0], egui::Button::new("ĐK Registry"))
                                                .clicked()
                                            {
                                                match self.svc.register_chrome_native_host() {
                                                    Ok(p) => {
                                                        self.toast = format!(
                                                            "Đã đăng ký Registry -> {}",
                                                            p.display()
                                                        )
                                                    }
                                                    Err(e) => self.toast = format!("Lỗi Registry: {e}"),
                                                }
                                            }
                                            if ui
                                                .add_sized([half_w, 28.0], egui::Button::new("Gỡ Registry"))
                                                .clicked()
                                            {
                                                let _ = self.svc.unregister_chrome_native_host();
                                                self.toast = "Đã gỡ khóa HKCU Chrome".into();
                                            }
                                        });

                                        ui.horizontal(|ui| {
                                            if ui
                                                .add_sized([half_w, 28.0], egui::Button::new("Copy Ext Path"))
                                                .clicked()
                                            {
                                                let ext =
                                                    self.svc.extension_dir().to_string_lossy().to_string();
                                                ctx.copy_text(ext.clone());
                                                self.toast = format!("Đã copy: {ext}");
                                            }
                                            if ui
                                                .add_sized([half_w, 28.0], egui::Button::new("Copy MCP JSON"))
                                                .clicked()
                                            {
                                                let snip = self.svc.build_mcp_snippet_json();
                                                ctx.copy_text(snip);
                                                self.toast = "Đã copy Antigravity MCP JSON".into();
                                            }
                                        });

                                        ui.add_space(2.0);
                                        if ui
                                            .add_sized(
                                                [inner_w, 26.0],
                                                egui::Button::new("Thoát hẳn ứng dụng nền")
                                                    .fill(STATUS_DANGER_DARK),
                                            )
                                            .clicked()
                                        {
                                            control.request_shutdown();
                                            self.svc.request_app_quit();
                                            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                                        }
                                    });
                            });
                        },
                    );
                });

                ui.add_space(gap);

                // RIGHT COLUMN (70% width)
                ui.vertical(|ui| {
                    ui.set_width(right_w);

                    // Right-Top (70% x 60%): Chrome Accounts & Quota + Inline Frameless Window Controls
                    ui.allocate_ui_with_layout(
                        egui::vec2(right_w, top_h),
                        egui::Layout::top_down(egui::Align::LEFT),
                        |ui| {
                            card_frame().show(ui, |ui| {
                                ui.set_min_size(egui::vec2(right_w - 30.0, top_h - 30.0));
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
                                                "TÀI KHOẢN CHROME ({online_cnt}/{})",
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
                                                    .on_hover_text("Thu xuống System Tray (vẫn chạy ngầm)")
                                                    .clicked()
                                                {
                                                    ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false));
                                                }
                                                let max_lbl = if self.maximized { "❐" } else { "□" };
                                                if ui
                                                    .add_sized([30.0, 28.0], egui::Button::new(max_lbl))
                                                    .on_hover_text("Phóng to / Thu nhỏ cửa sổ")
                                                    .clicked()
                                                {
                                                    self.maximized = !self.maximized;
                                                    ctx.send_viewport_cmd(egui::ViewportCommand::Maximized(
                                                        self.maximized,
                                                    ));
                                                }
                                                if ui
                                                    .add_sized([30.0, 28.0], egui::Button::new("—"))
                                                    .on_hover_text("Thu nhỏ xuống Taskbar")
                                                    .clicked()
                                                {
                                                    ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(true));
                                                }
                                                ui.separator();
                                                if ui
                                                    .add_sized(
                                                        [148.0, 28.0],
                                                        egui::Button::new(
                                                            egui::RichText::new("+ Thêm Profile").strong(),
                                                        )
                                                        .fill(ACCENT_PURPLE),
                                                    )
                                                    .clicked()
                                                {
                                                    self.open_add_modal();
                                                }
                                                if ui
                                                    .add_sized(
                                                        [102.0, 28.0],
                                                        egui::Button::new("Đo Quota"),
                                                    )
                                                    .clicked()
                                                {
                                                    let n = self.svc.refresh_all_quotas();
                                                    self.toast = format!(
                                                        "Đã đo tĩnh Usage cho {n} tab Gemini đang mở"
                                                    );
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

                                if self.snapshot.slots.is_empty() {
                                    ui.add_space(20.0);
                                    ui.centered_and_justified(|ui| {
                                        ui.label(
                                            egui::RichText::new(
                                                "Chưa có Profile Chrome nào. Bấm '+ Thêm Profile' để đăng nhập Google & tự động cài Extension.",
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
                                    let effective_global = self.snapshot.effective_model.clone();
                                    let slot_models = self.snapshot.slot_models.clone();
                                    let list_h = ui.available_height().max(120.0);

                                    egui::ScrollArea::vertical()
                                        .id_salt("profiles_scroll")
                                        .max_height(list_h)
                                        .auto_shrink([false, false])
                                        .show(ui, |ui| {
                                            let slots_clone = self.snapshot.slots.clone();
                                            let row_w = ui.available_width().max(560.0);
                                            let id_w = (row_w * 0.31).clamp(215.0, 310.0);
                                            let quota_w = (row_w * 0.27).clamp(180.0, 260.0);

                                            for s in &slots_clone {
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
                                                        "{} (Chưa đăng nhập Google)",
                                                        prof.map(|p| p.display_name.as_str())
                                                            .unwrap_or(&s.profile_directory)
                                                    ),
                                                };

                                                subcard_frame().show(ui, |ui| {
                                                    ui.horizontal_centered(|ui| {
                                                        // Google Account Identity + Setup Readiness + Dispatched count
                                                        ui.vertical(|ui| {
                                                            ui.set_min_width(id_w);
                                                            ui.set_max_width(id_w);
                                                            ui.horizontal(|ui| {
                                                                ui.label(
                                                                    egui::RichText::new(
                                                                        truncate_chars(&account_title, 28),
                                                                    )
                                                                    .size(15.0)
                                                                    .strong()
                                                                    .color(TEXT_PRIMARY),
                                                                )
                                                                .on_hover_text(&account_title);
                                                            });
                                                            ui.horizontal(|ui| {
                                                                ui.label(
                                                                    egui::RichText::new(format!(
                                                                        "{:?}",
                                                                        s.state
                                                                    ))
                                                                    .color(state_color(s.state))
                                                                    .small()
                                                                    .strong(),
                                                                );
                                                                ui.label(
                                                                    egui::RichText::new(if setup_done {
                                                                        "[Đã xong]"
                                                                    } else {
                                                                        "[Chưa xong]"
                                                                    })
                                                                    .color(if setup_done {
                                                                        STATUS_OK
                                                                    } else {
                                                                        STATUS_WARN
                                                                    })
                                                                    .small(),
                                                                );
                                                                ui.label(
                                                                    egui::RichText::new(format!(
                                                                        "{} • {} lượt",
                                                                        s.profile_directory,
                                                                        s.jobs_dispatched
                                                                    ))
                                                                    .small()
                                                                    .color(TEXT_MUTED),
                                                                );
                                                            });
                                                        });

                                                        // Quota meter right beside account!
                                                        ui.vertical(|ui| {
                                                            ui.set_min_width(quota_w);
                                                            ui.set_max_width(quota_w);
                                                            if let Some(q) = &s.quota {
                                                                let pct = q
                                                                    .remaining_percent
                                                                    .unwrap_or(if q.status == QuotaStatus::Exhausted { 0.0 } else { 100.0 })
                                                                    .clamp(0.0, 100.0) as f32;
                                                                let cnt = match (q.remaining_requests, q.limit_requests) {
                                                                    (Some(r), Some(l)) => format!("{r}/{l}"),
                                                                    (Some(r), None) => format!("{r} left"),
                                                                    _ => format!("{} used", q.used_in_window),
                                                                };
                                                                let tier = q.plan_tier.as_deref().unwrap_or("");
                                                                let mdl = q.active_model.as_deref().unwrap_or("");
                                                                let age_s = (Utc::now() - q.updated_at).num_seconds().max(0);
                                                                ui.horizontal(|ui| {
                                                                    ui.label(
                                                                        egui::RichText::new(format!(
                                                                            "{:.0}% ({cnt})",
                                                                            pct
                                                                        ))
                                                                        .small()
                                                                        .strong()
                                                                        .color(TEXT_PRIMARY),
                                                                    );
                                                                    let tm = format!("{tier} {mdl}").trim().to_string();
                                                                    if !tm.is_empty() {
                                                                        ui.label(
                                                                            egui::RichText::new(tm)
                                                                                .small()
                                                                                .color(ACCENT_LAVENDER),
                                                                        );
                                                                    }
                                                                });
                                                                let pb = egui::ProgressBar::new(pct / 100.0)
                                                                    .fill(quota_color(q.status))
                                                                    .corner_radius(6.0);
                                                                ui.add_sized([quota_w - 10.0, 14.0], pb);
                                                                let extra = if let Some(rst) = &q.reset_at {
                                                                    format!("Reset: {rst} • {age_s}s trước")
                                                                } else {
                                                                    format!("Cập nhật {age_s}s trước")
                                                                };
                                                                ui.label(
                                                                    egui::RichText::new(extra)
                                                                        .small()
                                                                        .color(TEXT_MUTED),
                                                                );
                                                            } else {
                                                                ui.label(
                                                                    egui::RichText::new("Chưa đo hạn mức")
                                                                        .small()
                                                                        .color(TEXT_MUTED),
                                                                );
                                                            }
                                                        });

                                                        // Per-slot Model Override + Quick Actions
                                                        ui.with_layout(
                                                            egui::Layout::right_to_left(egui::Align::Center),
                                                            |ui| {
                                                                if ui.add_sized([46.0, 26.0], egui::Button::new("Xóa")).clicked() {
                                                                    let _ = self.svc.delete_slot(&s.slot_id);
                                                                    self.toast = format!("Đã xóa {}", s.slot_id);
                                                                    self.reload_now();
                                                                }
                                                                if s.state == SlotState::Quarantined
                                                                    && ui.add_sized([88.0, 26.0], egui::Button::new("Gỡ lỗi")).clicked()
                                                                {
                                                                    let _ = self.svc.release_quarantine(&s.slot_id);
                                                                    self.reload_now();
                                                                }
                                                                if ui
                                                                    .add_sized([44.0, 26.0], egui::Button::new(if s.enabled { "Tắt" } else { "Bật" }))
                                                                    .clicked()
                                                                {
                                                                    let _ = self.svc.toggle_slot(&s.slot_id);
                                                                    self.reload_now();
                                                                }
                                                                if s.state != SlotState::Offline
                                                                    && ui.add_sized([40.0, 26.0], egui::Button::new("Đo")).clicked()
                                                                {
                                                                    match self.svc.probe_slot_quota(&s.slot_id) {
                                                                        Ok(_) => self.toast = format!("Đang đo {}", s.slot_id),
                                                                        Err(e) => self.toast = format!("Lỗi đo: {e}"),
                                                                    }
                                                                }
                                                                if ui.add_sized([58.0, 26.0], egui::Button::new("Setup")).clicked() {
                                                                    ctx.copy_text(self.svc.extension_dir().to_string_lossy().to_string());
                                                                    self.setup_pending.insert(s.profile_directory.clone());
                                                                    match self.svc.launch_setup_chrome_for_profile(&s.profile_directory, Some(&s.target_url)) {
                                                                        Ok(_) => self.toast = format!("Đang mở Chrome setup {} (tự đóng khi xong)", s.profile_directory),
                                                                        Err(e) => {
                                                                            self.setup_pending.remove(&s.profile_directory);
                                                                            self.toast = format!("Lỗi mở Chrome: {e}");
                                                                        }
                                                                    }
                                                                }
                                                                let cur_slot_model = slot_models
                                                                    .get(&s.slot_id)
                                                                    .cloned()
                                                                    .unwrap_or_else(|| format!("Chung ({effective_global})"));
                                                                let mut next_m = slot_models
                                                                    .get(&s.slot_id)
                                                                    .cloned()
                                                                    .unwrap_or_else(|| "Global".into());
                                                                egui::ComboBox::from_id_salt(format!("m_{}", s.slot_id))
                                                                    .width(122.0)
                                                                    .selected_text(cur_slot_model)
                                                                    .show_ui(ui, |ui| {
                                                                        ui.selectable_value(&mut next_m, "Global".into(), "Theo chung");
                                                                        for m in SLOT_MODEL_CHOICES {
                                                                            ui.selectable_value(&mut next_m, (*m).to_string(), *m);
                                                                        }
                                                                    });
                                                                let prev_m = slot_models
                                                                    .get(&s.slot_id)
                                                                    .cloned()
                                                                    .unwrap_or_else(|| "Global".into());
                                                                if next_m != prev_m {
                                                                    let _ = self.svc.set_slot_model(&s.slot_id, Some(&next_m));
                                                                    self.reload_now();
                                                                }
                                                            },
                                                        );
                                                    });
                                                });
                                                ui.add_space(4.0);
                                            }
                                        });
                                }
                            });
                        },
                    );

                    ui.add_space(gap);

                    // Right-Bottom (70% x 40%): Load Balancing & Recent Jobs / Live Logs
                    ui.allocate_ui_with_layout(
                        egui::vec2(right_w, bot_h),
                        egui::Layout::top_down(egui::Align::LEFT),
                        |ui| {
                            card_frame().show(ui, |ui| {
                                ui.set_min_size(egui::vec2(right_w - 30.0, bot_h - 30.0));
                                ui.horizontal(|ui| {
                                    ui.label(
                                        egui::RichText::new("GIÁM SÁT CHIA TẢI & HOẠT ĐỘNG")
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
                                        format!("Nhật ký ({})", self.logs.len()),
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
                                                        "Phân bổ đều theo profile  •  {}",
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
                                                        egui::RichText::new("Chưa có job nào được dispatch từ Antigravity MCP.")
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
                                                                ui.label(&j.job_id);
                                                                ui.label(&j.role_required);
                                                                ui.label(j.assigned_slot_id.as_deref().unwrap_or("-"));
                                                                ui.label(format!("{:?}", j.status));
                                                                ui.label(format!("{}/{}", j.attempt, j.max_retries));
                                                                ui.label(j.error_code.as_deref().unwrap_or("-"));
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
                                                for line in &self.logs {
                                                    ui.label(
                                                        egui::RichText::new(line)
                                                            .small()
                                                            .monospace()
                                                            .color(TEXT_MUTED),
                                                    );
                                                }
                                            });
                                    }
                                }
                            });
                        },
                    );
                });
            });
        });

        // Guided 1-by-1 "+ Thêm Profile Chrome" Modal
        if self.modal.open {
            let mut open = self.modal.open;
            egui::Window::new("+ Thêm Chrome Worker Profile")
                .open(&mut open)
                .collapsible(false)
                .resizable(false)
                .anchor(egui::Align2::CENTER_CENTER, egui::vec2(0.0, 0.0))
                .fixed_size(egui::vec2(460.0, 360.0))
                .show(ctx, |ui| {
                    ui.horizontal(|ui| {
                        if ui
                            .selectable_label(
                                self.modal.mode == AddProfileMode::Existing,
                                "Chọn Profile có sẵn",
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
                                "Tạo Profile mới",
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
                        ui.label("Profile Chrome (Local State):");
                        let sel_text = if self.modal.selected_existing.is_empty() {
                            "(Không còn profile chưa thêm)".to_string()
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
                        ui.label("Tên thư mục Profile mới (VD: Worker_1):");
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
                            ui.label("Model riêng:");
                            egui::ComboBox::from_id_salt("modal_model")
                                .selected_text(&self.modal.preferred_model)
                                .show_ui(ui, |ui| {
                                    ui.selectable_value(&mut self.modal.preferred_model, "Global".into(), "Theo cài đặt chung");
                                    for m in SLOT_MODEL_CHOICES {
                                        ui.selectable_value(&mut self.modal.preferred_model, (*m).to_string(), *m);
                                    }
                                });
                        });
                        ui.vertical(|ui| {
                            ui.label("Priority:");
                            ui.text_edit_singleline(&mut self.modal.priority_str);
                        });
                    });

                    ui.label("Target URL:");
                    ui.text_edit_singleline(&mut self.modal.target_url);

                    ui.label("Proxy URL (tùy chọn):");
                    ui.text_edit_singleline(&mut self.modal.proxy_url);

                    ui.separator();
                    ui.horizontal(|ui| {
                        if ui.button("Hủy").clicked() {
                            self.modal.open = false;
                        }
                        if ui.button("Chỉ lưu").clicked() {
                            self.save_modal_profile(ctx, false);
                        }
                        if ui
                            .add(
                                egui::Button::new(
                                    egui::RichText::new("Lưu & Mở Chrome thiết lập").strong(),
                                )
                                .fill(ACCENT_PURPLE),
                            )
                            .clicked()
                        {
                            self.save_modal_profile(ctx, true);
                        }
                    });
                });
            if !open {
                self.modal.open = false;
            }
        }
    }
}

pub fn run_native_ui_with_setup(
    initial: InitialUiMode,
    control: NativeUiControl,
    start_hidden: bool,
) -> Result<(), String> {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_decorations(false)
            .with_resizable(true)
            .with_inner_size([1240.0, 760.0])
            .with_min_inner_size([960.0, 620.0])
            .with_visible(!start_hidden)
            .with_title("Sub-Agents_Bridge"),
        ..Default::default()
    };

    eframe::run_native(
        "Sub-Agents_Bridge",
        options,
        Box::new(move |cc| {
            configure_vietnamese_fonts(&cc.egui_ctx);
            configure_dark_theme(&cc.egui_ctx);
            Ok(Box::new(SubAgentsBridgeApp::from_initial(initial, control)))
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
