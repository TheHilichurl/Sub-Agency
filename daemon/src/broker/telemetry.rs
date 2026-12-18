use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, VecDeque};
use std::path::Path;

pub const MAX_PERF_TRACES: usize = 100;
pub const MAX_EXT_CONSOLE_PER_SLOT: usize = 200;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct JobPerfTrace {
    pub job_id: String,
    pub slot_id: Option<String>,
    pub provider: Option<String>,
    pub created_at: Option<DateTime<Utc>>,
    pub queue_wait_ms: Option<u64>,
    pub native_dispatch_ms: Option<u64>,
    pub worker_ttft_ms: Option<u64>,
    pub worker_total_ms: Option<u64>,
    pub crud_apply_ms: Option<u64>,
    pub verify_cmd_ms: Option<u64>,
    pub ocr_infer_ms: Option<u64>,
}

#[derive(Debug, Clone, Default)]
pub struct PerfTracker {
    traces: VecDeque<JobPerfTrace>,
}

impl PerfTracker {
    pub fn record(&mut self, trace: JobPerfTrace) {
        if let Some(existing) = self.traces.iter_mut().find(|t| t.job_id == trace.job_id) {
            if trace.slot_id.is_some() {
                existing.slot_id = trace.slot_id;
            }
            if trace.provider.is_some() {
                existing.provider = trace.provider;
            }
            if trace.queue_wait_ms.is_some() {
                existing.queue_wait_ms = trace.queue_wait_ms;
            }
            if trace.native_dispatch_ms.is_some() {
                existing.native_dispatch_ms = trace.native_dispatch_ms;
            }
            if trace.worker_ttft_ms.is_some() {
                existing.worker_ttft_ms = trace.worker_ttft_ms;
            }
            if trace.worker_total_ms.is_some() {
                existing.worker_total_ms = trace.worker_total_ms;
            }
            if trace.crud_apply_ms.is_some() {
                existing.crud_apply_ms = trace.crud_apply_ms;
            }
            if trace.verify_cmd_ms.is_some() {
                existing.verify_cmd_ms = trace.verify_cmd_ms;
            }
            if trace.ocr_infer_ms.is_some() {
                existing.ocr_infer_ms = trace.ocr_infer_ms;
            }
            return;
        }
        self.traces.push_back(trace);
        while self.traces.len() > MAX_PERF_TRACES {
            self.traces.pop_front();
        }
    }

    pub fn summary(&self, job_id: Option<&str>, last_n: usize) -> serde_json::Value {
        if let Some(jid) = job_id.map(str::trim).filter(|s| !s.is_empty()) {
            let found = self.traces.iter().find(|t| t.job_id == jid);
            return serde_json::json!({
                "job_id": jid,
                "trace": found,
            });
        }
        let n = last_n.clamp(1, MAX_PERF_TRACES);
        let slice: Vec<&JobPerfTrace> = self.traces.iter().rev().take(n).collect();
        let pct = |vals: &mut Vec<u64>, p: f64| -> Option<u64> {
            if vals.is_empty() {
                return None;
            }
            vals.sort_unstable();
            let idx = ((vals.len() as f64 - 1.0) * p).round() as usize;
            vals.get(idx.min(vals.len() - 1)).copied()
        };
        let mut q: Vec<u64> = slice.iter().filter_map(|t| t.queue_wait_ms).collect();
        let mut ttft: Vec<u64> = slice.iter().filter_map(|t| t.worker_ttft_ms).collect();
        let mut tot: Vec<u64> = slice.iter().filter_map(|t| t.worker_total_ms).collect();
        let mut crud: Vec<u64> = slice.iter().filter_map(|t| t.crud_apply_ms).collect();
        let mut ver: Vec<u64> = slice.iter().filter_map(|t| t.verify_cmd_ms).collect();
        let mut ocr: Vec<u64> = slice.iter().filter_map(|t| t.ocr_infer_ms).collect();
        serde_json::json!({
            "count": slice.len(),
            "max_ring_size": MAX_PERF_TRACES,
            "stats": {
                "queue_wait_ms": { "p50": pct(&mut q, 0.5), "p95": pct(&mut q, 0.95) },
                "worker_ttft_ms": { "p50": pct(&mut ttft, 0.5), "p95": pct(&mut ttft, 0.95) },
                "worker_total_ms": { "p50": pct(&mut tot, 0.5), "p95": pct(&mut tot, 0.95) },
                "crud_apply_ms": { "p50": pct(&mut crud, 0.5), "p95": pct(&mut crud, 0.95) },
                "verify_cmd_ms": { "p50": pct(&mut ver, 0.5), "p95": pct(&mut ver, 0.95) },
                "ocr_infer_ms": { "p50": pct(&mut ocr, 0.5), "p95": pct(&mut ocr, 0.95) },
            },
            "recent": slice,
        })
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProviderUsageEntry {
    pub slot_id: String,
    pub provider_id: String,
    pub day_utc: String,
    pub requests_today: u32,
    pub est_input_tokens_today: u64,
    pub est_output_tokens_today: u64,
    #[serde(default)]
    pub request_timestamps_unix: Vec<i64>,
    pub last_request_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UsageLedger {
    pub entries: BTreeMap<String, ProviderUsageEntry>,
}

impl UsageLedger {
    pub fn load(path: &Path) -> Self {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, path: &Path) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(bytes) = serde_json::to_vec_pretty(self) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, bytes).is_ok() {
                let _ = std::fs::rename(tmp, path);
            }
        }
    }

