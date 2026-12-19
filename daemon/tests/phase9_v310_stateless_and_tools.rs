use blindbox_broker::blindbox::BlindboxPackager;
use blindbox_broker::broker::lifecycle::select_fair_slot_for_provider;
use blindbox_broker::broker::models::{
    DiscoveredModel, DispatchTaskInput, DispatchTaskSpec, MeterKind, ProviderAccountState,
    ProviderAuthStatus, QuotaInfo, QuotaStatus, SlotRuntime, SlotState, UsageMeter,
};
use blindbox_broker::broker::telemetry::{JobPerfTrace, PerfTracker, UsageLedger};
use blindbox_broker::broker::{Broker, DispatchPayload, RecycleMode, WorkerTransport};
use blindbox_broker::config::{
    ConfigManager, GeminiSessionMode, LoadBalancingMode, RuntimeConfig, SlotDefinition,
    SlotsConfig, SystemConfig,
};
use blindbox_broker::crud;
use blindbox_broker::lock::FileLockManager;
use chrono::Utc;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex as StdMutex};
use tempfile::TempDir;

fn make_slot(id: &str, url: &str, provider: &str, model: &str) -> SlotRuntime {
    let mut pa = BTreeMap::new();
    pa.insert(
        provider.to_string(),
        ProviderAccountState {
            provider_id: provider.to_string(),
            auth_status: ProviderAuthStatus::Connected,
            enabled: true,
            plan_tier: Some("Pro".to_string()),
            active_model: Some(model.to_string()),
            models_count: 1,
            meter: UsageMeter {
                kind: if provider == "deepseek" {
                    MeterKind::TrackedEstimate
                } else {
                    MeterKind::ExactPercent
                },
                session_remaining_percent: Some(90.0),
                weekly_remaining_percent: Some(95.0),
                session_reset_at: None,
                weekly_reset_at: None,
                requests_last_1h: 0,
                requests_today: 0,
                est_input_tokens_today: 0,
                est_output_tokens_today: 0,
            },
            last_checked_at: Some(Utc::now()),
        },
    );
    SlotRuntime {
        slot_id: id.to_string(),
        profile_directory: id.to_string(),
        role: "coder".to_string(),
        priority: 100,
        enabled: true,
        proxy_url: None,
        target_url: url.to_string(),
        state: SlotState::Idle,
        active_job_id: None,
        active_role_label: None,
        active_job_started_at: None,
        tab_id: None,
        heap_mb: None,
        browser_pid: None,
        last_heartbeat: Some(Utc::now()),
        idle_since: Some(Utc::now()),
        quarantine_reason: None,
        jobs_dispatched: 0,
        last_dispatched_at: None,
        consecutive_failures: 0,
        total_failures: 0,
        total_successes: 0,
        health_cooldown_until: None,
        quota: Some(QuotaInfo {
            status: QuotaStatus::Ok,
            remaining_percent: Some(90.0),
            weekly_remaining_percent: Some(95.0),
            remaining_requests: Some(45),
            limit_requests: Some(50),
            used_in_window: 5,
            reset_at: None,
            weekly_reset_at: None,
            plan_tier: Some("Pro".to_string()),
            active_model: Some(model.to_string()),
            provider: Some(provider.to_string()),
            available_models: Some(vec![DiscoveredModel {
                id: model.to_lowercase(),
                provider: provider.to_string(),
                name: model.to_string(),
                display_name: model.to_string(),
                subtitle: None,
                tier: None,
                supports_effort: false,
                efforts: vec![],
                aliases: vec![],
                locked: false,
                selected: true,
            }]),
            source: "dom_clean".to_string(),
            raw_label: None,
            learned_model_header: None,
            learned_model_endpoint: None,
            auth_status: None,
            updated_at: Utc::now(),
        }),
        provider_accounts: pa,
    }
}

#[test]
fn strict_same_provider_routing_never_crosses_providers() {
    let gemini = make_slot("s_gem", "https://gemini.google.com/app", "gemini", "4 Neon");
    let claude = make_slot("s_cla", "https://claude.ai/new", "claude", "Claude Sonnet");
    let slots = vec![gemini, claude];

    let picked_claude = select_fair_slot_for_provider(
        slots.iter(),
        "coder",
        LoadBalancingMode::RoundRobin,
        false,
        Some("claude"),
    );
    assert_eq!(picked_claude.map(|s| s.slot_id.as_str()), Some("s_cla"));

    let picked_deepseek = select_fair_slot_for_provider(
        slots.iter(),
        "coder",
        LoadBalancingMode::RoundRobin,
        false,
        Some("deepseek"),
    );
    // Must NEVER silently fall back to Gemini or Claude!
    assert!(picked_deepseek.is_none());
}

