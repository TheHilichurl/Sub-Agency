use crate::broker::models::{QuotaStatus, SlotRuntime, SlotState};
use crate::config::{LoadBalancingMode, SlotDefinition};
use chrono::{DateTime, Utc};
use std::cmp::Ordering;

fn is_exhausted(s: &SlotRuntime) -> bool {
    s.quota
        .as_ref()
        .map(|q| q.status == QuotaStatus::Exhausted)
        .unwrap_or(false)
}

fn is_auto_fallback_or_free(s: &SlotRuntime) -> bool {
    s.quota
        .as_ref()
        .map(|q| {
            let free = q
                .plan_tier
                .as_deref()
                .map(|t| t.to_ascii_lowercase().contains("free"))
                .unwrap_or(false);
            let downgraded = q
                .raw_label
                .as_deref()
                .map(|r| r.contains("auto_fallback:"))
                .unwrap_or(false);
            let auto_zero = q
                .active_model
                .as_deref()
                .map(|m| {
                    let l = m.trim().to_ascii_lowercase();
                    l == "auto" || l == "tự động"
                })
                .unwrap_or(false)
                && (q.status == QuotaStatus::Exhausted
                    || q.remaining_percent.map(|p| p <= 0.0).unwrap_or(false));
            free || downgraded || auto_zero
        })
        .unwrap_or(false)
}

fn remaining_pct(s: &SlotRuntime) -> f64 {
    s.quota
        .as_ref()
        .and_then(|q| q.remaining_percent)
        .unwrap_or(100.0)
}

fn remaining_requests_count(s: &SlotRuntime) -> u32 {
    s.quota
        .as_ref()
        .and_then(|q| q.remaining_requests)
        .unwrap_or(50)
}

fn state_rank(state: SlotState) -> u8 {
    match state {
        SlotState::Idle => 0,
        SlotState::Hibernated => 1,
        SlotState::Offline => 2,
        _ => 3,
    }
}

fn sort_slot_priority_first(a: &SlotRuntime, b: &SlotRuntime) -> Ordering {
    is_exhausted(a)
        .cmp(&is_exhausted(b))
        .then_with(|| is_auto_fallback_or_free(a).cmp(&is_auto_fallback_or_free(b)))
        .then_with(|| state_rank(a.state).cmp(&state_rank(b.state)))
        .then_with(|| b.priority.cmp(&a.priority))
        .then_with(|| {
            remaining_pct(b)
                .partial_cmp(&remaining_pct(a))
                .unwrap_or(Ordering::Equal)
        })
        .then_with(|| a.jobs_dispatched.cmp(&b.jobs_dispatched))
        .then_with(|| a.slot_id.cmp(&b.slot_id))
}

fn sort_slot_round_robin(a: &SlotRuntime, b: &SlotRuntime) -> Ordering {
    is_exhausted(a)
        .cmp(&is_exhausted(b))
        .then_with(|| is_auto_fallback_or_free(a).cmp(&is_auto_fallback_or_free(b)))
        .then_with(|| a.jobs_dispatched.cmp(&b.jobs_dispatched))
        .then_with(|| {
            remaining_pct(b)
                .partial_cmp(&remaining_pct(a))
                .unwrap_or(Ordering::Equal)
        })
        .then_with(|| remaining_requests_count(b).cmp(&remaining_requests_count(a)))
        .then_with(|| a.last_dispatched_at.cmp(&b.last_dispatched_at))
        .then_with(|| b.priority.cmp(&a.priority))
        .then_with(|| state_rank(a.state).cmp(&state_rank(b.state)))
        .then_with(|| a.slot_id.cmp(&b.slot_id))
}

/// Selects the fairest ready/wakeable/launchable slot:
/// Always distributes equally (Round-Robin across `jobs_dispatched`), prioritizing highest remaining usage first.
pub fn select_fair_slot<'a>(
    slots: impl Iterator<Item = &'a SlotRuntime>,
    role: &str,
    _mode: LoadBalancingMode,
    allow_offline: bool,
) -> Option<&'a SlotRuntime> {
    let mut candidates: Vec<&SlotRuntime> = slots
        .filter(|s| s.enabled && s.role == role)
        .filter(|s| match s.state {
            SlotState::Idle | SlotState::Hibernated => true,
            SlotState::Offline => allow_offline,
            _ => false,
        })
        .collect();

    candidates.sort_by(|a, b| sort_slot_round_robin(a, b));
    candidates.into_iter().next()
}

/// Selects eligible idle or hibernated slots ordered by health, priority desc, remaining% desc, then slot_id asc.
pub fn select_best_slot<'a>(
    slots: impl Iterator<Item = &'a SlotRuntime>,
    role: &str,
    prefer_idle: bool,
) -> Option<&'a SlotRuntime> {
    let mut candidates: Vec<&SlotRuntime> = slots
        .filter(|s| s.enabled && s.role == role)
        .filter(|s| {
            if prefer_idle {
                s.state == SlotState::Idle
            } else {
                s.state == SlotState::Hibernated
            }
        })
        .collect();

    candidates.sort_by(|a, b| sort_slot_priority_first(a, b));
    candidates.into_iter().next()
}

/// Selects eligible OFFLINE slots for on-demand Chrome auto-launch.
pub fn select_best_offline_slot<'a>(
    slots: impl Iterator<Item = &'a SlotRuntime>,
    role: &str,
) -> Option<&'a SlotRuntime> {
    let mut candidates: Vec<&SlotRuntime> = slots
        .filter(|s| s.enabled && s.role == role && s.state == SlotState::Offline)
        .collect();
    candidates.sort_by(|a, b| sort_slot_round_robin(a, b));
    candidates.into_iter().next()
}

pub fn new_slot_runtime(def: &SlotDefinition) -> SlotRuntime {
    SlotRuntime {
        slot_id: def.slot_id.clone(),
        profile_directory: def.profile_directory.clone(),
        role: def.role.clone(),
        priority: def.priority,
        enabled: def.enabled,
        proxy_url: def.proxy_url.clone(),
        target_url: def
            .target_url
            .clone()
            .unwrap_or_else(|| "https://example.invalid/worker".to_string()),
        state: SlotState::Offline,
        active_job_id: None,
        active_role_label: None,
        active_job_started_at: None,
        tab_id: None,
        heap_mb: None,
        browser_pid: None,
        last_heartbeat: None,
        idle_since: None,
        quarantine_reason: None,
        jobs_dispatched: 0,
        last_dispatched_at: None,
        quota: None,
    }
}

pub fn is_heartbeat_expired(
    last_heartbeat: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
    timeout_sec: u64,
) -> bool {
    match last_heartbeat {
        Some(ts) => (now - ts).num_seconds() > timeout_sec as i64,
        None => false,
    }
}