    pub fn record_request(
        &mut self,
        slot_id: &str,
        provider_id: &str,
        est_input_tokens: u64,
        est_output_tokens: u64,
        now: DateTime<Utc>,
    ) -> (u32, u32, u64, u64) {
        let day = now.format("%Y-%m-%d").to_string();
        let pid = provider_id.trim().to_ascii_lowercase();
        let key = format!("{slot_id}::{pid}");
        let entry = self
            .entries
            .entry(key)
            .or_insert_with(|| ProviderUsageEntry {
                slot_id: slot_id.to_string(),
                provider_id: pid.clone(),
                day_utc: day.clone(),
                ..Default::default()
            });
        if entry.day_utc != day {
            entry.day_utc = day;
            entry.requests_today = 0;
            entry.est_input_tokens_today = 0;
            entry.est_output_tokens_today = 0;
        }
        let now_unix = now.timestamp();
        let one_hour_ago = now_unix - 3600;
        entry
            .request_timestamps_unix
            .retain(|ts| *ts >= one_hour_ago);
        entry.request_timestamps_unix.push(now_unix);
        entry.requests_today = entry.requests_today.saturating_add(1);
        entry.est_input_tokens_today = entry.est_input_tokens_today.saturating_add(est_input_tokens);
        entry.est_output_tokens_today = entry
            .est_output_tokens_today
            .saturating_add(est_output_tokens);
        entry.last_request_at = Some(now);
        (
            entry.request_timestamps_unix.len() as u32,
            entry.requests_today,
            entry.est_input_tokens_today,
            entry.est_output_tokens_today,
        )
    }

    pub fn stats_for(&self, slot_id: &str, provider_id: &str, now: DateTime<Utc>) -> (u32, u32, u64, u64) {
        let day = now.format("%Y-%m-%d").to_string();
        let pid = provider_id.trim().to_ascii_lowercase();
        let key = format!("{slot_id}::{pid}");
        let Some(entry) = self.entries.get(&key) else {
            return (0, 0, 0, 0);
        };
        let one_hour_ago = now.timestamp() - 3600;
        let last_1h = entry
            .request_timestamps_unix
            .iter()
            .filter(|ts| **ts >= one_hour_ago)
            .count() as u32;
        if entry.day_utc != day {
            (last_1h, 0, 0, 0)
        } else {
            (
                last_1h,
                entry.requests_today,
                entry.est_input_tokens_today,
                entry.est_output_tokens_today,
            )
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtConsoleEntry {
    pub ts: DateTime<Utc>,
    pub level: String,
    pub source: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ExtSlotTelemetry {
    pub console: VecDeque<ExtConsoleEntry>,
    pub current_domain: Option<String>,
    pub last_ping_ms: Option<u64>,
    pub last_dom_probe: Option<serde_json::Value>,
    pub updated_at: Option<DateTime<Utc>>,
}

impl ExtSlotTelemetry {
    pub fn push_console(&mut self, level: &str, source: &str, message: &str) {
        let clipped: String = message.chars().take(480).collect();
        self.console.push_back(ExtConsoleEntry {
            ts: Utc::now(),
            level: level.to_ascii_lowercase(),
            source: source.to_string(),
            message: clipped,
        });
        while self.console.len() > MAX_EXT_CONSOLE_PER_SLOT {
            self.console.pop_front();
        }
        self.updated_at = Some(Utc::now());
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LastVerifyRecord {
    pub cmd: String,
    pub exit_code: i32,
    pub ok: bool,
    pub duration_ms: u64,
    pub ts: DateTime<Utc>,
    pub workspace_root: String,
    pub output_excerpt: String,
}

pub fn sanitize_session_key(session_key: &str) -> String {
    session_key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub fn save_json_atomic<T: Serialize>(path: &Path, value: &T) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(bytes) = serde_json::to_vec_pretty(value) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, bytes).is_ok() {
            let _ = std::fs::rename(tmp, path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_ledger_tracks_hourly_and_daily_rollover() {
        let mut ledger = UsageLedger::default();
        let now = Utc::now();
        let (h1, d1, ti1, to1) = ledger.record_request("slot_1", "deepseek", 400, 120, now);
        assert_eq!((h1, d1, ti1, to1), (1, 1, 400, 120));
        let (h2, d2, ti2, to2) = ledger.record_request("slot_1", "deepseek", 250, 80, now);
        assert_eq!((h2, d2, ti2, to2), (2, 2, 650, 200));
        let (lh, ld, lti, lto) = ledger.stats_for("slot_1", "deepseek", now);
        assert_eq!((lh, ld, lti, lto), (2, 2, 650, 200));
        let later = now + chrono::Duration::hours(2);
        let (ah, _ad, _, _) = ledger.stats_for("slot_1", "deepseek", later);
        assert_eq!(ah, 0);
    }

    #[test]
    fn perf_tracker_ring_caps_and_computes_percentiles() {
        let mut tracker = PerfTracker::default();
        for i in 0..120u64 {
            tracker.record(JobPerfTrace {
                job_id: format!("job_{i}"),
                worker_total_ms: Some((i + 1) * 10),
                ..Default::default()
            });
        }
        let s = tracker.summary(None, 50);
        assert_eq!(s["count"], 50);
        assert!(s["stats"]["worker_total_ms"]["p50"].as_u64().unwrap() > 0);
        assert!(s["stats"]["worker_total_ms"]["p95"].as_u64().unwrap() >= s["stats"]["worker_total_ms"]["p50"].as_u64().unwrap());
    }
}
