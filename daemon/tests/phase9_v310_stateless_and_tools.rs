use blindbox_broker::broker::lifecycle::select_fair_slot_for_provider;
use blindbox_broker::broker::models::{
    DiscoveredModel, MeterKind, ProviderAccountState, ProviderAuthStatus, QuotaInfo, QuotaStatus,
    SlotRuntime, SlotState, UsageMeter,
};
use blindbox_broker::broker::telemetry::{JobPerfTrace, PerfTracker, UsageLedger};
use blindbox_broker::config::{GeminiSessionMode, LoadBalancingMode, SystemConfig};
use blindbox_broker::crud;
use chrono::Utc;
use std::collections::BTreeMap;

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
