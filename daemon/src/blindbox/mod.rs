pub mod gc;

use crate::broker::models::{Envelope, TargetFiles};
use crate::lock::resolve_workspace_target;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum BlindboxError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("lock/path error: {0}")]
    Path(String),
    #[error("source file missing in workspace: {0}")]
    MissingSourceFile(String),
    #[error("output already written for job {0} (write-once invariant)")]
    OutputAlreadyExists(String),
    #[error("SHA-256 mismatch for job {job_id}: expected {expected}, actual {actual}")]
    ChecksumMismatch {
        job_id: String,
        expected: String,
        actual: String,
    },
    #[error("output missing for job {0}")]
    OutputMissing(String),
}

#[derive(Debug, Clone)]
pub struct OutputWriteResult {
    pub checksum_sha256: String,
    pub artifact_bytes: u64,
    pub output_path: PathBuf,
    pub summary_path: PathBuf,
}

#[derive(Debug, Clone)]
pub struct SummaryRead {
    pub summary: String,
    pub checksum_sha256: String,
    pub artifact_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct BlindboxPackager {
    workspace_root: PathBuf,
    jobs_root: PathBuf,
}

impl BlindboxPackager {
    pub fn new(workspace_root: impl AsRef<Path>) -> Result<Self, BlindboxError> {
        let workspace_root = std::fs::canonicalize(workspace_root.as_ref())?;
        let jobs_root = workspace_root.join(".blindbox").join("jobs");
        std::fs::create_dir_all(&jobs_root)?;
        Ok(Self {
            workspace_root,
            jobs_root,
        })
    }

    pub fn with_jobs_root(
        default_workspace: impl AsRef<Path>,
        jobs_root: impl AsRef<Path>,
    ) -> Result<Self, BlindboxError> {
        let workspace_root = std::fs::canonicalize(default_workspace.as_ref())
            .unwrap_or_else(|_| default_workspace.as_ref().to_path_buf());
        std::fs::create_dir_all(jobs_root.as_ref())?;
        let jobs_root = std::fs::canonicalize(jobs_root.as_ref())?;
        Ok(Self {
            workspace_root,
            jobs_root,
        })
    }

    pub fn workspace_root(&self) -> &Path {
        &self.workspace_root
    }

    pub fn jobs_root(&self) -> &Path {
        &self.jobs_root
    }

    pub fn job_dir(&self, job_id: &str) -> PathBuf {
        self.jobs_root.join(job_id)
    }

