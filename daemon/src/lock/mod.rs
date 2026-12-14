use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum LockError {
    #[error("invalid relative path '{0}': {1}")]
    InvalidPath(String, String),
    #[error("lock persistence I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("lock state serialization error: {0}")]
    Serde(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum LockMode {
    ReadOnly,
    WriteIntent,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FileLockEntry {
    pub readers: BTreeSet<String>,
    pub writer: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct LockSnapshot {
    entries: BTreeMap<String, FileLockEntry>,
}

/// Canonicalizes a target relative path and rejects traversal or reserved internal paths.
pub fn canonicalize_relative_path(raw: &str) -> Result<String, LockError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(LockError::InvalidPath(
            raw.into(),
            "path must not be empty".into(),
        ));
    }

    let normalized = trimmed.replace('\\', "/");
    if normalized.starts_with('/')
        || normalized.starts_with("//")
        || (normalized.len() >= 2 && normalized.as_bytes()[1] == b':')
    {
        return Err(LockError::InvalidPath(
            raw.into(),
            "absolute or drive-qualified paths are forbidden".into(),
        ));
    }

    let mut segments = Vec::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(LockError::InvalidPath(
                raw.into(),
                "parent directory traversal '..' is forbidden".into(),
            ));
        }
        segments.push(seg);
    }

    if segments.is_empty() {
        return Err(LockError::InvalidPath(
            raw.into(),
            "path resolves to repository root".into(),
        ));
    }

    if segments[0] == ".blindbox" || segments[0] == ".git" {
        return Err(LockError::InvalidPath(
            raw.into(),
            "cannot lock reserved internal directory".into(),
        ));
    }

    Ok(segments.join("/"))
}

#[derive(Debug, Clone)]
pub struct ResolvedTargetPath {
    pub lock_key: String,
    pub source_path: PathBuf,
    pub context_rel: String,
}

fn normalize_canonical_key(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let stripped = s.strip_prefix("//?/").unwrap_or(&s);
    #[cfg(windows)]
    {
        stripped.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        stripped.to_string()
    }
}

/// Resolves a relative or explicit absolute target path against a specific `workspace_root`
/// into an unambiguous canonical lock key so concurrent multi-repo sessions never collide.
pub fn resolve_workspace_target(
    workspace_root: &Path,
    raw: &str,
) -> Result<ResolvedTargetPath, LockError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(LockError::InvalidPath(
            raw.into(),
            "path must not be empty".into(),
        ));
    }

    let canon_ws = std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let norm = trimmed.replace('\\', "/");
    let is_abs = norm.starts_with('/')
        || norm.starts_with("//")
        || (norm.len() >= 2 && norm.as_bytes()[1] == b':');

    if !is_abs {
        let rel = canonicalize_relative_path(trimmed)?;
        let candidate = canon_ws.join(&rel);
        let canon_target = if candidate.exists() {
            let c = std::fs::canonicalize(&candidate)?;
            if !c.starts_with(&canon_ws) {
                return Err(LockError::InvalidPath(
                    raw.into(),
                    "resolved path escapes workspace root".into(),
                ));
            }
            c
        } else {
            candidate
        };
        return Ok(ResolvedTargetPath {
            lock_key: normalize_canonical_key(&canon_target),
            source_path: canon_target,
            context_rel: rel,
        });
    }

    // Explicit absolute path: reject '..' and reserved directories
    for seg in norm.split('/') {
        if seg == ".." {
            return Err(LockError::InvalidPath(
                raw.into(),
                "parent directory traversal '..' is forbidden".into(),
            ));
        }
        if seg == ".blindbox" || seg == ".git" {
            return Err(LockError::InvalidPath(
                raw.into(),
                "cannot lock reserved internal directory".into(),
            ));
        }
    }

    let abs_path = PathBuf::from(trimmed);
    let canon_target = if abs_path.exists() {
        std::fs::canonicalize(&abs_path)?
    } else {
        abs_path
    };
    let lock_key = normalize_canonical_key(&canon_target);
    let sanitized_rel = format!(
        "_abs/{}",
        lock_key.replace(':', "").trim_start_matches('/')
    );
    Ok(ResolvedTargetPath {
        lock_key,
        source_path: canon_target,
        context_rel: sanitized_rel,
    })
}

pub struct FileLockManager {
    state_path: Option<PathBuf>,
    entries: Mutex<BTreeMap<String, FileLockEntry>>,
}

impl FileLockManager {
    pub fn in_memory() -> Self {
        Self {
            state_path: None,
            entries: Mutex::new(BTreeMap::new()),
        }
    }

    pub fn with_persistence(state_path: impl AsRef<Path>) -> Result<Self, LockError> {
        let path = state_path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let entries = if path.exists() {
            let content = std::fs::read_to_string(&path)?;
            if content.trim().is_empty() {
                BTreeMap::new()
            } else {
                let snap: LockSnapshot = serde_json::from_str(&content)?;
                snap.entries
            }
        } else {
            BTreeMap::new()
        };
        Ok(Self {
            state_path: Some(path),
            entries: Mutex::new(entries),
        })
    }

    /// Atomically acquires locks for all requested files (lexicographically ordered).
    /// Returns `Ok(true)` if all locks were granted, `Ok(false)` if any file conflicts.
    pub fn try_acquire(
        &self,
        job_id: &str,
        read_only: &[String],
        write_intent: &[String],
    ) -> Result<bool, LockError> {
        let mut read_keys = Vec::with_capacity(read_only.len());
        for raw in read_only {
            read_keys.push(canonicalize_relative_path(raw)?);
        }
        let mut write_keys = Vec::with_capacity(write_intent.len());
        for raw in write_intent {
            write_keys.push(canonicalize_relative_path(raw)?);
        }
        self.try_acquire_keys(job_id, &read_keys, &write_keys)
    }