#[test]
fn provider_inference_and_default_compaction_thresholds() {
    let cfg = SystemConfig::default();
    assert!(cfg.stateless_turn_mode);
    assert_eq!(cfg.compact_threshold_for_model("gemini"), 512_000);
    assert_eq!(cfg.compact_threshold_for_model("deepseek"), 256_000);
    assert_eq!(cfg.compact_threshold_for_model("claude"), 128_000);
    assert_eq!(SystemConfig::infer_provider_from_model("Claude Sonnet 4"), "claude");
    assert_eq!(SystemConfig::infer_provider_from_model("DeepSeek R1"), "deepseek");
    assert_eq!(SystemConfig::infer_provider_from_model("4 Neon (High)"), "gemini");
}

#[test]
fn usage_ledger_and_perf_trace_and_dep_inspect_work() {
    let dir = tempfile::tempdir().unwrap();
    let ledger_path = dir.path().join("usage_ledger.json");
    let mut ledger = UsageLedger::default();
    let now = Utc::now();
    ledger.record_request("slot_1", "deepseek", 1200, 350, now);
    ledger.save(&ledger_path);
    let reloaded = UsageLedger::load(&ledger_path);
    let (h, d, tin, tout) = reloaded.stats_for("slot_1", "deepseek", now);
    assert_eq!((h, d, tin, tout), (1, 1, 1200, 350));

    let mut perf = PerfTracker::default();
    perf.record(JobPerfTrace {
        job_id: "job_a".into(),
        queue_wait_ms: Some(12),
        worker_total_ms: Some(900),
        ..Default::default()
    });
    let s = perf.summary(None, 5);
    assert_eq!(s["count"], 1);
    assert_eq!(s["stats"]["worker_total_ms"]["p50"], 900);

    let deps = crud::dep_inspect(std::path::Path::new(".."), "cargo", "tokio", false);
    assert!(deps.get("cargo").is_some());
}

#[test]
fn per_provider_effort_isolation_never_pollutes_deepseek_or_haiku() {
    assert_eq!(
        SystemConfig::format_model_with_effort("DeepSeek V3", "High", GeminiSessionMode::Chat),
        "DeepSeek V3"
    );
    assert_eq!(
        SystemConfig::format_model_with_effort(
            "DeepSeek R1 (Medium)",
            "High",
            GeminiSessionMode::Chat
        ),
        "DeepSeek R1"
    );
    assert_eq!(
        SystemConfig::format_model_with_effort(
            "DeepSeek R1 (Search)",
            "High",
            GeminiSessionMode::Chat
        ),
        "DeepSeek R1 (Search)"
    );
    assert_eq!(
        SystemConfig::format_model_with_effort("Claude Haiku", "High", GeminiSessionMode::Chat),
        "Claude Haiku"
    );
    assert_eq!(
        SystemConfig::format_model_with_effort(
            "Claude Sonnet 4",
            "High",
            GeminiSessionMode::Chat
        ),
        "Claude Sonnet 4 (High)"
    );
    assert_eq!(
        SystemConfig::format_model_with_effort("Helium", "High", GeminiSessionMode::Chat),
        "Helium (High)"
    );
    assert_eq!(SystemConfig::canonical_model_memory_key("DeepSeek R1"), "");
    assert_eq!(SystemConfig::canonical_model_memory_key("Claude Haiku"), "");
    assert_eq!(
        SystemConfig::canonical_model_memory_key("Helium"),
        "gemini:fast"
    );

    let mut cfg = SystemConfig::default();
    cfg.model_efforts
        .insert("deepseek r1".into(), "Medium".into());
    cfg.model_efforts
        .insert("deepseek v3".into(), "High".into());
    cfg.model_efforts
        .insert("claude haiku".into(), "Low".into());
    cfg.model_efforts
        .insert("gemini:auto".into(), "High".into());
    cfg.model_efforts
        .insert("gemini:fast".into(), "High".into());
    cfg.model_efforts
        .insert("claude:sonnet-4".into(), "Medium".into());
    cfg.sanitize_model_efforts();
    assert!(!cfg.model_efforts.contains_key("deepseek r1"));
    assert!(!cfg.model_efforts.contains_key("deepseek v3"));
    assert!(!cfg.model_efforts.contains_key("claude haiku"));
    assert!(!cfg.model_efforts.contains_key("gemini:auto"));
    assert_eq!(
        cfg.model_efforts.get("gemini:fast").map(String::as_str),
        Some("High")
    );
    assert_eq!(
        cfg.model_efforts.get("claude:sonnet-4").map(String::as_str),
        Some("Medium")
    );
}