    pub fn ensure_hidden_agent_workspace(workspace_root: &Path) -> Result<PathBuf, BlindboxError> {
        let aw_dir = workspace_root.join("agent-workspace");
        let jobs_dir = aw_dir.join("jobs");
        std::fs::create_dir_all(&jobs_dir)?;
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::Storage::FileSystem::{
                GetFileAttributesW, SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN,
                INVALID_FILE_ATTRIBUTES,
            };
            let wide: Vec<u16> = aw_dir
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            unsafe {
                let attrs = GetFileAttributesW(wide.as_ptr());
                if attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_HIDDEN) == 0 {
                    let _ = SetFileAttributesW(wide.as_ptr(), attrs | FILE_ATTRIBUTE_HIDDEN);
                }
            }
        }
        Ok(jobs_dir)
    }

    pub fn package_job(
        &self,
        envelope: &Envelope,
        instruction: &str,
        target_files: &TargetFiles,
    ) -> Result<PathBuf, BlindboxError> {
        self.package_job_in_workspace(&self.workspace_root, envelope, instruction, target_files)
    }

    pub fn package_job_in_workspace(
        &self,
        workspace_root: &Path,
        envelope: &Envelope,
        instruction: &str,
        target_files: &TargetFiles,
    ) -> Result<PathBuf, BlindboxError> {
        let job_dir = self.job_dir(&envelope.job_id);
        self.package_job_in_dir(workspace_root, &job_dir, envelope, instruction, target_files)
    }

    pub fn package_job_in_dir(
        &self,
        workspace_root: &Path,
        job_dir: &Path,
        envelope: &Envelope,
        instruction: &str,
        target_files: &TargetFiles,
    ) -> Result<PathBuf, BlindboxError> {
        let context_dir = job_dir.join("context");
        let output_dir = job_dir.join("output");
        std::fs::create_dir_all(&context_dir)?;
        std::fs::create_dir_all(&output_dir)?;

        let manifest_bytes = serde_json::to_vec_pretty(envelope)?;
        std::fs::write(job_dir.join("manifest.json"), manifest_bytes)?;
        std::fs::write(job_dir.join("instruction.md"), instruction.as_bytes())?;

        let mut unique_files: Vec<(PathBuf, String, bool)> = Vec::new();
        let mut seen_rel = BTreeSet::new();
        for raw in &target_files.read_only {
            let resolved = resolve_workspace_target(workspace_root, raw)
                .map_err(|e| BlindboxError::Path(e.to_string()))?;
            if seen_rel.insert(resolved.context_rel.clone()) {
                unique_files.push((resolved.source_path, resolved.context_rel, true));
            }
        }
        for raw in &target_files.write_intent {
            let trimmed = raw.trim();
            if trimmed.contains('*') || trimmed.contains('?') {
                // Glob scope pattern (e.g. "src/ui/**"): no concrete single file to snapshot
                continue;
            }
            let resolved = resolve_workspace_target(workspace_root, trimmed)
                .map_err(|e| BlindboxError::Path(e.to_string()))?;
            if seen_rel.insert(resolved.context_rel.clone()) {
                unique_files.push((resolved.source_path, resolved.context_rel, false));
            }
        }

        for (src, rel, required) in unique_files {
            if !src.is_file() {
                if required {
                    return Err(BlindboxError::MissingSourceFile(rel));
                }
                // write_intent target may be a new file to be created by CRUD
                continue;
            }
            let dst = context_dir.join(&rel);
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent)?;
            }
            const MAX_FULL_SNAPSHOT_TEXT_BYTES: u64 = 2 * 1024 * 1024; // 2 MB
            const LARGE_STRUCTURED_DATA_POINTER_BYTES: u64 = 256 * 1024; // 256 KB
            const SKELETON_COMPRESS_MIN_BYTES: u64 = 85 * 1024; // 85 KB (keeps <= 80 KB files 100% verbatim!)
            const SKELETON_COMPRESS_MAX_BYTES: u64 = 600 * 1024; // 600 KB
            let file_len = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
            let rel_low = rel.to_ascii_lowercase();
            let is_large_structured_data = file_len > LARGE_STRUCTURED_DATA_POINTER_BYTES
                && (rel_low.ends_with(".json") || rel_low.ends_with(".csv") || rel_low.ends_with(".log"));
            let is_large_code_for_skeleton = file_len > SKELETON_COMPRESS_MIN_BYTES
                && file_len <= SKELETON_COMPRESS_MAX_BYTES
                && !is_binary_media_ext(&rel)
                && !rel_low.contains(".min.")
                && !rel_low.ends_with(".json")
                && !rel_low.ends_with(".csv");
            if is_large_structured_data {
                let mb = file_len as f64 / (1024.0 * 1024.0);
                let ptr = format!(
                    "[INDEXED LARGE DATA FILE: '{rel}' ({mb:.2} MB, {file_len} bytes). Full top-level map is already pre-loaded in your prompt. Do NOT read sequentially — inspect targeted keys/modules directly via <query_data path=\"{rel}\" mode=\"json_search\" query=\"...\" /> or a single concise <run_script lang=\"node\">.]\n"
                );
                std::fs::write(&dst, ptr.as_bytes())?;
            } else if is_large_code_for_skeleton {
                if let Some(skel) = crate::crud::build_code_skeleton(&src, &rel, 16 * 1024) {
                    std::fs::write(&dst, skel.as_bytes())?;
                } else {
                    std::fs::copy(&src, &dst)?;
                }
            } else if file_len > MAX_FULL_SNAPSHOT_TEXT_BYTES && !is_binary_media_ext(&rel) {
                if let Ok(preview) = read_smart_text_preview(&src, &rel, file_len, 32 * 1024, 8 * 1024) {
                    std::fs::write(&dst, preview.as_bytes())?;
                } else {
                    std::fs::copy(&src, &dst)?;
                }
            } else {
                std::fs::copy(&src, &dst)?;
            }
        }

        Ok(job_dir.to_path_buf())
    }

    pub fn update_manifest(&self, envelope: &Envelope) -> Result<(), BlindboxError> {
        self.update_manifest_in_dir(&self.job_dir(&envelope.job_id), envelope)
    }

    pub fn update_manifest_in_dir(
        &self,
        job_dir: &Path,
        envelope: &Envelope,
    ) -> Result<(), BlindboxError> {
        if job_dir.exists() {
            let manifest_bytes = serde_json::to_vec_pretty(envelope)?;
            let tmp = job_dir.join("manifest.json.tmp");
            std::fs::write(&tmp, manifest_bytes)?;
            std::fs::rename(tmp, job_dir.join("manifest.json"))?;
        }
        Ok(())
    }

    pub fn write_output_once(
        &self,
        job_id: &str,
        artifact: &[u8],
        summary: &str,
        expected_sha256: Option<&str>,
    ) -> Result<OutputWriteResult, BlindboxError> {
        self.write_output_once_in_dir(
            &self.job_dir(job_id),
            job_id,
            artifact,
            summary,
            expected_sha256,
        )
    }

    pub fn write_output_once_in_dir(
        &self,
        job_dir: &Path,
        job_id: &str,
        artifact: &[u8],
        summary: &str,
        expected_sha256: Option<&str>,
    ) -> Result<OutputWriteResult, BlindboxError> {
        let output_dir = job_dir.join("output");
        std::fs::create_dir_all(&output_dir)?;

        let output_path = output_dir.join("artifact.md");
        let summary_path = output_dir.join("summary.txt");

        if output_path.exists() {
            return Err(BlindboxError::OutputAlreadyExists(job_id.to_string()));
        }

        let actual_sha = compute_sha256_bytes(artifact);
        if let Some(expected) = expected_sha256 {
            if !expected.eq_ignore_ascii_case(&actual_sha) {
                return Err(BlindboxError::ChecksumMismatch {
                    job_id: job_id.to_string(),
                    expected: expected.to_string(),
                    actual: actual_sha,
                });
            }
        }

        let tmp_out = output_dir.join("artifact.md.tmp");
        let tmp_sum = output_dir.join("summary.txt.tmp");
        std::fs::write(&tmp_out, artifact)?;
        std::fs::write(&tmp_sum, summary.as_bytes())?;
        std::fs::rename(tmp_out, &output_path)?;
        std::fs::rename(tmp_sum, &summary_path)?;

        Ok(OutputWriteResult {
            checksum_sha256: actual_sha,
            artifact_bytes: artifact.len() as u64,
            output_path,
            summary_path,
        })
    }

    pub fn read_summary(&self, job_id: &str) -> Result<SummaryRead, BlindboxError> {
        self.read_summary_in_dir(&self.job_dir(job_id), job_id)
    }

    pub fn read_summary_in_dir(
        &self,
        job_dir: &Path,
        job_id: &str,
    ) -> Result<SummaryRead, BlindboxError> {
        let output_dir = job_dir.join("output");
        let output_path = output_dir.join("artifact.md");
        let summary_path = output_dir.join("summary.txt");
        if !output_path.exists() || !summary_path.exists() {
            return Err(BlindboxError::OutputMissing(job_id.to_string()));
        }
        let artifact_bytes_vec = std::fs::read(&output_path)?;
        let checksum_sha256 = compute_sha256_bytes(&artifact_bytes_vec);
        let summary = std::fs::read_to_string(&summary_path)?;
        Ok(SummaryRead {
            summary,
            checksum_sha256,
            artifact_bytes: artifact_bytes_vec.len() as u64,
        })
    }

    pub fn read_instruction(&self, job_id: &str) -> Result<String, BlindboxError> {
        Ok(std::fs::read_to_string(
            self.job_dir(job_id).join("instruction.md"),
        )?)
    }

    pub fn list_context_files(&self, job_id: &str) -> Result<Vec<String>, BlindboxError> {
        let context_dir = self.job_dir(job_id).join("context");
        let mut results = Vec::new();
        collect_rel_files(&context_dir, &context_dir, &mut results)?;
        results.sort();
        Ok(results)
    }
}

