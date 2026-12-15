use crate::broker::models::{QuotaStatus, SlotRuntime, SlotState};
use crate::config::SlotDefinition;
use chrono::{DateTime, Utc};
use std::cmp::Ordering;

fn sort_slot_candidates(a: &SlotRuntime, b: &SlotRuntime) -> Ordering {
    let a_exhausted = a
        .quota
        .as_ref()
        .map(|q| q.status == QuotaStatus::Exhausted)
        .unwrap_or(false);
    let b_exhausted = b
        .quota
        .as_ref()
        .map(|q| q.status == QuotaStatus::Exhausted)
        .unwrap_or(false);
    a_exhausted
        .cmp(&b_exhausted)
        .then_with(|| b.priority.cmp(&a.priority))
        .then_with(|| {
            let ap = a
                .quota
                .as_ref()
                .and_then(|q| q.remaining_percent)
                .unwrap_or(100.0);
            let bp = b
                .quota
                .as_ref()
                .and_then(|q| q.remaining_percent)
                .unwrap_or(100.0);
            bp.partial_cmp(&ap).unwrap_or(Ordering::Equal)
        })
        .then_with(|| a.slot_id.cmp(&b.slot_id))
}

/// Selects eligible idle or hibernated slots ordered by quota health, priority desc, remaining% desc, then slot_id asc.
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

    candidates.sort_by(|a, b| sort_slot_candidates(a, b));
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
    candidates.sort_by(|a, b| sort_slot_candidates(a, b));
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
        tab_id: None,
        heap_mb: None,
        browser_pid: None,
        last_heartbeat: None,
        idle_since: None,
        quarantine_reason: None,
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
