use crate::blindbox::compute_sha256_file;
use crate::config::{ConfigManager, StorageMode};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("storage I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("drive sync directory is not configured")]
    DriveDirNotConfigured,
    #[error("drive sync timed out waiting for file stability: {0}")]
    SyncTimeout(String),
    #[error("checksum mismatch during storage preparation: {0}")]
    ChecksumMismatch(String),
}

#[derive(Debug, Clone, Default)]
pub struct PreparedStorageContext {
    pub drive_folder_id: Option<String>,
    pub drive_refs: Vec<String>,
    pub local_context_files: Vec<String>,
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait StorageBridge: Send + Sync {
    fn prepare_job_context<'a>(
        &'a self,
        job_id: &'a str,
        local_context_dir: &'a Path,
    ) -> BoxFuture<'a, Result<PreparedStorageContext, StorageError>>;

    fn cleanup_job_context<'a>(
        &'a self,
        job_id: &'a str,
    ) -> BoxFuture<'a, Result<(), StorageError>>;
}

pub struct LocalDirectBridge;

impl StorageBridge for LocalDirectBridge {
    fn prepare_job_context<'a>(
        &'a self,
        _job_id: &'a str,
        local_context_dir: &'a Path,
    ) -> BoxFuture<'a, Result<PreparedStorageContext, StorageError>> {
        let dir = local_context_dir.to_path_buf();
        Box::pin(async move {
            let mut files = Vec::new();
            collect_files(&dir, &dir, &mut files)?;
            files.sort();
            Ok(PreparedStorageContext {
                drive_folder_id: None,
                drive_refs: Vec::new(),
                local_context_files: files,
            })
        })
    }

    fn cleanup_job_context<'a>(
        &'a self,
        _job_id: &'a str,
    ) -> BoxFuture<'a, Result<(), StorageError>> {
        Box::pin(async { Ok(()) })
    }
}

pub struct DriveSyncBridge;

impl DriveSyncBridge {
    pub async fn prepare(
        job_id: &str,
        local_context_dir: &Path,
        drive_sync_dir: &Path,
        stability_ms: u64,
        timeout_sec: u64,
    ) -> Result<PreparedStorageContext, StorageError> {
        let mut files = Vec::new();
        collect_files(local_context_dir, local_context_dir, &mut files)?;
        files.sort();

        let drive_folder_id = format!("blindbox_jobs/{job_id}");
        let dest_root = drive_sync_dir.join("blindbox_jobs").join(job_id);
        std::fs::create_dir_all(&dest_root)?;

        let mut expected_hashes = Vec::with_capacity(files.len());
        let mut drive_refs = Vec::with_capacity(files.len());

        for rel in &files {
            let src = local_context_dir.join(rel);
            let dst = dest_root.join(rel);
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let src_hash = compute_sha256_file(&src)
                .map_err(|e| StorageError::Io(std::io::Error::other(e.to_string())))?;

            let needs_copy = if dst.exists() {
                compute_sha256_file(&dst)
                    .map(|h| h != src_hash)
                    .unwrap_or(true)
            } else {
                true
            };
            if needs_copy {
                std::fs::copy(&src, &dst)?;
            }
            expected_hashes.push((rel.clone(), dst.clone(), src_hash));
            drive_refs.push(dst.to_string_lossy().to_string());
        }

        // Sync barrier: verify no temp siblings, matching SHA-256, exclusive OS handle unlocked,
        // and unchanged (size, mtime) for stability_ms.
        let timeout = Duration::from_secs(timeout_sec.max(1));
        let stability = Duration::from_millis(stability_ms);
        let started = Instant::now();
        let mut stable_since: Option<Instant> = None;
        let mut last_snapshot: Option<Vec<(u64, Option<SystemTime>)>> = None;

        loop {
            if started.elapsed() > timeout {
                return Err(StorageError::SyncTimeout(drive_folder_id));
            }

            let mut all_ready = true;
            if has_temp_sibling_files(&dest_root)? {
                all_ready = false;
            }

            let mut current_snapshot = Vec::with_capacity(expected_hashes.len());
            if all_ready {
                for (_rel, dst, expected_sha) in &expected_hashes {
                    if !dst.is_file() {
                        all_ready = false;
                        break;
                    }
                    if !can_open_exclusive(dst) {
                        all_ready = false;
                        break;
                    }
                    let meta = match std::fs::metadata(dst) {
                        Ok(m) => m,
                        Err(_) => {
                            all_ready = false;
                            break;
                        }
                    };
                    let actual_sha = match compute_sha256_file(dst) {
                        Ok(s) => s,
                        Err(_) => {
                            all_ready = false;
                            break;
                        }
                    };
                    if &actual_sha != expected_sha {
                        all_ready = false;
                        break;
                    }
                    current_snapshot.push((meta.len(), meta.modified().ok()));
                }
            }

            if all_ready {
                if last_snapshot.as_ref() == Some(&current_snapshot) {
                    let since = stable_since.get_or_insert_with(Instant::now);
                    if since.elapsed() >= stability {
                        return Ok(PreparedStorageContext {
                            drive_folder_id: Some(drive_folder_id),
                            drive_refs,
                            local_context_files: files,
                        });
                    }
                } else {
                    last_snapshot = Some(current_snapshot);
                    stable_since = Some(Instant::now());
                }
            } else {
                last_snapshot = None;
                stable_since = None;
            }

            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }

    pub fn cleanup(job_id: &str, drive_sync_dir: &Path) -> Result<(), StorageError> {
        let dest_root = drive_sync_dir.join("blindbox_jobs").join(job_id);
        if dest_root.exists() {
            std::fs::remove_dir_all(dest_root)?;
        }
        Ok(())
    }
}

pub struct StorageRouter {
    config: Arc<ConfigManager>,
    local: LocalDirectBridge,
}

impl StorageRouter {
    pub fn new(config: Arc<ConfigManager>) -> Self {
        Self {
            config,
            local: LocalDirectBridge,
        }
    }

