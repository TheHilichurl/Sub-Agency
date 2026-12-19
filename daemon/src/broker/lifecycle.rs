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
        .map(|q| {
            let cur = q.remaining_percent.unwrap_or(100.0);
            match q.weekly_remaining_percent {
                Some(wk) => cur.min(wk),
                None => cur,
            }
        })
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

fn quota_band_10pct(s: &SlotRuntime) -> i32 {
    (remaining_pct(s) / 10.0).floor() as i32
}

fn health_penalty_tier(s: &SlotRuntime, now: DateTime<Utc>) -> u8 {
    let in_cooldown = s.health_cooldown_until.map(|ts| ts > now).unwrap_or(false);
    if in_cooldown || s.consecutive_failures >= 2 {
        2
    } else if s.consecutive_failures == 1 {
        1
    } else {
        0
    }
}

fn sort_slot_round_robin(a: &SlotRuntime, b: &SlotRuntime) -> Ordering {
    let now = Utc::now();
    is_exhausted(a)
        .cmp(&is_exhausted(b))
        .then_with(|| is_auto_fallback_or_free(a).cmp(&is_auto_fallback_or_free(b)))
        // v1.1.3 Slot Health Scoring: strongly prefer healthy profiles over recently-failing/cooling-down ones!
        .then_with(|| health_penalty_tier(a, now).cmp(&health_penalty_tier(b, now)))
        .then_with(|| a.consecutive_failures.cmp(&b.consecutive_failures))
        // Always prioritize highest remaining quota tier (10% bands) BEFORE rotation,
        // so top-quota accounts round-robin evenly without prematurely burning low-quota accounts!
        .then_with(|| quota_band_10pct(b).cmp(&quota_band_10pct(a)))
        // v1.2.0 Anti-Stickiness LRU Rotation: within the same 10% quota band, rotate to the least-recently-used
        // profile first (None < older < newer) so consecutive jobs alternate cleanly across profiles instead of
        // hammering the same Idle profile repeatedly!
        .then_with(|| a.last_dispatched_at.cmp(&b.last_dispatched_at))
        .then_with(|| a.jobs_dispatched.cmp(&b.jobs_dispatched))
        .then_with(|| {
            remaining_pct(b)
                .partial_cmp(&remaining_pct(a))
                .unwrap_or(Ordering::Equal)
        })
        .then_with(|| remaining_requests_count(b).cmp(&remaining_requests_count(a)))
        .then_with(|| b.priority.cmp(&a.priority))
        .then_with(|| state_rank(a.state).cmp(&state_rank(b.state)))
        .then_with(|| a.slot_id.cmp(&b.slot_id))
}

/// Checks whether a slot supports a given AI provider (`gemini`, `claude`, `deepseek`).
/// A single shared Chrome profile can host multiple logged-in AI providers simultaneously.
pub fn slot_supports_provider(s: &SlotRuntime, provider: &str) -> bool {
    let want = provider.trim().to_ascii_lowercase();
    if want.is_empty() {
        return true;
    }
    if let Some(pa) = s.provider_accounts.get(&want) {
        if pa.auth_status == crate::broker::models::ProviderAuthStatus::Quarantined
            || pa.auth_status == crate::broker::models::ProviderAuthStatus::LoginRequired
            || !pa.enabled
        {
            return false;
        }
        return true;
    }
    if let Some(q) = s.quota.as_ref() {
        if let Some(qp) = q.provider.as_deref() {
            if qp.trim().eq_ignore_ascii_case(&want) {
                return true;
            }
        }
        if let Some(models) = q.available_models.as_ref() {
            if models.iter().any(|m| m.provider.eq_ignore_ascii_case(&want)) {
                return true;
            }
        }
    }
    let url_prov = crate::config::infer_provider_from_url(Some(&s.target_url));
    url_prov.eq_ignore_ascii_case(&want)
}