fn collect_rel_files(root: &Path, current: &Path, out: &mut Vec<String>) -> Result<(), BlindboxError> {
    if !current.exists() {
        return Ok(());
    }
    for entry in std::fs::read_dir(current)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            collect_rel_files(root, &path, out)?;
        } else if path.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    Ok(())
}

pub fn compute_sha256_bytes(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

pub fn compute_sha256_file(path: &Path) -> Result<String, BlindboxError> {
    let bytes = std::fs::read(path)?;
    Ok(compute_sha256_bytes(&bytes))
}

fn is_binary_media_ext(rel: &str) -> bool {
    let ext = rel.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "ico" | "pdf" | "doc" | "docx"
            | "xls" | "xlsx" | "ppt" | "pptx" | "mp3" | "wav" | "ogg" | "m4a" | "mp4"
            | "webm" | "mov" | "zip" | "7z" | "rar" | "tar" | "gz" | "exe" | "dll"
            | "wasm" | "bin"
    )
}

fn read_smart_text_preview(
    path: &Path,
    rel: &str,
    file_len: u64,
    head_bytes: usize,
    tail_bytes: usize,
) -> std::io::Result<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path)?;
    let mut head_buf = vec![0u8; head_bytes.min(file_len as usize)];
    let hn = f.read(&mut head_buf)?;
    head_buf.truncate(hn);
    if head_buf.iter().take(1024).any(|b| *b == 0) {
        return Ok(format!(
            "[Binary file '{rel}' ({:.2} MB) skipped from text snapshot]",
            file_len as f64 / (1024.0 * 1024.0)
        ));
    }
    let head_str = String::from_utf8_lossy(&head_buf);
    let tail_str = if file_len as usize > head_bytes + tail_bytes {
        let mut tail_buf = vec![0u8; tail_bytes];
        let _ = f.seek(SeekFrom::End(-(tail_bytes as i64)));
        let tn = f.read(&mut tail_buf)?;
        tail_buf.truncate(tn);
        String::from_utf8_lossy(&tail_buf).into_owned()
    } else {
        String::new()
    };
    let mb = file_len as f64 / (1024.0 * 1024.0);
    Ok(format!(
        "/* [SMART PREVIEW: '{rel}' is {mb:.2} MB ({file_len} bytes). Showing first {} KB + last {} KB to avoid OOM. Use <read_file path=\"{rel}\" start_line=\"...\" end_line=\"...\" /> or <grep_search query=\"...\" path=\"{rel}\" /> in <blindbox_request> to inspect specific sections.] */\n\
        {head_str}\n\n\
        /* ... [OMITTED MIDDLE OF {rel} ({mb:.2} MB)] ... */\n\n\
        {tail_str}\n",
        head_bytes / 1024,
        tail_bytes / 1024
    ))
}