    pub fn current_mode(&self) -> StorageMode {
        self.config.get().system.storage_mode
    }
}

impl StorageBridge for StorageRouter {
    fn prepare_job_context<'a>(
        &'a self,
        job_id: &'a str,
        local_context_dir: &'a Path,
    ) -> BoxFuture<'a, Result<PreparedStorageContext, StorageError>> {
        let sys = self.config.get().system;
        match sys.storage_mode {
            StorageMode::LocalDirect => self.local.prepare_job_context(job_id, local_context_dir),
            StorageMode::DriveSyncBridge => {
                let job_id = job_id.to_string();
                let dir = local_context_dir.to_path_buf();
                Box::pin(async move {
                    if sys.drive_sync_dir.trim().is_empty() {
                        return Err(StorageError::DriveDirNotConfigured);
                    }
                    DriveSyncBridge::prepare(
                        &job_id,
                        &dir,
                        Path::new(sys.drive_sync_dir.trim()),
                        sys.drive_sync_stability_ms,
                        sys.drive_sync_timeout_sec,
                    )
                    .await
                })
            }
        }
    }

    fn cleanup_job_context<'a>(
        &'a self,
        job_id: &'a str,
    ) -> BoxFuture<'a, Result<(), StorageError>> {
        let sys = self.config.get().system;
        let job_id = job_id.to_string();
        Box::pin(async move {
            if !sys.drive_sync_dir.trim().is_empty() {
                DriveSyncBridge::cleanup(&job_id, Path::new(sys.drive_sync_dir.trim()))?;
            }
            Ok(())
        })
    }
}

fn collect_files(root: &Path, current: &Path, out: &mut Vec<String>) -> std::io::Result<()> {
    if !current.exists() {
        return Ok(());
    }
    for entry in std::fs::read_dir(current)? {
        let entry = entry?;
        let p: PathBuf = entry.path();
        if p.is_dir() {
            collect_files(root, &p, out)?;
        } else if p.is_file() {
            if let Ok(rel) = p.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    Ok(())
}

fn has_temp_sibling_files(dir: &Path) -> std::io::Result<bool> {
    if !dir.exists() {
        return Ok(false);
    }
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let p = entry.path();
        if p.is_dir() {
            if has_temp_sibling_files(&p)? {
                return Ok(true);
            }
        } else if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
            let lower = name.to_ascii_lowercase();
            if lower.ends_with(".tmp")
                || lower.ends_with(".part")
                || lower.ends_with(".crdownload")
                || lower.starts_with('~')
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn can_open_exclusive(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(path)
            .is_ok()
    }
    #[cfg(not(windows))]
    {
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .is_ok()
    }
}