/// Selects the fairest ready/wakeable/launchable slot strictly scoped to `provider_filter` when given.
/// Never silently falls back across different AI providers (Gemini <-> Claude <-> DeepSeek).
pub fn select_fair_slot_for_provider<'a>(
    slots: impl Iterator<Item = &'a SlotRuntime>,
    role: &str,
    _mode: LoadBalancingMode,
    allow_offline: bool,
    provider_filter: Option<&str>,
) -> Option<&'a SlotRuntime> {
    let all: Vec<&'a SlotRuntime> = slots
        .filter(|s| s.enabled)
        .filter(|s| match provider_filter {
            Some(p) if !p.trim().is_empty() => slot_supports_provider(s, p),
            _ => true,
        })
        .collect();
    let has_exact_role = all.iter().any(|s| s.role == role);
    let mut candidates: Vec<&'a SlotRuntime> = all
        .into_iter()
        .filter(|s| !has_exact_role || s.role == role)
        .filter(|s| match s.state {
            SlotState::Idle | SlotState::Hibernated => true,
            SlotState::Offline => allow_offline,
            _ => false,
        })
        .collect();

    candidates.sort_by(|a, b| sort_slot_round_robin(a, b));
    candidates.into_iter().next()
}

/// Selects the fairest ready/wakeable/launchable slot:
/// Always distributes equally (Round-Robin across `jobs_dispatched`), prioritizing highest remaining usage first.
/// If no enabled slot matches `role` verbatim (e.g. logical roles like `reviewer`/`researcher`/`architect`),
/// falls back cleanly to general-purpose enabled Chrome slots (`coder`/any).
pub fn select_fair_slot<'a>(
    slots: impl Iterator<Item = &'a SlotRuntime>,
    role: &str,
    mode: LoadBalancingMode,
    allow_offline: bool,
) -> Option<&'a SlotRuntime> {
    select_fair_slot_for_provider(slots, role, mode, allow_offline, None)
}