#[test]
fn v340_defaults_heli_aliases_and_provider_url_resolution() {
    let def = SystemConfig::default();
    assert!(!def.smart_effort_routing, "smart_effort_routing must default to false");
    assert_eq!(def.quota_refresh_interval_sec, 300, "quota_refresh_interval_sec must default to 300");

    assert_eq!(SystemConfig::resolve_semantic_tier("Heli Cao"), "fast");
    assert_eq!(SystemConfig::resolve_semantic_tier("Heli (High)"), "fast");
    assert_eq!(
        SystemConfig::format_model_with_effort("Heli", "High", GeminiSessionMode::Chat),
        "Helium (High)"
    );

    assert_eq!(SystemConfig::resolve_target_url_for_provider("claude"), "https://claude.ai/new");
    assert_eq!(SystemConfig::resolve_target_url_for_provider("deepseek"), "https://chat.deepseek.com/");
    assert_eq!(SystemConfig::resolve_target_url_for_provider("gemini"), "https://gemini.google.com/app");
    assert_eq!(SystemConfig::infer_provider_from_model("Claude Fable"), "claude");
    assert_eq!(SystemConfig::infer_provider_from_model("DeepSeek R1"), "deepseek");
    assert_eq!(SystemConfig::infer_provider_from_model("Helium (High)"), "gemini");
}

#[derive(Default)]
struct RecordingTransport {
    events: Arc<StdMutex<Vec<String>>>,
}

