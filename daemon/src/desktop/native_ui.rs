use crate::bootstrap::{
    auto_provision_mcp_configs, build_single_exe_mcp_entry, check_extension_readiness_in_dir,
    provision_native_messaging, McpPatchResult, ProfileExtensionReadiness,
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

pub const AVAILABLE_MODELS: &[&str] = &["Auto", "Gemini 2.5 Pro", "Gemini 2.5 Flash", "Thinking"];
pub const AVAILABLE_ROLES: &[&str] = &["coder", "architect", "debugger", "reviewer"];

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
    pub slot_models: std::collections::BTreeMap<String, String>,
    pub asset_diet_enabled: bool,
    pub auto_launch_chrome: bool,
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

        BridgeSnapshot {
            master_switch: sys.master_switch,
            architect_mode: sys.architect_mode,
            storage_mode: sys.storage_mode,
            load_balancing_mode: sys.load_balancing_mode,
            selected_model: sys.selected_model,
            slot_models: sys.slot_models,
            asset_diet_enabled: sys.asset_diet_enabled,
            auto_launch_chrome: sys.auto_launch_chrome,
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
        let clean = if model.trim().is_empty() {
            "Auto".to_string()
        } else {
            model.trim().to_string()
        };
        let mut sys = self.config.get().system;
        sys.selected_model = clean.clone();
        self.config.save_system(sys).map_err(|e| e.to_string())?;
        self.runtime.block_on(async {
            let _ = self.controller.broker().broadcast_selected_model(&clean).await;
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
                sys.selected_model.clone()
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
        let base_target = target_url
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("https://gemini.google.com/app");
        let base_clean = base_target.split('#').next().unwrap_or(base_target);
        let bind_target = format!(
            "{base_clean}#subagents_profile={}",
            url_encode_component(profile_directory.trim())
        );
        let urls = vec!["chrome://extensions".to_string(), bind_target];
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
    style.visuals.window_fill = egui::Color32::from_rgb(11, 13, 16);
    style.visuals.panel_fill = egui::Color32::from_rgb(15, 19, 24);
    style.visuals.widgets.noninteractive.bg_fill = egui::Color32::from_rgb(19, 23, 29);
    style.visuals.widgets.noninteractive.bg_stroke =
        egui::Stroke::new(1.0_f32, egui::Color32::from_rgb(35, 42, 52));
    style.visuals.widgets.inactive.bg_fill = egui::Color32::from_rgb(31, 38, 48);
    style.visuals.widgets.hovered.bg_fill = egui::Color32::from_rgb(41, 52, 66);
    style.spacing.item_spacing = egui::vec2(8.0, 6.0);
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

struct SubAgentsBridgeApp {
    svc: BridgeUiService,
    control: NativeUiControl,
    snapshot: BridgeSnapshot,
    logs: Vec<String>,
    last_refresh: std::time::Instant,
    bottom_tab: BottomTab,
    modal: AddProfileModalState,
    toast: String,
    start_hidden: bool,
    did_hide_initial: bool,
}

impl SubAgentsBridgeApp {
    fn new(svc: BridgeUiService, control: NativeUiControl, start_hidden: bool) -> Self {
        let snapshot = svc.snapshot();
        let logs = svc.read_recent_logs(40);
        Self {
            svc,
            control,
            snapshot,
            logs,
            last_refresh: std::time::Instant::now(),
            bottom_tab: BottomTab::Jobs,
            modal: AddProfileModalState::default(),
            toast: String::new(),
            start_hidden,
            did_hide_initial: false,
        }
    }

    fn reload_now(&mut self) {
        self.snapshot = self.svc.snapshot();
        self.logs = self.svc.read_recent_logs(40);
        self.last_refresh = std::time::Instant::now();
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
}

fn state_color(state: SlotState) -> egui::Color32 {
    match state {
        SlotState::Idle => egui::Color32::from_rgb(126, 231, 135),
        SlotState::Busy | SlotState::Waking | SlotState::Recycling | SlotState::Cooldown => {
            egui::Color32::from_rgb(125, 211, 252)
        }
        SlotState::Hibernated | SlotState::Offline => egui::Color32::from_rgb(139, 148, 158),
        SlotState::Quarantined => egui::Color32::from_rgb(255, 123, 114),
    }
}

fn quota_color(status: QuotaStatus) -> egui::Color32 {
    match status {
        QuotaStatus::Ok => egui::Color32::from_rgb(46, 160, 67),
        QuotaStatus::Low => egui::Color32::from_rgb(210, 153, 34),
        QuotaStatus::Exhausted => egui::Color32::from_rgb(248, 81, 73),
        QuotaStatus::Unknown => egui::Color32::from_rgb(139, 148, 158),
    }
}

fn card_frame() -> egui::Frame {
    egui::Frame::group(&egui::Style::default())
        .fill(egui::Color32::from_rgb(19, 23, 29))
        .stroke(egui::Stroke::new(1.0_f32, egui::Color32::from_rgb(35, 42, 52)))
        .corner_radius(8.0)
        .inner_margin(egui::Margin::same(12))
}

impl eframe::App for SubAgentsBridgeApp {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.control.attach_ctx(ctx);

        if self.start_hidden && !self.did_hide_initial {
            self.did_hide_initial = true;
            ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false));
        }

        if self.control.show_requested.swap(false, Ordering::SeqCst) {
            ctx.send_viewport_cmd(egui::ViewportCommand::Visible(true));
            ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
            ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
            self.reload_now();
        }

        if self.control.shutdown_requested.load(Ordering::SeqCst) {
            self.svc.request_app_quit();
            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
            return;
        }

        if ctx.input(|i| i.viewport().close_requested()) {
            ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
            ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false));
            return;
        }

        if self.last_refresh.elapsed() >= std::time::Duration::from_secs(1) {
            self.reload_now();
        }
        ctx.request_repaint_after(std::time::Duration::from_secs(1));

        egui::TopBottomPanel::top("top_header")
            .exact_height(42.0)
            .show(ctx, |ui| {
                ui.horizontal_centered(|ui| {
                    ui.heading("Sub-Agents_Bridge");
                    ui.separator();
                    ui.label(
                        egui::RichText::new("Chrome-Only Desktop Bridge • Native UI")
                            .color(egui::Color32::from_rgb(139, 148, 158))
                            .small(),
                    );
                    ui.separator();
                    let online_cnt = self
                        .snapshot
                        .slots
                        .iter()
                        .filter(|s| s.state != SlotState::Offline)
                        .count();
                    ui.label(format!(
                        "Tài khoản: {}/{} Online | Model: {}",
                        online_cnt,
                        self.snapshot.slots.len(),
                        self.snapshot.selected_model
                    ));
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if ui.button("Thoát hẳn").clicked() {
                            self.control.request_shutdown();
                            self.svc.request_app_quit();
                            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                        }
                        if ui.button("Thu xuống Tray").clicked() {
                            ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false));
                        }
                        if !self.toast.is_empty() {
                            ui.label(
                                egui::RichText::new(&self.toast)
                                    .color(egui::Color32::from_rgb(56, 189, 248))
                                    .small(),
                            );
                        }
                    });
                });
            });

        egui::CentralPanel::default().show(ctx, |ui| {
            let avail = ui.available_size();
            let gap = 10.0;
            // Exact 3/7 Horizontal split (30% left / 70% right)
            let left_w = ((avail.x - gap) * 0.30).max(260.0);
            let right_w = (avail.x - gap - left_w).max(380.0);
            // Exact 6/4 Vertical split (60% top / 40% bottom)
            let top_h = ((avail.y - gap) * 0.60).max(200.0);
            let bot_h = (avail.y - gap - top_h).max(150.0);

            ui.horizontal_top(|ui| {
                // LEFT COLUMN (30% width)
                ui.vertical(|ui| {
                    ui.set_width(left_w);

                    // Left-Top (30% x 60%): Controls & Model Selector
                    ui.allocate_ui_with_layout(
                        egui::vec2(left_w, top_h),
                        egui::Layout::top_down(egui::Align::LEFT),
                        |ui| {
                            card_frame().show(ui, |ui| {
                                ui.set_min_size(egui::vec2(left_w - 26.0, top_h - 26.0));
                                ui.label(egui::RichText::new("ĐIỀU KHIỂN & MODEL").strong());
                                ui.separator();

                                let master_on = self.snapshot.master_switch;
                                let m_btn = egui::Button::new(if master_on {
                                    "Master Switch: ON (Đang chạy)"
                                } else {
                                    "Master Switch: OFF (Tạm dừng)"
                                })
                                .fill(if master_on {
                                    egui::Color32::from_rgb(24, 92, 42)
                                } else {
                                    egui::Color32::from_rgb(110, 34, 34)
                                });
                                if ui.add_sized([left_w - 32.0, 30.0], m_btn).clicked() {
                                    match self.svc.set_master_switch(!master_on) {
                                        Ok(_) => {
                                            self.toast = "Đã đổi Master Switch".into();
                                            self.reload_now();
                                        }
                                        Err(e) => self.toast = format!("Lỗi: {e}"),
                                    }
                                }

                                ui.add_space(4.0);
                                ui.label("Chọn Model AI (trên Chrome Worker):");
                                let mut chosen_model = self.snapshot.selected_model.clone();
                                egui::ComboBox::from_id_salt("global_model_combo")
                                    .width(left_w - 36.0)
                                    .selected_text(&chosen_model)
                                    .show_ui(ui, |ui| {
                                        for m in AVAILABLE_MODELS {
                                            ui.selectable_value(
                                                &mut chosen_model,
                                                (*m).to_string(),
                                                *m,
                                            );
                                        }
                                    });
                                if chosen_model != self.snapshot.selected_model {
                                    match self.svc.set_selected_model(&chosen_model) {
                                        Ok(_) => {
                                            self.toast =
                                                format!("Đã chọn Model: {chosen_model}");
                                            self.reload_now();
                                        }
                                        Err(e) => self.toast = format!("Lỗi chọn model: {e}"),
                                    }
                                }

                                ui.add_space(4.0);
                                ui.label("Chiến lược chia việc:");
                                let mut lb = self.snapshot.load_balancing_mode;
                                let lb_label = match lb {
                                    LoadBalancingMode::RoundRobin => {
                                        "Chia đều (Round-Robin)"
                                    }
                                    LoadBalancingMode::PriorityFirst => "Theo Priority",
                                };
                                egui::ComboBox::from_id_salt("lb_mode_combo")
                                    .width(left_w - 36.0)
                                    .selected_text(lb_label)
                                    .show_ui(ui, |ui| {
                                        ui.selectable_value(
                                            &mut lb,
                                            LoadBalancingMode::RoundRobin,
                                            "Chia đều (Round-Robin)",
                                        );
                                        ui.selectable_value(
                                            &mut lb,
                                            LoadBalancingMode::PriorityFirst,
                                            "Theo Priority",
                                        );
                                    });
                                if lb != self.snapshot.load_balancing_mode {
                                    let _ = self.svc.set_load_balancing_mode(lb);
                                    self.toast = "Đã cập nhật chế độ chia tải".into();
                                    self.reload_now();
                                }

                                ui.add_space(4.0);
                                ui.label("Tự động đo lại Usage Limit:");
                                let mut qsec = self.snapshot.quota_refresh_interval_sec;
                                let q_label = if qsec == 0 {
                                    "Tắt tự đo".to_string()
                                } else {
                                    format!("Mỗi {qsec} giây")
                                };
                                egui::ComboBox::from_id_salt("quota_interval_combo")
                                    .width(left_w - 36.0)
                                    .selected_text(q_label)
                                    .show_ui(ui, |ui| {
                                        for (val, lbl) in [
                                            (30u64, "Mỗi 30 giây"),
                                            (60, "Mỗi 60 giây"),
                                            (120, "Mỗi 120 giây"),
                                            (300, "Mỗi 300 giây"),
                                            (0, "Tắt tự đo"),
                                        ] {
                                            ui.selectable_value(&mut qsec, val, lbl);
                                        }
                                    });
                                if qsec != self.snapshot.quota_refresh_interval_sec {
                                    let _ = self.svc.set_quota_refresh_interval(qsec);
                                    self.toast = format!("Chu kỳ đo Quota: {qsec}s");
                                    self.reload_now();
                                }

                                ui.add_space(4.0);
                                ui.horizontal(|ui| {
                                    if ui
                                        .button(if self.snapshot.auto_launch_chrome {
                                            "Auto Chrome: ON"
                                        } else {
                                            "Auto Chrome: OFF"
                                        })
                                        .clicked()
                                    {
                                        let _ = self.svc.toggle_auto_launch_chrome();
                                        self.reload_now();
                                    }
                                    if ui
                                        .button(if self.snapshot.asset_diet_enabled {
                                            "Asset Diet: ON"
                                        } else {
                                            "Asset Diet: OFF"
                                        })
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
                                    if ui.button(arch_lbl).clicked() {
                                        let _ = self.svc.toggle_architect_mode();
                                        self.reload_now();
                                    }
                                    let st_lbl = match self.snapshot.storage_mode {
                                        StorageMode::LocalDirect => "Store: Local",
                                        StorageMode::DriveSyncBridge => "Store: Drive",
                                    };
                                    if ui.button(st_lbl).clicked() {
                                        let _ = self.svc.toggle_storage_mode();
                                        self.reload_now();
                                    }
                                });
                            });
                        },
                    );

                    ui.add_space(gap);

                    // Left-Bottom (30% x 40%): Chrome & Antigravity Bridge Setup
                    ui.allocate_ui_with_layout(
                        egui::vec2(left_w, bot_h),
                        egui::Layout::top_down(egui::Align::LEFT),
                        |ui| {
                            card_frame().show(ui, |ui| {
                                ui.set_min_size(egui::vec2(left_w - 26.0, bot_h - 26.0));
                                ui.label(
                                    egui::RichText::new("THIẾT LẬP CẦU NỐI (CHROME & MCP)")
                                        .strong(),
                                );
                                ui.separator();

                                ui.label(
                                    egui::RichText::new(format!(
                                        "Ext ID cố định: {PINNED_EXTENSION_ID}"
                                    ))
                                    .small()
                                    .color(egui::Color32::from_rgb(139, 148, 158)),
                                );

                                if ui
                                    .add_sized(
                                        [left_w - 32.0, 28.0],
                                        egui::Button::new("Đăng ký Chrome Native Host (HKCU)"),
                                    )
                                    .clicked()
                                {
                                    match self.svc.register_chrome_native_host() {
                                        Ok(p) => {
                                            self.toast =
                                                format!("Đã đăng ký Registry -> {}", p.display())
                                        }
                                        Err(e) => self.toast = format!("Lỗi Registry: {e}"),
                                    }
                                }

                                if ui
                                    .add_sized(
                                        [left_w - 32.0, 28.0],
                                        egui::Button::new("Auto-Patch Antigravity MCP"),
                                    )
                                    .clicked()
                                {
                                    let res = self.svc.patch_antigravity_mcp();
                                    let ok_cnt = res.iter().filter(|r| r.patched).count();
                                    self.toast = format!(
                                        "Đã cập nhật {}/{} file mcp_config.json",
                                        ok_cnt,
                                        res.len()
                                    );
                                }

                                ui.horizontal(|ui| {
                                    if ui.button("Copy Path Extension").clicked() {
                                        let ext =
                                            self.svc.extension_dir().to_string_lossy().to_string();
                                        ctx.copy_text(ext.clone());
                                        self.toast = format!("Đã copy: {ext}");
                                    }
                                    if ui.button("Copy MCP JSON").clicked() {
                                        let snip = self.svc.build_mcp_snippet_json();
                                        ctx.copy_text(snip);
                                        self.toast = "Đã copy Antigravity MCP JSON".into();
                                    }
                                });

                                if ui.button("Gỡ Registry Chrome").clicked() {
                                    let _ = self.svc.unregister_chrome_native_host();
                                    self.toast = "Đã gỡ khóa HKCU Chrome".into();
                                }
                            });
                        },
                    );
                });

                ui.add_space(gap);

                // RIGHT COLUMN (70% width)
                ui.vertical(|ui| {
                    ui.set_width(right_w);

                    // Right-Top (70% x 60%): Chrome Worker Profiles & Live Remaining Quota
                    ui.allocate_ui_with_layout(
                        egui::vec2(right_w, top_h),
                        egui::Layout::top_down(egui::Align::LEFT),
                        |ui| {
                            card_frame().show(ui, |ui| {
                                ui.set_min_size(egui::vec2(right_w - 26.0, top_h - 26.0));
                                ui.horizontal(|ui| {
                                    ui.label(
                                        egui::RichText::new(
                                            "CHROME PROFILES & HẠN MỨC CÒN LẠI (QUOTA)",
                                        )
                                        .strong(),
                                    );
                                    ui.with_layout(
                                        egui::Layout::right_to_left(egui::Align::Center),
                                        |ui| {
                                            if ui
                                                .add(
                                                    egui::Button::new("+ Thêm Profile Chrome")
                                                        .fill(egui::Color32::from_rgb(20, 80, 120)),
                                                )
                                                .clicked()
                                            {
                                                self.open_add_modal();
                                            }
                                            if ui.button("Làm mới Quota ngay").clicked() {
                                                let n = self.svc.refresh_all_quotas();
                                                self.toast = format!(
                                                    "Đã gửi lệnh đo Quota tới {n} profile online"
                                                );
                                            }
                                        },
                                    );
                                });
                                ui.separator();

                                if self.snapshot.slots.is_empty() {
                                    ui.add_space(20.0);
                                    ui.centered_and_justified(|ui| {
                                        ui.label(
                                            "Chưa có Profile Chrome nào. Bấm '+ Thêm Profile Chrome' để thêm từng tài khoản một.",
                                        );
                                    });
                                } else {
                                    let readiness_map: HashMap<String, bool> = self
                                        .snapshot
                                        .readiness
                                        .iter()
                                        .map(|r| (r.slot_id.clone(), r.installed))
                                        .collect();
                                    let global_model = self.snapshot.selected_model.clone();
                                    let slot_models = self.snapshot.slot_models.clone();

                                    egui::ScrollArea::vertical()
                                        .id_salt("profiles_scroll")
                                        .max_height(top_h - 68.0)
                                        .show(ui, |ui| {
                                            let slots_clone = self.snapshot.slots.clone();
                                            for s in &slots_clone {
                                                let ext_ok = readiness_map
                                                    .get(&s.slot_id)
                                                    .copied()
                                                    .unwrap_or(false);
                                                egui::Frame::group(ui.style())
                                                    .fill(egui::Color32::from_rgb(13, 17, 23))
                                                    .inner_margin(egui::Margin::same(8))
                                                    .show(ui, |ui| {
                                                        ui.horizontal(|ui| {
                                                            // Profile identity + state + jobs count
                                                            ui.vertical(|ui| {
                                                                ui.set_min_width(240.0);
                                                                ui.horizontal(|ui| {
                                                                    ui.label(
                                                                        egui::RichText::new(
                                                                            &s.profile_directory,
                                                                        )
                                                                        .strong(),
                                                                    );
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
                                                                        egui::RichText::new(
                                                                            if ext_ok {
                                                                                "[Ext OK]"
                                                                            } else {
                                                                                "[Chưa nạp Ext]"
                                                                            },
                                                                        )
                                                                        .color(if ext_ok {
                                                                            egui::Color32::from_rgb(126, 231, 135)
                                                                        } else {
                                                                            egui::Color32::from_rgb(210, 153, 34)
                                                                        })
                                                                        .small(),
                                                                    );
                                                                });
                                                                ui.label(
                                                                    egui::RichText::new(format!(
                                                                        "{} • Role: {} • Đã chạy: {} lượt",
                                                                        s.slot_id,
                                                                        s.role,
                                                                        s.jobs_dispatched
                                                                    ))
                                                                    .small()
                                                                    .color(egui::Color32::from_rgb(139, 148, 158)),
                                                                );
                                                            });

                                                            // Quota meter right beside profile!
                                                            ui.vertical(|ui| {
                                                                ui.set_width(220.0);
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
                                                                            .strong(),
                                                                        );
                                                                        ui.label(
                                                                            egui::RichText::new(format!(
                                                                                "{tier} {mdl}"
                                                                            ))
                                                                            .small()
                                                                            .color(egui::Color32::from_rgb(125, 211, 252)),
                                                                        );
                                                                    });
                                                                    let pb = egui::ProgressBar::new(pct / 100.0)
                                                                        .fill(quota_color(q.status))
                                                                        .desired_width(210.0);
                                                                    ui.add(pb);
                                                                    let extra = if let Some(rst) = &q.reset_at {
                                                                        format!("Reset: {rst} ({age_s}s)")
                                                                    } else {
                                                                        format!("Nguồn: {} • {age_s}s trước", q.source)
                                                                    };
                                                                    ui.label(
                                                                        egui::RichText::new(extra)
                                                                            .small()
                                                                            .color(egui::Color32::from_rgb(139, 148, 158)),
                                                                    );
                                                                } else {
                                                                    ui.label("Chưa đo hạn mức");
                                                                }
                                                            });

                                                            // Per-slot Model Override + Quick Actions
                                                            ui.with_layout(
                                                                egui::Layout::right_to_left(egui::Align::Center),
                                                                |ui| {
                                                                    if ui.button("Xóa").clicked() {
                                                                        let _ = self.svc.delete_slot(&s.slot_id);
                                                                        self.toast = format!("Đã xóa {}", s.slot_id);
                                                                        self.reload_now();
                                                                    }
                                                                    if s.state == SlotState::Quarantined
                                                                        && ui.button("Gỡ Quarantine").clicked()
                                                                    {
                                                                        let _ = self.svc.release_quarantine(&s.slot_id);
                                                                        self.reload_now();
                                                                    }
                                                                    if ui
                                                                        .button(if s.enabled { "Tắt" } else { "Bật" })
                                                                        .clicked()
                                                                    {
                                                                        let _ = self.svc.toggle_slot(&s.slot_id);
                                                                        self.reload_now();
                                                                    }
                                                                    if s.state != SlotState::Offline
                                                                        && ui.button("Đo Quota").clicked()
                                                                    {
                                                                        match self.svc.probe_slot_quota(&s.slot_id) {
                                                                            Ok(_) => self.toast = format!("Đang đo {}", s.slot_id),
                                                                            Err(e) => self.toast = format!("Lỗi đo: {e}"),
                                                                        }
                                                                    }
                                                                    if ui.button("Setup").clicked() {
                                                                        ctx.copy_text(self.svc.extension_dir().to_string_lossy().to_string());
                                                                        match self.svc.launch_setup_chrome_for_profile(&s.profile_directory, Some(&s.target_url)) {
                                                                            Ok(_) => self.toast = format!("Đã mở Chrome thiết lập {}", s.profile_directory),
                                                                            Err(e) => self.toast = format!("Lỗi mở Chrome: {e}"),
                                                                        }
                                                                    }
                                                                    let cur_slot_model = slot_models
                                                                        .get(&s.slot_id)
                                                                        .cloned()
                                                                        .unwrap_or_else(|| format!("Chung ({global_model})"));
                                                                    let mut next_m = slot_models
                                                                        .get(&s.slot_id)
                                                                        .cloned()
                                                                        .unwrap_or_else(|| "Global".into());
                                                                    egui::ComboBox::from_id_salt(format!("m_{}", s.slot_id))
                                                                        .width(105.0)
                                                                        .selected_text(cur_slot_model)
                                                                        .show_ui(ui, |ui| {
                                                                            ui.selectable_value(&mut next_m, "Global".into(), "Theo chung");
                                                                            for m in AVAILABLE_MODELS {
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
                                ui.set_min_size(egui::vec2(right_w - 26.0, bot_h - 26.0));
                                ui.horizontal(|ui| {
                                    ui.label(
                                        egui::RichText::new("GIÁM SÁT CHIA TẢI & HOẠT ĐỘNG")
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
                                            ui.label(
                                                egui::RichText::new(format!(
                                                    "Phân bổ đều theo profile -> {}",
                                                    dist_summary.join("  |  ")
                                                ))
                                                .small()
                                                .color(egui::Color32::from_rgb(125, 211, 252)),
                                            );
                                        }
                                        egui::ScrollArea::vertical()
                                            .id_salt("jobs_scroll")
                                            .max_height(bot_h - 82.0)
                                            .show(ui, |ui| {
                                                if self.snapshot.jobs.is_empty() {
                                                    ui.label("Chưa có job nào được dispatch từ Antigravity MCP.");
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
                                        egui::ScrollArea::vertical()
                                            .id_salt("logs_scroll")
                                            .max_height(bot_h - 68.0)
                                            .show(ui, |ui| {
                                                for line in &self.logs {
                                                    ui.label(egui::RichText::new(line).small().monospace());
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
                                    for m in AVAILABLE_MODELS {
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
                                egui::Button::new("Lưu & Mở Chrome thiết lập")
                                    .fill(egui::Color32::from_rgb(20, 80, 120)),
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

impl SubAgentsBridgeApp {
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
                    if let Err(err) = self
                        .svc
                        .launch_setup_chrome_for_profile(&profile_dir, Some(&self.modal.target_url))
                    {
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

pub fn run_native_ui(
    svc: BridgeUiService,
    control: NativeUiControl,
    start_hidden: bool,
) -> Result<(), String> {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([1180.0, 740.0])
            .with_min_inner_size([920.0, 600.0])
            .with_title("Sub-Agents_Bridge"),
        ..Default::default()
    };

    eframe::run_native(
        "Sub-Agents_Bridge",
        options,
        Box::new(move |cc| {
            configure_vietnamese_fonts(&cc.egui_ctx);
            configure_dark_theme(&cc.egui_ctx);
            Ok(Box::new(SubAgentsBridgeApp::new(svc, control, start_hidden)))
        }),
    )
    .map_err(|e| format!("eframe error: {e}"))
}
