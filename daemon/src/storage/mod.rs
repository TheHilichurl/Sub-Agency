use crate::config::{ConfigManager, StorageMode};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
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
        let mode = self.current_mode();
        match mode {
            StorageMode::LocalDirect => self.local.prepare_job_context(job_id, local_context_dir),
            StorageMode::DriveSyncBridge => {
                // Full DriveSyncBridge implemented in Phase 5; until then validate config cleanly.
                let dir = self.config.get().system.drive_sync_dir;
                if dir.trim().is_empty() {
                    Box::pin(async { Err(StorageError::DriveDirNotConfigured) })
                } else {
                    self.local.prepare_job_context(job_id, local_context_dir)
                }
            }
        }
    }

    fn cleanup_job_context<'a>(
        &'a self,
        job_id: &'a str,
    ) -> BoxFuture<'a, Result<(), StorageError>> {
        self.local.cleanup_job_context(job_id)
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