impl WorkerTransport for RecordingTransport {
    fn send_wake_tab<'a>(
        &'a self,
        slot_id: &'a str,
        target_url: &'a str,
    ) -> blindbox_broker::broker::BoxFuture<'a, Result<(), String>> {
        self.events
            .lock()
            .unwrap()
            .push(format!("WAKE:{slot_id}:{target_url}"));
        Box::pin(async { Ok(()) })
    }

    fn send_dispatch_job<'a>(
        &'a self,
        payload: DispatchPayload,
    ) -> blindbox_broker::broker::BoxFuture<'a, Result<(), String>> {
        self.events.lock().unwrap().push(format!(
            "DISPATCH:{}:{}:{}",
            payload.slot_id,
            payload.target_url,
            payload.selected_model.as_deref().unwrap_or("")
        ));
        Box::pin(async { Ok(()) })
    }

    fn send_followup_prompt_with_route<'a>(
        &'a self,
        slot_id: &'a str,
        job_id: &'a str,
        _prompt_text: &'a str,
        _delimiter_nonce: &'a str,
        _turn_index: u32,
        _attachments: &'a [(String, std::path::PathBuf)],
        _adaptive_low_effort: bool,
        target_url: Option<&'a str>,
        provider: Option<&'a str>,
        selected_model: Option<&'a str>,
    ) -> blindbox_broker::broker::BoxFuture<'a, Result<(), String>> {
        self.events.lock().unwrap().push(format!(
            "FOLLOWUP:{slot_id}:{job_id}:{}:{}:{}",
            provider.unwrap_or(""),
            target_url.unwrap_or(""),
            selected_model.unwrap_or("")
        ));
        Box::pin(async { Ok(()) })
    }

    fn send_recycle_tab<'a>(
        &'a self,
        _slot_id: &'a str,
        _mode: RecycleMode,
    ) -> blindbox_broker::broker::BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn send_hibernate_tab<'a>(
        &'a self,
        _slot_id: &'a str,
    ) -> blindbox_broker::broker::BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn v340_provider_switch_breaks_continuation_preserves_usage_and_locks_single_effort() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    let mut sys = SystemConfig::default();
    // Even if user previously had smart_effort_routing = true in TOML, Single Chat MUST NOT downgrade!
    sys.smart_effort_routing = true;
    sys.selected_model = "Helium".into();
    sys.thinking_level = "High".into();

    let slots = SlotsConfig {
        slots: vec![SlotDefinition {
            slot_id: "slot_multi".into(),
            profile_directory: "Hili Churl".into(),
            role: "coder".into(),
            provider: "gemini".into(),
            proxy_url: None,
            priority: 10,
            enabled: true,
            target_url: Some("https://gemini.google.com/app".into()),
        }],
    };
    let cfg = ConfigManager::from_runtime(RuntimeConfig { system: sys, slots }).unwrap();
    let locks = Arc::new(FileLockManager::in_memory());
    let packager = Arc::new(BlindboxPackager::new(root).unwrap());
    let transport = Arc::new(RecordingTransport::default());
    let broker = Broker::new(
        Arc::clone(&cfg),
        locks,
        packager,
        Arc::clone(&transport) as Arc<dyn WorkerTransport>,
    );

    // Register slot Idle + authoritative google.com/usage report (5h=95%, Wk=97%)
    broker
        .record_heartbeat_with_quota("slot_multi", SlotState::Idle, Some(10), Some(100.0), None)
        .await
        .unwrap();
    broker
        .record_quota_update(
            "slot_multi",
            QuotaInfo {
                status: QuotaStatus::Ok,
                remaining_percent: Some(95.0),
                weekly_remaining_percent: Some(97.0),
                remaining_requests: Some(95),
                limit_requests: Some(100),
                used_in_window: 5,
                reset_at: Some("10:00 PM".into()),
                weekly_reset_at: Some("Dec 25".into()),
                plan_tier: Some("Gemini Pro".into()),
                active_model: Some("Heli Cao".into()),
                provider: Some("gemini".into()),
                available_models: Some(vec![
                    DiscoveredModel {
                        id: "gemini:fast".into(),
                        provider: "gemini".into(),
                        name: "Helium".into(),
                        display_name: "Helium".into(),
                        subtitle: None,
                        tier: Some("fast".into()),
                        supports_effort: true,
                        efforts: vec!["Low".into(), "Medium".into(), "High".into()],
                        aliases: vec![],
                        locked: false,
                        selected: true,
                    },
                    DiscoveredModel {
                        id: "deepseek:r1".into(),
                        provider: "deepseek".into(),
                        name: "DeepSeek R1".into(),
                        display_name: "DeepSeek R1".into(),
                        subtitle: None,
                        tier: Some("pro".into()),
                        supports_effort: false,
                        efforts: vec![],
                        aliases: vec![],
                        locked: false,
                        selected: false,
                    },
                    // Poisoned Neon tagged deepseek MUST be sanitized back to gemini!
                    DiscoveredModel {
                        id: "gemini:pro".into(),
                        provider: "deepseek".into(),
                        name: "Neon".into(),
                        display_name: "Neon".into(),
                        subtitle: None,
                        tier: Some("pro".into()),
                        supports_effort: true,
                        efforts: vec!["Low".into(), "Medium".into(), "High".into()],
                        aliases: vec![],
                        locked: false,
                        selected: false,
                    },
                ]),
                source: "gemini_usage_page".into(),
                raw_label: Some("Real usage".into()),
                learned_model_header: None,
                learned_model_endpoint: None,
                auth_status: Some(ProviderAuthStatus::Connected),
                updated_at: Utc::now(),
            },
        )
        .await
        .unwrap();

    // Verify poisoned Neon is NOT under deepseek in catalog!
    let caps0 = broker.list_capabilities(None).await;
    assert!(
        !caps0
            .available_models
            .iter()
            .any(|m| m.name == "Neon" && m.provider == "deepseek"),
        "Neon must NEVER appear under deepseek in pool catalog"
    );

    // Turn 1: Single Chat casual "chào" with Helium (High) MUST keep exact "Helium (High)"!
    let d1 = broker
        .dispatch_blindbox_specs(
            None,
            vec![DispatchTaskSpec {
                base: DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "chào".into(),
                    read_files: vec![],
                    write_files: vec![],
                    priority: Some(10),
                },
                apply_mode: None,
                verify_cmd: None,
                auto_release_lock: Some(true),
                session_key: Some("sess_v340".into()),
                is_orchestrator: false,
                model_override: Some("Helium (High)".into()),
                spawn_depth: 0,
                role_badge: None,
            }],
            None,
            Some(root.to_path_buf()),
        )
        .await
        .unwrap();
    let j1 = d1.jobs[0].job_id.clone();
    tokio::time::sleep(tokio::time::Duration::from_millis(60)).await;
    {
        let evs = transport.events.lock().unwrap();
        assert!(
            evs.iter().any(|e| e == "DISPATCH:slot_multi:https://gemini.google.com/app:Helium (High)"),
            "Expected Helium (High) locked (no Low downgrade!), got: {evs:?}"
        );
    }
    let art1 = "<blindbox_out job_id=\"x\" nonce=\"y\">Chào bạn</blindbox_out><blindbox_summary nonce=\"y\">- ok</blindbox_summary>";
    broker
        .record_executed_provenance("slot_multi", &j1, Some("gemini"), Some("Helium (High)"), Some("zero_dom"))
        .await;
    broker
        .handle_job_result("slot_multi", &j1, art1.as_bytes(), "- ok", None, None, Some("artifact"))
        .await
        .unwrap();

    // Verify authoritative gemini_usage_page 95%/97% survived job completion!
    let caps1 = broker.list_capabilities(None).await;
    assert_eq!(caps1.slots_info[0].remaining_percent, Some(95.0));
    assert_eq!(caps1.slots_info[0].weekly_remaining_percent, Some(97.0));

    // Zero-Tab DeepSeek LOGGED_OUT report updates provider_accounts["deepseek"] WITHOUT wiping Gemini 95%!
    broker
        .record_quota_update(
            "slot_multi",
            QuotaInfo {
                status: QuotaStatus::Unknown,
                remaining_percent: None,
                weekly_remaining_percent: None,
                remaining_requests: None,
                limit_requests: None,
                used_in_window: 0,
                reset_at: None,
                weekly_reset_at: None,
                plan_tier: None,
                active_model: None,
                provider: Some("deepseek".into()),
                available_models: None,
                source: "deepseek_auth_api".into(),
                raw_label: Some("deepseek_logged_out".into()),
                learned_model_header: None,
                learned_model_endpoint: None,
                auth_status: Some(ProviderAuthStatus::LoginRequired),
                updated_at: Utc::now(),
            },
        )
        .await
        .unwrap();
    let caps2 = broker.list_capabilities(None).await;
    assert_eq!(caps2.slots_info[0].remaining_percent, Some(95.0));
    assert_eq!(
        caps2.provider_matrix["slot_multi"]["deepseek"].auth_status,
        ProviderAuthStatus::LoginRequired
    );
    // Restore Connected for DeepSeek Turn 2 test
    broker
        .record_quota_update(
            "slot_multi",
            QuotaInfo {
                status: QuotaStatus::Ok,
                remaining_percent: None,
                weekly_remaining_percent: None,
                remaining_requests: None,
                limit_requests: None,
                used_in_window: 0,
                reset_at: None,
                weekly_reset_at: None,
                plan_tier: None,
                active_model: None,
                provider: Some("deepseek".into()),
                available_models: None,
                source: "deepseek_auth_api".into(),
                raw_label: Some("deepseek_connected".into()),
                learned_model_header: None,
                learned_model_endpoint: None,
                auth_status: Some(ProviderAuthStatus::Connected),
                updated_at: Utc::now(),
            },
        )
        .await
        .unwrap();

    // Turn 2: Switching Gemini -> DeepSeek R1 in SAME session_key MUST break is_continuation (emit DISPATCH with chat.deepseek.com, NOT FOLLOWUP)!
    transport.events.lock().unwrap().clear();
    let d2 = broker
        .dispatch_blindbox_specs(
            None,
            vec![DispatchTaskSpec {
                base: DispatchTaskInput {
                    role: "coder".into(),
                    instruction: "bạn là model nào".into(),
                    read_files: vec![],
                    write_files: vec![],
                    priority: Some(10),
                },
                apply_mode: None,
                verify_cmd: None,
                auto_release_lock: Some(true),
                session_key: Some("sess_v340".into()),
                is_orchestrator: false,
                model_override: Some("DeepSeek R1".into()),
                spawn_depth: 0,
                role_badge: None,
            }],
            None,
            Some(root.to_path_buf()),
        )
        .await
        .unwrap();
    let _j2 = d2.jobs[0].job_id.clone();
    tokio::time::sleep(tokio::time::Duration::from_millis(60)).await;
    {
        let evs = transport.events.lock().unwrap();
        assert!(
            evs.iter().any(|e| e == "DISPATCH:slot_multi:https://chat.deepseek.com/:DeepSeek R1"),
            "Provider switch Gemini->DeepSeek must DISPATCH to chat.deepseek.com (not FOLLOWUP), got: {evs:?}"
        );
        assert!(
            !evs.iter().any(|e| e.starts_with("FOLLOWUP:")),
            "Must NOT reuse FOLLOWUP across provider switch, got: {evs:?}"
        );
    }
}
