use crate::broker::models::{QuotaStatus, SlotRuntime, SlotState};
use crate::config::{LoadBalancingMode, SlotDefinition};
use chrono::{DateTime, Utc};
use std::cmp::Ordering;

pub const SOFT_BUFFER_5H_PCT: f64 = 15.0;
pub const SOFT_BUFFER_WEEKLY_PCT: f64 = 30.0;

fn is_exhausted(s: &SlotRuntime) -> bool {
    s.quota
        .as_ref()
        .map(|q| {
            q.status == QuotaStatus::Exhausted
                || q.remaining_percent.is_some_and(|p| p <= 0.0)
                || q.weekly_remaining_percent.is_some_and(|w| w <= 0.0)
        })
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

/// v4.0.0 Classic-First / React-Fallback & Performance-Aware Speed Tier:
/// - Tier `0` (Primary): Classic Angular (`processSession`) or newly registered slot with fast EMA (< 300s/turn).
/// - Tier `1` (Secondary): Slow Classic slot (`ema_turn_sec >= 300s`).
/// - Tier `2` (Fallback): Experimental React/StyleX (`executeGraphqlStream`), reserved for failover or 5th parallel worker.
pub fn slot_engine_speed_tier(s: &SlotRuntime) -> u8 {
    if s.ui_engine
        .as_deref()
        .map(|e| e.eq_ignore_ascii_case("react"))
        .unwrap_or(false)
    {
        return 2;
    }
    if s.ema_turn_sec.map(|sec| sec >= 300.0).unwrap_or(false) {
        return 1;
    }
    0
}

fn sort_slot_priority_first(a: &SlotRuntime, b: &SlotRuntime) -> Ordering {
    is_exhausted(a)
        .cmp(&is_exhausted(b))
        .then_with(|| is_auto_fallback_or_free(a).cmp(&is_auto_fallback_or_free(b)))
        .then_with(|| slot_engine_speed_tier(a).cmp(&slot_engine_speed_tier(b)))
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

pub fn slot_remaining_pct(s: &SlotRuntime) -> f64 {
    remaining_pct(s)
}

/// Soft priority tiering with safety cushions (`5h > 15%` AND `weekly > 30%`).
/// Lower tier wins, and accounts below the cushion are NEVER hard-blocked:
/// - Tier `0` (Preferred): `5h > 15%` AND (`weekly > 30%` or weekly meter unavailable)
/// - Tier `1` (Soft fallback A): `5h > 15%` while `weekly <= 30%` (still safe for multi-turn 5h window)
/// - Tier `2` (Soft fallback B): `5h <= 15%` while `weekly > 30%` (or weekly unavailable)
/// - Tier `3` (Last soft cushion): both `5h <= 15%` AND `weekly <= 30%` (still > 0%, selectable when pool is low)
pub fn slot_quota_buffer_tier(s: &SlotRuntime) -> u8 {
    let Some(q) = s.quota.as_ref() else {
        return 0;
    };
    let cur_5h = q.remaining_percent.unwrap_or(100.0);
    let ok_5h = cur_5h > SOFT_BUFFER_5H_PCT;
    let ok_weekly = q
        .weekly_remaining_percent
        .map(|w| w > SOFT_BUFFER_WEEKLY_PCT)
        .unwrap_or(true);
    match (ok_5h, ok_weekly) {
        (true, true) => 0,
        (true, false) => 1,
        (false, true) => 2,
        (false, false) => 3,
    }
}

pub fn slot_in_cooldown(s: &SlotRuntime, now: DateTime<Utc>) -> bool {
    s.health_cooldown_until.map(|ts| ts > now).unwrap_or(false)
}

/// v4.1.0 EMA Speed Band within the same engine tier:
/// Prefer proven fast Classic accounts (<60s/turn) over unproven/moderate (60..150s or None)
/// and sluggish (150..300s / >=300s) accounts on Turn 1 & ping-pong handoffs!
pub fn slot_ema_speed_band(s: &SlotRuntime) -> u8 {
    match s.ema_turn_sec {
        Some(sec) if sec < 60.0 => 0,
        Some(sec) if sec < 150.0 => 1,
        None => 1,
        Some(sec) if sec < 300.0 => 2,
        Some(_) => 3,
    }
}

fn sort_slot_drain_one_by_one(a: &SlotRuntime, b: &SlotRuntime) -> Ordering {
    let now = Utc::now();
    // Prefer healthy, non-exhausted accounts inside the soft safety buffer (`5h > 15%` AND `weekly > 30%`).
    // Within Tier 0, stick to the currently draining account (warm Idle tab / most-recently-dispatched)
    // until it dips into the soft cushion, then roll over to another Tier 0 account. If all accounts
    // are below cushion, gracefully fall back through Tiers 1 -> 2 -> 3 without ever blocking!
    let is_react = |s: &SlotRuntime| slot_engine_speed_tier(s) >= 2;
    is_exhausted(a)
        .cmp(&is_exhausted(b))
        .then_with(|| is_auto_fallback_or_free(a).cmp(&is_auto_fallback_or_free(b)))
        .then_with(|| slot_in_cooldown(a, now).cmp(&slot_in_cooldown(b, now)))
        .then_with(|| is_react(a).cmp(&is_react(b)))
        .then_with(|| health_penalty_tier(a, now).cmp(&health_penalty_tier(b, now)))
        .then_with(|| slot_engine_speed_tier(a).cmp(&slot_engine_speed_tier(b)))
        .then_with(|| slot_ema_speed_band(a).cmp(&slot_ema_speed_band(b)))
        .then_with(|| slot_quota_buffer_tier(a).cmp(&slot_quota_buffer_tier(b)))
        .then_with(|| state_rank(a.state).cmp(&state_rank(b.state)))
        .then_with(|| b.last_dispatched_at.cmp(&a.last_dispatched_at))
        .then_with(|| {
            remaining_pct(b)
                .partial_cmp(&remaining_pct(a))
                .unwrap_or(Ordering::Equal)
        })
        .then_with(|| b.priority.cmp(&a.priority))
        .then_with(|| a.slot_id.cmp(&b.slot_id))
}

fn sort_slot_round_robin(a: &SlotRuntime, b: &SlotRuntime) -> Ordering {
    let now = Utc::now();
    let is_offline = |s: &SlotRuntime| s.state == SlotState::Offline;
    let is_react = |s: &SlotRuntime| slot_engine_speed_tier(s) >= 2;
    is_exhausted(a)
        .cmp(&is_exhausted(b))
        .then_with(|| is_auto_fallback_or_free(a).cmp(&is_auto_fallback_or_free(b)))
        // v3.9.0 Connected-First Priority: ALWAYS use already-connected (`Idle`/`Hibernated`) Chrome
        // profiles BEFORE cold-launching `Offline` profiles (prevents 18s wake-timeout stalls!).
        .then_with(|| is_offline(a).cmp(&is_offline(b)))
        .then_with(|| slot_in_cooldown(a, now).cmp(&slot_in_cooldown(b, now)))
        // v4.0.4 Classic-over-React Guard: any ready (non-cooldown) Classic slot ALWAYS beats React!
        .then_with(|| is_react(a).cmp(&is_react(b)))
        // v1.1.3 Slot Health Scoring: strongly prefer healthy profiles over recently-failing/cooling-down ones!
        .then_with(|| health_penalty_tier(a, now).cmp(&health_penalty_tier(b, now)))
        .then_with(|| a.consecutive_failures.cmp(&b.consecutive_failures))
        // v4.0.0 Classic-First / React-Fallback & Speed Tiering: always route main tasks to fast Classic Angular
        // profiles before falling back to slower React/StyleX (`executeGraphqlStream`) slots.
        .then_with(|| slot_engine_speed_tier(a).cmp(&slot_engine_speed_tier(b)))
        .then_with(|| slot_ema_speed_band(a).cmp(&slot_ema_speed_band(b)))
        // v3.8.0 Soft Cushion Priority (`5h > 15%` AND `weekly > 30%`): prefer cushioned accounts first,
        // seamlessly falling back to cushion reserves when no Tier 0 account remains.
        .then_with(|| slot_quota_buffer_tier(a).cmp(&slot_quota_buffer_tier(b)))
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
    mode: LoadBalancingMode,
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
    let now = Utc::now();
    let has_exact_role = all.iter().any(|s| s.role == role);
    let mut candidates: Vec<&'a SlotRuntime> = all
        .into_iter()
        .filter(|s| !has_exact_role || s.role == role)
        .filter(|s| match s.state {
            SlotState::Idle | SlotState::Hibernated => true,
            // v3.9.0: Never re-wake an Offline profile that recently failed Wake timeout (inside 5m cooldown)
            // — immediately route to connected/healthy slots instead of burning 18s x N on dead profiles!
            SlotState::Offline => allow_offline && !slot_in_cooldown(s, now),
            _ => false,
        })
        .collect();

    match mode {
        LoadBalancingMode::DrainOneByOne | LoadBalancingMode::PriorityFirst => {
            candidates.sort_by(|a, b| sort_slot_drain_one_by_one(a, b));
        }
        LoadBalancingMode::StickySession | LoadBalancingMode::RoundRobin => {
            candidates.sort_by(|a, b| sort_slot_round_robin(a, b));
        }
    }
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
        last_completed_at: None,
        recent_turn_timestamps: Default::default(),
        ui_engine: None,
        ema_turn_sec: None,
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
            last_completed_at: None,
            recent_turn_timestamps: Default::default(),
            ui_engine: None,
            ema_turn_sec: None,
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

    #[test]
    fn drain_one_by_one_sticks_to_active_account_until_5pct_floor() {
        let now = Utc::now();
        let mut s_active = make_slot("profile_1", 42.0, 25);
        s_active.last_dispatched_at = Some(now);
        let s_fresh = make_slot("profile_2", 98.0, 0);
        let slots = [s_fresh.clone(), s_active.clone()];
        let picked = select_fair_slot(slots.iter(), "coder", LoadBalancingMode::DrainOneByOne, true).unwrap();
        assert_eq!(
            picked.slot_id, "profile_1",
            "DrainOneByOne must keep burning the active account (42%) instead of switching to 98%"
        );

        // Once active account drops to <= 5% (below 15% soft buffer), automatically roll over to fresh account!
        let mut s_depleted = make_slot("profile_1", 4.0, 60);
        s_depleted.last_dispatched_at = Some(now);
        let slots2 = [s_fresh, s_depleted];
        let picked2 = select_fair_slot(slots2.iter(), "coder", LoadBalancingMode::DrainOneByOne, true).unwrap();
        assert_eq!(
            picked2.slot_id, "profile_2",
            "DrainOneByOne must move to next account once active account drops below soft buffer"
        );
    }

    fn make_slot_with_weekly(id: &str, pct_5h: f64, pct_weekly: Option<f64>, dispatched: u64) -> SlotRuntime {
        let mut s = make_slot(id, pct_5h, dispatched);
        if let Some(ref mut q) = s.quota {
            q.weekly_remaining_percent = pct_weekly;
        }
        s
    }

    #[test]
    fn soft_buffer_priority_prefers_above_15h_and_30w_across_all_modes() {
        let now = Utc::now();
        // Low weekly (28% <= 30%) despite high 5h (90%) -> Tier 1
        let mut s_low_wk = make_slot_with_weekly("profile_low_wk", 90.0, Some(28.0), 0);
        s_low_wk.last_dispatched_at = Some(now);
        // Low 5h (14% <= 15%) despite high weekly (95%) -> Tier 2
        let mut s_low_5h = make_slot_with_weekly("profile_low_5h", 14.0, Some(95.0), 0);
        s_low_5h.last_dispatched_at = Some(now);
        // Safe cushion (5h=45% > 15% AND weekly=55% > 30%) -> Tier 0 (preferred!)
        let s_safe = make_slot_with_weekly("profile_safe", 45.0, Some(55.0), 5);

        let slots = [s_low_wk.clone(), s_low_5h.clone(), s_safe.clone()];
        let rr = select_fair_slot(slots.iter(), "coder", LoadBalancingMode::RoundRobin, true).unwrap();
        assert_eq!(rr.slot_id, "profile_safe", "RoundRobin/Sticky must prioritize Tier 0 (5h>15% & wk>30%)");

        let drain = select_fair_slot(slots.iter(), "coder", LoadBalancingMode::DrainOneByOne, true).unwrap();
        assert_eq!(drain.slot_id, "profile_safe", "DrainOneByOne must leave low-weekly/low-5h cushion when a Tier 0 account exists");
    }

    #[test]
    fn v400_classic_first_prefers_classic_over_react_and_keeps_react_as_fallback() {
        let mut s_react = make_slot("profile_2_react", 99.0, 0);
        s_react.ui_engine = Some("react".into());
        s_react.state = SlotState::Idle;

        let mut s_slow = make_slot("profile_slow", 98.0, 0);
        s_slow.ui_engine = Some("classic".into());
        s_slow.ema_turn_sec = Some(420.0);

        let mut s_classic = make_slot("profile_3_classic", 90.0, 3);
        s_classic.ui_engine = Some("classic".into());
        s_classic.ema_turn_sec = Some(45.0);
        s_classic.state = SlotState::Hibernated;

        let all = [s_react.clone(), s_slow.clone(), s_classic.clone()];
        let picked = select_fair_slot(all.iter(), "coder", LoadBalancingMode::RoundRobin, true).unwrap();
        assert_eq!(picked.slot_id, "profile_3_classic", "Fast Classic slot must beat higher-quota React/slow slots");

        // When only React slot is free, it still seamlessly serves as fallback!
        let only_react = [s_react];
        let fb = select_fair_slot(only_react.iter(), "coder", LoadBalancingMode::RoundRobin, true).unwrap();
        assert_eq!(fb.slot_id, "profile_2_react", "React slot must remain selectable as automatic fallback");
    }

    #[test]
    fn soft_buffer_never_blocks_when_all_accounts_below_cushion() {
        // Every account is below at least one cushion threshold — must still pick best available (never None!)
        let s_both_low = make_slot_with_weekly("profile_both_low", 10.0, Some(20.0), 0); // Tier 3
        let s_5h_low = make_slot_with_weekly("profile_5h_low", 12.0, Some(70.0), 0); // Tier 2
        let s_wk_low = make_slot_with_weekly("profile_wk_low", 60.0, Some(25.0), 0); // Tier 1
        let s_zero = make_slot_with_weekly("profile_zero", 0.0, Some(50.0), 0); // Exhausted

        let slots = [s_zero.clone(), s_both_low.clone(), s_5h_low.clone(), s_wk_low.clone()];
        let picked1 = select_fair_slot(slots.iter(), "coder", LoadBalancingMode::StickySession, true).unwrap();
        assert_eq!(picked1.slot_id, "profile_wk_low", "Tier 1 (5h>15%, wk<=30%) wins soft fallback over 5h<=15%");

        // Even if ONLY both-low (10% 5h / 20% wk) and 0% remain, must still pick the non-zero cushion!
        let slots2 = [s_zero, s_both_low];
        let picked2 = select_fair_slot(slots2.iter(), "coder", LoadBalancingMode::DrainOneByOne, true).unwrap();
        assert_eq!(picked2.slot_id, "profile_both_low", "Soft buffer must NEVER block when only cushion accounts remain");
    }

    #[test]
    fn connected_tier0_slot_beats_cold_offline_slot_in_round_robin() {
        let mut s_offline_98 = make_slot("profile_4", 98.0, 0);
        s_offline_98.state = SlotState::Offline;
        let mut s_hib_95 = make_slot("profile_2", 95.0, 1);
        s_hib_95.state = SlotState::Hibernated;

        let slots = [s_offline_98, s_hib_95];
        let picked = select_fair_slot(slots.iter(), "coder", LoadBalancingMode::StickySession, true).unwrap();
        assert_eq!(
            picked.slot_id, "profile_2",
            "Already-connected Hibernated Tier-0 slot (95%) must beat cold Offline slot (98%) to avoid launch stalls"
        );
    }

    #[test]
    fn v410_fast_ema_classic_beats_moderate_and_slow_classic_slots() {
        let mut s_mod = make_slot("profile_moderate", 98.0, 0);
        s_mod.ui_engine = Some("classic".into());
        s_mod.ema_turn_sec = Some(190.0); // band 2

        let mut s_unproven = make_slot("profile_unproven", 99.0, 0);
        s_unproven.ui_engine = Some("classic".into());
        s_unproven.ema_turn_sec = None; // band 1

        let mut s_fast = make_slot("profile_fast", 92.0, 5);
        s_fast.ui_engine = Some("classic".into());
        s_fast.ema_turn_sec = Some(22.0); // band 0

        let slots = [s_mod, s_unproven, s_fast];
        let picked = select_fair_slot(slots.iter(), "coder", LoadBalancingMode::StickySession, true).unwrap();
        assert_eq!(
            picked.slot_id, "profile_fast",
            "Proven fast Classic slot (<60s EMA) must beat unproven/moderate slots on Turn 1"
        );
    }
}