    pub fn try_acquire_keys(
        &self,
        job_id: &str,
        read_keys: &[String],
        write_keys: &[String],
    ) -> Result<bool, LockError> {
        let mut required: BTreeMap<String, LockMode> = BTreeMap::new();
        for key in read_keys {
            required.entry(key.clone()).or_insert(LockMode::ReadOnly);
        }
        for key in write_keys {
            required.insert(key.clone(), LockMode::WriteIntent);
        }

        let mut guard = self.entries.lock().expect("lock manager mutex poisoned");

        // Phase 1: check all paths in sorted order before mutating anything (all-or-nothing)
        for (path, mode) in &required {
            if let Some(entry) = guard.get(path) {
                match mode {
                    LockMode::ReadOnly => {
                        if let Some(writer) = &entry.writer {
                            if writer != job_id {
                                return Ok(false);
                            }
                        }
                    }
                    LockMode::WriteIntent => {
                        if let Some(writer) = &entry.writer {
                            if writer != job_id {
                                return Ok(false);
                            }
                        }
                        if entry.readers.iter().any(|r| r != job_id) {
                            return Ok(false);
                        }
                    }
                }
            }
        }

        // Phase 2: commit all locks
        for (path, mode) in required {
            let entry = guard.entry(path).or_default();
            match mode {
                LockMode::ReadOnly => {
                    if entry.writer.as_deref() != Some(job_id) {
                        entry.readers.insert(job_id.to_string());
                    }
                }
                LockMode::WriteIntent => {
                    entry.readers.remove(job_id);
                    entry.writer = Some(job_id.to_string());
                }
            }
        }

        self.persist_locked(&guard)?;
        Ok(true)
    }

    pub fn release_job(&self, job_id: &str) -> Result<Vec<String>, LockError> {
        self.release_jobs(&[job_id.to_string()])
    }

    pub fn release_jobs(&self, job_ids: &[String]) -> Result<Vec<String>, LockError> {
        let targets: BTreeSet<&str> = job_ids.iter().map(String::as_str).collect();
        let mut guard = self.entries.lock().expect("lock manager mutex poisoned");
        let mut released_paths = Vec::new();

        for (path, entry) in guard.iter_mut() {
            let mut changed = false;
            for jid in &targets {
                if entry.readers.remove(*jid) {
                    changed = true;
                }
                if entry.writer.as_deref() == Some(*jid) {
                    entry.writer = None;
                    changed = true;
                }
            }
            if changed {
                released_paths.push(path.clone());
            }
        }

        guard.retain(|_, entry| entry.writer.is_some() || !entry.readers.is_empty());
        self.persist_locked(&guard)?;
        Ok(released_paths)
    }

    pub fn has_locks(&self, job_id: &str) -> bool {
        let guard = self.entries.lock().expect("lock manager mutex poisoned");
        guard
            .values()
            .any(|e| e.writer.as_deref() == Some(job_id) || e.readers.contains(job_id))
    }

    pub fn snapshot(&self) -> BTreeMap<String, FileLockEntry> {
        self.entries
            .lock()
            .expect("lock manager mutex poisoned")
            .clone()
    }

    fn persist_locked(&self, entries: &BTreeMap<String, FileLockEntry>) -> Result<(), LockError> {
        let Some(path) = &self.state_path else {
            return Ok(());
        };
        let snap = LockSnapshot {
            entries: entries.clone(),
        };
        let bytes = serde_json::to_vec_pretty(&snap)?;
        let tmp_path = path.with_extension("json.tmp");
        std::fs::write(&tmp_path, bytes)?;
        std::fs::rename(&tmp_path, path)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalize_rejects_traversal_and_absolute() {
        assert_eq!(
            canonicalize_relative_path(r".\src\core\schema.ts").unwrap(),
            "src/core/schema.ts"
        );
        assert!(canonicalize_relative_path("../secret.txt").is_err());
        assert!(canonicalize_relative_path("/etc/passwd").is_err());
        assert!(canonicalize_relative_path("C:\\Windows\\System32").is_err());
        assert!(canonicalize_relative_path(".blindbox/jobs/x").is_err());
    }

    #[test]
    fn atomic_lock_matrix_enforces_rw_rules() {
        let mgr = FileLockManager::in_memory();
        // Concurrent readers allowed
        assert!(mgr.try_acquire("j1", &["src/a.rs".into()], &[]).unwrap());
        assert!(mgr.try_acquire("j2", &["src/a.rs".into()], &[]).unwrap());
        // Writer blocked while readers hold lock
        assert!(!mgr.try_acquire("j3", &[], &["src/a.rs".into()]).unwrap());
        // Multi-file atomic: j4 wants b.rs (free) + a.rs (read-locked) as write_intent -> must NOT lock b.rs
        assert!(!mgr
            .try_acquire("j4", &[], &["src/b.rs".into(), "src/a.rs".into()])
            .unwrap());
        assert!(!mgr.has_locks("j4"));
        assert!(mgr.try_acquire("j5", &[], &["src/b.rs".into()]).unwrap());

        mgr.release_jobs(&["j1".into(), "j2".into()]).unwrap();
        assert!(mgr.try_acquire("j3", &[], &["src/a.rs".into()]).unwrap());
        // Reader blocked while writer holds lock
        assert!(!mgr.try_acquire("j6", &["src/a.rs".into()], &[]).unwrap());
    }
}