/// Selects eligible idle or hibernated slots ordered by health, priority desc, remaining% desc, then slot_id asc.
pub fn select_best_slot<'a>(
    slots: impl Iterator<Item = &'a SlotRuntime>,
    role: &str,
    prefer_idle: bool,
) -> Option<&'a SlotRuntime> {
    let all: Vec<&'a SlotRuntime> = slots.filter(|s| s.enabled).collect();
    let has_exact_role = all.iter().any(|s| s.role == role);
    let mut candidates: Vec<&'a SlotRuntime> = all
        .into_iter()
        .filter(|s| !has_exact_role || s.role == role)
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
    let all: Vec<&'a SlotRuntime> = slots.filter(|s| s.enabled).collect();
    let has_exact_role = all.iter().any(|s| s.role == role);
    let mut candidates: Vec<&'a SlotRuntime> = all
        .into_iter()
        .filter(|s| (!has_exact_role || s.role == role) && s.state == SlotState::Offline)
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
        consecutive_failures: 0,
        total_failures: 0,
        total_successes: 0,
        health_cooldown_until: None,
        quota: None,
        provider_accounts: Default::default(),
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::models::QuotaInfo;

    fn make_slot(id: &str, pct: f64, dispatched: u64) -> SlotRuntime {
        SlotRuntime {
            slot_id: id.to_string(),
            profile_directory: id.to_string(),
            role: "coder".to_string(),
            priority: 100,
            enabled: true,
            proxy_url: None,
            target_url: "https://gemini.google.com/app".to_string(),
            state: SlotState::Idle,
            active_job_id: None,
            active_role_label: None,
            active_job_started_at: None,
            tab_id: None,
            heap_mb: None,
            browser_pid: None,
            last_heartbeat: None,
            idle_since: None,
            quarantine_reason: None,
            jobs_dispatched: dispatched,
            last_dispatched_at: None,
            consecutive_failures: 0,
            total_failures: 0,
            total_successes: 0,
            health_cooldown_until: None,
            quota: Some(QuotaInfo {
                status: QuotaStatus::Ok,
                remaining_percent: Some(pct),
                weekly_remaining_percent: None,
                remaining_requests: Some((pct * 3.0) as u32),
                limit_requests: Some(300),
                used_in_window: 0,
                reset_at: None,
                weekly_reset_at: None,
                plan_tier: Some("Gemini Pro".to_string()),
                active_model: Some("4 Hydrogen".to_string()),
                provider: Some("gemini".to_string()),
                available_models: None,
                raw_label: None,
                source: "test".to_string(),
                learned_model_header: None,
                learned_model_endpoint: None,
                auth_status: None,
                updated_at: Utc::now(),
            }),
            provider_accounts: Default::default(),
        }
    }

    #[test]
    fn round_robin_prioritizes_highest_quota_band_before_low_quota_slots() {
        let s_high_a = make_slot("profile_4", 89.3, 1);
        let s_high_b = make_slot("profile_3", 88.3, 0);
        let s_low = make_slot("profile_2", 52.0, 0);
        let slots = [s_low.clone(), s_high_a.clone(), s_high_b.clone()];
        let picked1 = select_fair_slot(slots.iter(), "coder", LoadBalancingMode::RoundRobin, true).unwrap();
        assert_eq!(picked1.slot_id, "profile_3", "88.3% (0 dispatched) beats 89.3% (1 dispatched) in same 80-89% band");

        let slots2 = [s_low, s_high_a, make_slot("profile_3", 88.0, 1)];
        let picked2 = select_fair_slot(slots2.iter(), "coder", LoadBalancingMode::RoundRobin, true).unwrap();
        assert_eq!(picked2.slot_id, "profile_4", "89.3% (band 8) must still beat 52.0% (band 5) even with more dispatched jobs");
    }

    #[test]
    fn flaky_slot_in_cooldown_is_deprioritized_below_healthy_slot() {
        let mut s_flaky = make_slot("profile_2", 95.0, 0);
        s_flaky.consecutive_failures = 1;
        s_flaky.health_cooldown_until = Some(Utc::now() + chrono::Duration::seconds(45));
        let s_healthy = make_slot("profile_1", 70.0, 2);
        let slots = [s_flaky.clone(), s_healthy.clone()];
        let picked = select_fair_slot(slots.iter(), "coder", LoadBalancingMode::RoundRobin, true).unwrap();
        assert_eq!(picked.slot_id, "profile_1", "healthy slot must beat flaky cooling-down slot even with lower quota");

        // Once recovered (consecutive_failures == 0 and cooldown cleared), high-quota slot wins again
        s_flaky.consecutive_failures = 0;
        s_flaky.health_cooldown_until = None;
        let slots2 = [s_flaky, s_healthy];
        let picked2 = select_fair_slot(slots2.iter(), "coder", LoadBalancingMode::RoundRobin, true).unwrap();
        assert_eq!(picked2.slot_id, "profile_2", "recovered slot returns to top quota priority");
    }

    #[test]
    fn round_robin_rotates_via_lru_within_same_quota_band() {
        let now = Utc::now();
        let mut s_recent = make_slot("profile_2", 59.0, 78);
        s_recent.last_dispatched_at = Some(now);
        let mut s_older = make_slot("profile_4", 57.0, 78);
        s_older.last_dispatched_at = Some(now - chrono::Duration::minutes(10));
        let mut s_oldest = make_slot("profile_1", 53.0, 81);
        s_oldest.last_dispatched_at = Some(now - chrono::Duration::minutes(30));

        let slots = [s_recent, s_older, s_oldest];
        let picked = select_fair_slot(slots.iter(), "coder", LoadBalancingMode::RoundRobin, true).unwrap();
        assert_eq!(
            picked.slot_id, "profile_1",
            "within same 50-59% band, least-recently-dispatched profile must win over recently used one"
        );

        // Logical roles (e.g. "reviewer" / "researcher") must cleanly fall back to general coder pool when no dedicated slot exists
        let picked_reviewer = select_fair_slot(slots.iter(), "reviewer", LoadBalancingMode::RoundRobin, true).unwrap();
        assert_eq!(picked_reviewer.slot_id, "profile_1");
    }
}
