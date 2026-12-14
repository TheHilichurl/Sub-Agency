use crate::blindbox::{BlindboxError, BlindboxPackager};
use crate::broker::models::Envelope;
use crate::config::ConfigManager;
use crate::lock::FileLockManager;
use chrono::{DateTime, Utc};
use std::sync::Arc;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct GcStats {
    pub scanned: usize,
    pub deleted: usize,
    pub skipped_locked: usize,
    pub skipped_active: usize,
    pub skipped_fresh: usize,
}

pub struct BlindboxGc;

impl BlindboxGc {
    pub fn run_once(
        packager: &BlindboxPackager,
        locks: &FileLockManager,
        ttl_hours: u64,
        now: DateTime<Utc>,
    ) -> Result<GcStats, BlindboxError> {
        let mut stats = GcStats::default();
        let root = packager.jobs_root();
        if !root.exists() {
            return Ok(stats);
        }

        let ttl_secs = (ttl_hours as i64) * 3600;
        for entry in std::fs::read_dir(root)? {
            let entry = entry?;
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            stats.scanned += 1;

            let manifest_path = path.join("manifest.json");
            if !manifest_path.exists() {
                continue;
            }
            let manifest_bytes = match std::fs::read(&manifest_path) {
                Ok(b) => b,
                Err(_) => continue,
            };
            let env: Envelope = match serde_json::from_slice(&manifest_bytes) {
                Ok(e) => e,
                Err(_) => continue,
            };

            if !env.status.is_terminal() {
                stats.skipped_active += 1;
                continue;
            }
            if locks.has_locks(&env.job_id) {
                stats.skipped_locked += 1;
                continue;
            }
            let age_secs = (now - env.updated_at).num_seconds();
            if age_secs < ttl_secs {
                stats.skipped_fresh += 1;
                continue;
            }

            std::fs::remove_dir_all(&path)?;
            stats.deleted += 1;
        }

        Ok(stats)
    }

    pub fn spawn_gc_task(
        packager: Arc<BlindboxPackager>,
        locks: Arc<FileLockManager>,
        config: Arc<ConfigManager>,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            loop {
                let interval_sec = config.get().system.gc_interval_sec.max(5);
                tokio::time::sleep(tokio::time::Duration::from_secs(interval_sec)).await;
                let ttl_hours = config.get().system.blindbox_ttl_hours;
                if let Err(err) = Self::run_once(&packager, &locks, ttl_hours, Utc::now()) {
                    tracing::warn!(error = %err, "blindbox TTL GC run failed");
                }
            }
        })
    }
}
