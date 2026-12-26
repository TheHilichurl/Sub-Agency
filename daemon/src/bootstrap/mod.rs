pub mod assets;

use crate::bootstrap::assets::{extract_embedded_assets, AssetExtractReport};
use crate::config::{SlotDefinition, SlotsConfig, SystemConfig};
use crate::desktop::launcher::BrowserLauncher;
use crate::native_msg::{install_native_host_manifest, PINNED_EXTENSION_ID};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
pub struct ProfileExtensionReadiness {
    pub slot_id: String,
    pub browser: String,
    pub profile_directory: String,
    pub enabled: bool,
    pub installed: bool,
    pub status_label: String,
    pub user_data_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct McpPatchResult {
    pub path: PathBuf,
    pub patched: bool,
    pub backup_path: Option<PathBuf>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BootstrapSummary {
    pub app_data_dir: PathBuf,
    pub assets_updated: usize,
    pub native_manifest_path: PathBuf,
    pub registry_registered: bool,
    pub slots_auto_discovered: usize,
    pub mcp_patched_files: Vec<McpPatchResult>,
    pub mcp_snippet_path: PathBuf,
}

const INSTALL_ROOT_REG_KEY: &str = r"Software\SubAgentsBridge";
const INSTALL_ROOT_REG_VALUE: &str = "InstallRoot";

pub fn default_c_drive_install_root() -> PathBuf {
    #[cfg(windows)]
    {
        PathBuf::from(r"C:\OrbitAgents")
    }
    #[cfg(not(windows))]
    {
        PathBuf::from("/tmp/OrbitAgents")
    }
}

pub fn legacy_localappdata_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var("LOCALAPPDATA")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(|local| PathBuf::from(local.trim()).join("Sub-Agents_Bridge"))
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[cfg(windows)]
pub fn read_saved_install_root() -> Option<PathBuf> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_SZ,
    };

    let subkey: Vec<u16> = OsStr::new(INSTALL_ROOT_REG_KEY)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let val_name: Vec<u16> = OsStr::new(INSTALL_ROOT_REG_VALUE)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let mut hkey: HKEY = std::ptr::null_mut();
        if RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_READ, &mut hkey) != 0 {
            return None;
        }
        let mut reg_type: u32 = 0;
        let mut bytes_len: u32 = 0;
        let rc = RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            std::ptr::null_mut(),
            &mut reg_type,
            std::ptr::null_mut(),
            &mut bytes_len,
        );
        if rc != 0 || reg_type != REG_SZ || bytes_len < 2 {
            let _ = RegCloseKey(hkey);
            return None;
        }
        let mut buf = vec![0u16; (bytes_len as usize).div_ceil(2)];
        let rc2 = RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            std::ptr::null_mut(),
            &mut reg_type,
            buf.as_mut_ptr() as *mut u8,
            &mut bytes_len,
        );
        let _ = RegCloseKey(hkey);
        if rc2 != 0 {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let val = String::from_utf16_lossy(&buf[..end]).trim().to_string();
        if val.is_empty() {
            None
        } else {
            Some(PathBuf::from(val))
        }
    }
}

#[cfg(not(windows))]
pub fn read_saved_install_root() -> Option<PathBuf> {
    None
}

#[cfg(windows)]
pub fn save_install_root(path: &Path) -> std::io::Result<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, REG_SZ,
    };

    let subkey: Vec<u16> = OsStr::new(INSTALL_ROOT_REG_KEY)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let val_name: Vec<u16> = OsStr::new(INSTALL_ROOT_REG_VALUE)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let val_wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let mut hkey: HKEY = std::ptr::null_mut();
        let rc = RegCreateKeyW(HKEY_CURRENT_USER, subkey.as_ptr(), &mut hkey);
        if rc != 0 {
            return Err(std::io::Error::other(format!(
                "RegCreateKeyW HKCU\\{INSTALL_ROOT_REG_KEY} failed: {rc}"
            )));
        }
        let bytes = std::slice::from_raw_parts(val_wide.as_ptr() as *const u8, val_wide.len() * 2);
        let rc2 = RegSetValueExW(
            hkey,
            val_name.as_ptr(),
            0,
            REG_SZ,
            bytes.as_ptr(),
            bytes.len() as u32,
        );
        let _ = RegCloseKey(hkey);
        if rc2 != 0 {
            return Err(std::io::Error::other(format!(
                "RegSetValueExW {INSTALL_ROOT_REG_VALUE} failed: {rc2}"
            )));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn save_install_root(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(windows)]
pub fn clear_saved_install_root() -> std::io::Result<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{RegDeleteKeyW, HKEY_CURRENT_USER};

    let subkey: Vec<u16> = OsStr::new(INSTALL_ROOT_REG_KEY)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let _ = RegDeleteKeyW(HKEY_CURRENT_USER, subkey.as_ptr());
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn clear_saved_install_root() -> std::io::Result<()> {
    Ok(())
}

pub fn validate_c_drive_folder(raw: &str) -> Result<PathBuf, String> {
    let normalized = raw.trim().replace('/', "\\");
    let trimmed = normalized.trim_end_matches('\\');
    if trimmed.is_empty() {
        return Err("Đường dẫn thư mục không được để trống.".to_string());
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() < 4 || !bytes[0].eq_ignore_ascii_case(&b'c') || bytes[1] != b':' || bytes[2] != b'\\' {
        return Err("Vui lòng chọn một thư mục con nằm trên ổ C:\\ (ví dụ: C:\\SubAgentsBridge).".to_string());
    }
    let rest = &trimmed[3..];
    if rest.is_empty() {
        return Err("Không dùng trực tiếp ổ C:\\; hãy chọn thư mục con như C:\\SubAgentsBridge.".to_string());
    }
    for segment in rest.split('\\') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err("Đường dẫn thư mục không hợp lệ (không dùng .. hoặc dấu \\ liên tiếp).".to_string());
        }
        if segment
            .chars()
            .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        {
            return Err("Tên thư mục chứa ký tự không hợp lệ.".to_string());
        }
    }
    Ok(PathBuf::from(format!("C:\\{rest}")))
}

pub fn needs_first_run_folder_setup() -> bool {
    if let Ok(override_dir) = std::env::var("BLINDBOX_APP_DATA_OVERRIDE") {
        if !override_dir.trim().is_empty() {
            return false;
        }
    }
    #[cfg(windows)]
    {
        read_saved_install_root().is_none()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

pub fn migrate_legacy_config_if_needed(target_dir: &Path) -> std::io::Result<usize> {
    let Some(legacy) = legacy_localappdata_dir() else {
        return Ok(0);
    };
    if legacy == target_dir || !legacy.exists() {
        return Ok(0);
    }
    let src_cfg = legacy.join("config");
    if !src_cfg.is_dir() {
        return Ok(0);
    }
    let dst_cfg = target_dir.join("config");
    std::fs::create_dir_all(&dst_cfg)?;
    let mut copied = 0usize;
    for name in ["system.toml", "slots.toml", "quota_state.json"] {
        let src = src_cfg.join(name);
        let dst = dst_cfg.join(name);
        if src.is_file() && !dst.exists() {
            std::fs::copy(&src, &dst)?;
            copied += 1;
        }
    }
    Ok(copied)
}

pub fn resolve_app_data_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("BLINDBOX_APP_DATA_OVERRIDE") {
        if !override_dir.trim().is_empty() {
            return PathBuf::from(override_dir.trim());
        }
    }
    if let Some(saved) = read_saved_install_root() {
        return saved;
    }
    #[cfg(windows)]
    if let Some(legacy) = legacy_localappdata_dir() {
        if legacy.exists() {
            return legacy;
        }
    }
    #[cfg(windows)]
    {
        return default_c_drive_install_root();
    }
    #[cfg(not(windows))]
    {
        if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
            if !home.trim().is_empty() {
                return PathBuf::from(home.trim()).join(".blindbox-bridge");
            }
        }
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(".blindbox_bridge")
    }
}

pub fn provision_native_messaging(
    app_data_dir: &Path,
    exe_path: &Path,
    register_registry: bool,
) -> std::io::Result<PathBuf> {
    let manifest_path = app_data_dir.join("native_host_manifest.json");
    install_native_host_manifest(
        &manifest_path,
        exe_path,
        PINNED_EXTENSION_ID,
        register_registry,
    )
}

/// Initializes an empty `slots.toml` if none exists yet.
/// Profiles are added one-by-one via the guided Dashboard flow rather than bulk-dumped.
pub fn provision_initial_slots(config_dir: &Path) -> Result<usize, std::io::Error> {
    let slots_path = config_dir.join("slots.toml");
    if slots_path.is_file() {
        return Ok(0);
    }

    let cfg = SlotsConfig { slots: Vec::new() };
    let toml_str = toml::to_string_pretty(&cfg).map_err(std::io::Error::other)?;
    std::fs::create_dir_all(config_dir)?;
    let tmp = slots_path.with_extension("toml.tmp");
    std::fs::write(&tmp, toml_str)?;
    std::fs::rename(tmp, &slots_path)?;
    Ok(0)
}

pub fn build_single_exe_mcp_entry(exe_path: &Path) -> Value {
    json!({
        "command": exe_path.to_string_lossy(),
        "args": ["--mcp-shim"]
    })
}

pub fn write_mcp_snippet_file(app_data_dir: &Path, exe_path: &Path) -> std::io::Result<PathBuf> {
    let snippet_path = app_data_dir.join("antigravity_mcp_snippet.json");
    let snippet = json!({
        "mcpServers": {
            "blindbox-broker": build_single_exe_mcp_entry(exe_path)
        }
    });
    std::fs::write(&snippet_path, serde_json::to_vec_pretty(&snippet)?)?;
    Ok(snippet_path)
}

pub fn candidate_antigravity_mcp_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Ok(profile) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        let base = PathBuf::from(profile);
        paths.push(base.join(".gemini").join("config").join("mcp_config.json"));
        paths.push(base.join(".gemini").join("antigravity").join("mcp_config.json"));
        paths.push(base.join(".antigravity").join("mcp_config.json"));
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        paths.push(PathBuf::from(appdata).join("Antigravity").join("mcp_config.json"));
    }
    paths
}

pub fn patch_mcp_config_file(path: &Path, exe_path: &Path) -> McpPatchResult {
    let raw = match std::fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) => {
            return McpPatchResult {
                path: path.to_path_buf(),
                patched: false,
                backup_path: None,
                error: Some(e.to_string()),
            };
        }
    };

    let mut root_val: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            return McpPatchResult {
                path: path.to_path_buf(),
                patched: false,
                backup_path: None,
                error: Some(format!("JSON parse error: {e}")),
            };
        }
    };

    let Some(root_obj) = root_val.as_object_mut() else {
        return McpPatchResult {
            path: path.to_path_buf(),
            patched: false,
            backup_path: None,
            error: Some("Root JSON value is not an object".into()),
        };
    };

    let desired_entry = build_single_exe_mcp_entry(exe_path);
    let already_matches = root_obj
        .get("mcpServers")
        .and_then(Value::as_object)
        .and_then(|s| s.get("blindbox-broker"))
        .map(|cur| cur == &desired_entry)
        .unwrap_or(false);

    if already_matches {
        return McpPatchResult {
            path: path.to_path_buf(),
            patched: true,
            backup_path: None,
            error: None,
        };
    }

    let backup_path = path.with_extension("json.bak");
    if let Err(e) = std::fs::write(&backup_path, raw.as_bytes()) {
        return McpPatchResult {
            path: path.to_path_buf(),
            patched: false,
            backup_path: None,
            error: Some(format!("Failed to write backup: {e}")),
        };
    }

    let servers = root_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(servers_obj) = servers.as_object_mut() else {
        return McpPatchResult {
            path: path.to_path_buf(),
            patched: false,
            backup_path: Some(backup_path),
            error: Some("'mcpServers' field is not a JSON object".into()),
        };
    };
    servers_obj.insert("blindbox-broker".to_string(), desired_entry);

    let out_bytes = match serde_json::to_vec_pretty(&root_val) {
        Ok(b) => b,
        Err(e) => {
            return McpPatchResult {
                path: path.to_path_buf(),
                patched: false,
                backup_path: Some(backup_path),
                error: Some(e.to_string()),
            };
        }
    };
    let tmp = path.with_extension("json.tmp");
    if let Err(e) = std::fs::write(&tmp, out_bytes).and_then(|_| std::fs::rename(&tmp, path)) {
        return McpPatchResult {
            path: path.to_path_buf(),
            patched: false,
            backup_path: Some(backup_path),
            error: Some(e.to_string()),
        };
    }

    McpPatchResult {
        path: path.to_path_buf(),
        patched: true,
        backup_path: Some(backup_path),
        error: None,
    }
}

pub fn unpatch_mcp_config_file(path: &Path) -> Result<bool, std::io::Error> {
    if !path.is_file() {
        return Ok(false);
    }
    let raw = std::fs::read_to_string(path)?;
    let Ok(mut root_val) = serde_json::from_str::<Value>(&raw) else {
        return Ok(false);
    };
    let removed = root_val
        .as_object_mut()
        .and_then(|o| o.get_mut("mcpServers"))
        .and_then(Value::as_object_mut)
        .and_then(|s| s.remove("blindbox-broker"))
        .is_some();

    if removed {
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&root_val)?)?;
        std::fs::rename(tmp, path)?;
    }
    Ok(removed)
}

pub fn auto_provision_mcp_configs_in(
    candidates: &[PathBuf],
    fallback_create_path: &Path,
    exe_path: &Path,
) -> Vec<McpPatchResult> {
    let mut results = Vec::new();
    for path in candidates {
        if path.is_file() {
            results.push(patch_mcp_config_file(path, exe_path));
        }
    }
    if results.is_empty() {
        // Fresh PC with zero existing mcp_config.json: create Antigravity's default config automatically!
        if let Some(parent) = fallback_create_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let initial = json!({
            "mcpServers": {
                "blindbox-broker": build_single_exe_mcp_entry(exe_path)
            }
        });
        match serde_json::to_vec_pretty(&initial)
            .map_err(|e| e.to_string())
            .and_then(|bytes| std::fs::write(fallback_create_path, bytes).map_err(|e| e.to_string()))
        {
            Ok(()) => results.push(McpPatchResult {
                path: fallback_create_path.to_path_buf(),
                patched: true,
                backup_path: None,
                error: None,
            }),
            Err(err) => results.push(McpPatchResult {
                path: fallback_create_path.to_path_buf(),
                patched: false,
                backup_path: None,
                error: Some(err),
            }),
        }
    }
    results
}

pub fn auto_provision_mcp_configs(exe_path: &Path) -> Vec<McpPatchResult> {
    let candidates = candidate_antigravity_mcp_paths();
    // Fresh PC fallback: prefer modern `~/.gemini/config/mcp_config.json` (candidates[0])!
    let fallback = candidates
        .first()
        .cloned()
        .unwrap_or_else(|| PathBuf::from("mcp_config.json"));
    auto_provision_mcp_configs_in(&candidates, &fallback, exe_path)
}

fn sha256_file_hex(path: &Path) -> std::io::Result<String> {
    use sha2::{Digest, Sha256};
    let bytes = std::fs::read(path)?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    Ok(hex::encode(hasher.finalize()))
}

/// Copies the current portable executable into `<app_data_dir>/Sub-Agents_Bridge.exe`
/// (and updates it in place if the downloaded build differs), so deleting or moving
/// the original file in Downloads never breaks Chrome Registry or Antigravity MCP links.
pub fn ensure_self_installed_exe(app_data_dir: &Path, current_exe: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(app_data_dir)?;
    let target_exe = app_data_dir.join("OrbitAgents.exe");

    let canon_cur = std::fs::canonicalize(current_exe).unwrap_or_else(|_| current_exe.to_path_buf());
    let canon_tgt = std::fs::canonicalize(&target_exe).unwrap_or_else(|_| target_exe.clone());
    if canon_cur == canon_tgt {
        return Ok(target_exe);
    }

    if !current_exe.is_file() {
        return Ok(current_exe.to_path_buf());
    }

    let needs_copy = if !target_exe.is_file() {
        true
    } else {
        match (sha256_file_hex(current_exe), sha256_file_hex(&target_exe)) {
            (Ok(a), Ok(b)) => a != b,
            _ => true,
        }
    };

    if needs_copy {
        if target_exe.exists() {
            let old_path = app_data_dir.join("OrbitAgents.exe.old");
            let _ = std::fs::remove_file(&old_path);
            let _ = std::fs::rename(&target_exe, &old_path);
        }
        std::fs::copy(current_exe, &target_exe)?;
    }

    Ok(target_exe)
}

fn find_sibling_ocr_dir(exe_path: &Path) -> Option<PathBuf> {
    let exe_dir = exe_path.parent()?;
    let mut candidates = vec![exe_dir.join("ocr"), exe_dir.join("OCR")];
    if let Some(parent_dir) = exe_dir.parent() {
        candidates.push(parent_dir.join("OCR"));
        candidates.push(parent_dir.join("ocr"));
    }
    candidates
        .into_iter()
        .find(|dir| dir.join("OrbitOCR.exe").is_file())
}

fn copy_file_if_changed(src: &Path, dst: &Path) -> std::io::Result<bool> {
    let src_len = std::fs::metadata(src)?.len();
    let needs_copy = match std::fs::metadata(dst) {
        Ok(meta) => meta.len() != src_len,
        Err(_) => true,
    };
    if !needs_copy {
        return Ok(false);
    }
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::copy(src, dst)?;
    Ok(true)
}

fn copy_dir_files_if_changed(src_dir: &Path, dst_dir: &Path) -> std::io::Result<usize> {
    let mut copied = 0usize;
    std::fs::create_dir_all(dst_dir)?;
    for entry in std::fs::read_dir(src_dir)? {
        let entry = entry?;
        let src_path = entry.path();
        let dst_path = dst_dir.join(entry.file_name());
        if src_path.is_dir() {
            copied += copy_dir_files_if_changed(&src_path, &dst_path)?;
        } else if src_path.is_file() && copy_file_if_changed(&src_path, &dst_path)? {
            copied += 1;
        }
    }
    Ok(copied)
}

/// Mirrors sibling portable `OCR/` runtime files (OrbitOCR.exe, runtime DLLs, `models/`)
/// into `<app_data_dir>/ocr` when launched from a cloned repo or unpacked release folder.
pub fn sync_sibling_ocr_runtime(app_data_dir: &Path, exe_path: &Path) -> std::io::Result<usize> {
    let Some(src_ocr_dir) = find_sibling_ocr_dir(exe_path) else {
        return Ok(0);
    };
    let dst_ocr_dir = app_data_dir.join("ocr");
    let canon_src = std::fs::canonicalize(&src_ocr_dir).unwrap_or_else(|_| src_ocr_dir.clone());
    if dst_ocr_dir.is_dir() {
        let canon_dst = std::fs::canonicalize(&dst_ocr_dir).unwrap_or_else(|_| dst_ocr_dir.clone());
        if canon_src == canon_dst {
            return Ok(0);
        }
    }

    std::fs::create_dir_all(&dst_ocr_dir)?;
    let mut copied = 0usize;
    for entry in std::fs::read_dir(&src_ocr_dir)? {
        let entry = entry?;
        let path = entry.path();
        let name = entry.file_name();
        let name_lower = name.to_string_lossy().to_ascii_lowercase();
        if path.is_file()
            && (name_lower == "orbitocr.exe"
                || name_lower.ends_with(".dll")
                || name_lower == "third_party_notices.txt")
        {
            if copy_file_if_changed(&path, &dst_ocr_dir.join(&name))? {
                copied += 1;
            }
        } else if path.is_dir() && name_lower == "models" {
            copied += copy_dir_files_if_changed(&path, &dst_ocr_dir.join("models"))?;
        }
    }
    Ok(copied)
}

#[cfg(windows)]
pub fn sync_windows_startup(exe_path: &Path, enabled: bool) -> std::io::Result<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyW, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, KEY_SET_VALUE, REG_SZ,
    };

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const VALUE_NAME: &str = "OrbitAgents";

    let subkey: Vec<u16> = OsStr::new(RUN_KEY)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let val_name: Vec<u16> = OsStr::new(VALUE_NAME)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        if enabled {
            let mut hkey: HKEY = std::ptr::null_mut();
            let rc = RegCreateKeyW(HKEY_CURRENT_USER, subkey.as_ptr(), &mut hkey);
            if rc != 0 {
                return Err(std::io::Error::other(format!(
                    "RegCreateKeyW Run failed: {rc}"
                )));
            }
            let cmd = format!("\"{}\" --background", exe_path.display());
            let cmd_wide: Vec<u16> = OsStr::new(&cmd)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let bytes = std::slice::from_raw_parts(cmd_wide.as_ptr() as *const u8, cmd_wide.len() * 2);
            let rc2 = RegSetValueExW(
                hkey,
                val_name.as_ptr(),
                0,
                REG_SZ,
                bytes.as_ptr(),
                bytes.len() as u32,
            );
            let _ = RegCloseKey(hkey);
            if rc2 != 0 {
                return Err(std::io::Error::other(format!(
                    "RegSetValueExW SubAgentsBridge failed: {rc2}"
                )));
            }
        } else {
            let mut hkey: HKEY = std::ptr::null_mut();
            if RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_SET_VALUE, &mut hkey) == 0 {
                let _ = RegDeleteValueW(hkey, val_name.as_ptr());
                let _ = RegCloseKey(hkey);
            }
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn sync_windows_startup(_exe_path: &Path, _enabled: bool) -> std::io::Result<()> {
    Ok(())
}

/// Installs `<app_data_dir>/orbit.cmd` (live-streaming CLI wrapper for VS Code Terminal / PowerShell)
/// and ensures `<app_data_dir>` is on the current user's PATH (`HKCU\Environment\Path`).
pub fn install_cli_wrapper_and_path(app_data_dir: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(app_data_dir)?;
    let cmd_path = app_data_dir.join("orbit.cmd");
    let wrapper = "@echo off\r\n\
setlocal\r\n\
set \"ORBIT_CLI_ARGS=%*\"\r\n\
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \"$p = New-Object System.Diagnostics.ProcessStartInfo; $p.FileName = '%~dp0OrbitAgents.exe'; $p.Arguments = '--cli ' + $env:ORBIT_CLI_ARGS; $p.UseShellExecute = $false; $p.RedirectStandardOutput = $true; $p.RedirectStandardError = $true; $p.StandardOutputEncoding = [System.Text.Encoding]::UTF8; $p.StandardErrorEncoding = [System.Text.Encoding]::UTF8; $proc = [System.Diagnostics.Process]::Start($p); while (-not $proc.StandardOutput.EndOfStream) { Write-Host $proc.StandardOutput.ReadLine() }; $err = $proc.StandardError.ReadToEnd(); if ($err) { [Console]::Error.Write($err) }; $proc.WaitForExit(); exit $proc.ExitCode\"\r\n";
    std::fs::write(&cmd_path, wrapper.as_bytes())?;

    #[cfg(windows)]
    {
        let _ = ensure_dir_in_user_path_win32(app_data_dir);
    }
    Ok(cmd_path)
}

#[cfg(windows)]
fn ensure_dir_in_user_path_win32(dir: &Path) -> std::io::Result<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyW, RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
        REG_EXPAND_SZ,
    };

    let dir_str = dir.to_string_lossy().trim_end_matches('\\').to_string();
    let subkey: Vec<u16> = OsStr::new("Environment")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let val_name: Vec<u16> = OsStr::new("Path")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let mut hkey: HKEY = std::ptr::null_mut();
        if RegCreateKeyW(HKEY_CURRENT_USER, subkey.as_ptr(), &mut hkey) != 0 {
            return Ok(());
        }
        let mut reg_type: u32 = 0;
        let mut bytes_len: u32 = 0;
        let mut current = String::new();
        if RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            std::ptr::null_mut(),
            &mut reg_type,
            std::ptr::null_mut(),
            &mut bytes_len,
        ) == 0
            && bytes_len >= 2
        {
            let mut buf = vec![0u16; (bytes_len as usize).div_ceil(2)];
            if RegQueryValueExW(
                hkey,
                val_name.as_ptr(),
                std::ptr::null_mut(),
                &mut reg_type,
                buf.as_mut_ptr() as *mut u8,
                &mut bytes_len,
            ) == 0
            {
                let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                current = String::from_utf16_lossy(&buf[..end]);
            }
        }

        let already_in = current
            .split(';')
            .any(|seg| seg.trim().trim_end_matches('\\').eq_ignore_ascii_case(&dir_str));
        if !already_in {
            let next = if current.trim().is_empty() {
                dir_str
            } else {
                format!("{};{}", current.trim_end_matches(';'), dir_str)
            };
            let wide: Vec<u16> = OsStr::new(&next)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let bytes = std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2);
            let _ = RegSetValueExW(
                hkey,
                val_name.as_ptr(),
                0,
                REG_EXPAND_SZ,
                bytes.as_ptr(),
                bytes.len() as u32,
            );
        }
        let _ = RegCloseKey(hkey);
    }
    Ok(())
}

pub fn check_profile_extension_installed(
    user_data_dir: &Path,
    profile_dir: &str,
    extension_id: &str,
) -> bool {
    let prof_root = user_data_dir.join(profile_dir);
    for fname in ["Preferences", "Secure Preferences"] {
        let p = prof_root.join(fname);
        if !p.is_file() {
            continue;
        }
        if let Ok(txt) = std::fs::read_to_string(&p) {
            if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                if val
                    .get("extensions")
                    .and_then(|e| e.get("settings"))
                    .and_then(|s| s.get(extension_id))
                    .is_some()
                {
                    return true;
                }
            }
        }
    }
    false
}

pub fn check_extension_readiness(slots: &[SlotDefinition]) -> Vec<ProfileExtensionReadiness> {
    check_extension_readiness_in_dir(
        slots,
        BrowserLauncher::default_chrome_user_data_dir().as_deref(),
    )
}

pub fn check_extension_readiness_in_dir(
    slots: &[SlotDefinition],
    user_data_dir: Option<&Path>,
) -> Vec<ProfileExtensionReadiness> {
    let ud_str = user_data_dir.map(|p| p.to_string_lossy().to_string());
    slots
        .iter()
        .map(|slot| {
            let installed = user_data_dir
                .map(|ud| {
                    check_profile_extension_installed(
                        ud,
                        &slot.profile_directory,
                        PINNED_EXTENSION_ID,
                    )
                })
                .unwrap_or(false);

            ProfileExtensionReadiness {
                slot_id: slot.slot_id.clone(),
                browser: "chrome".to_string(),
                profile_directory: slot.profile_directory.clone(),
                enabled: slot.enabled,
                installed,
                status_label: if installed {
                    "Installed".to_string()
                } else {
                    "Needs 1-Time Load".to_string()
                },
                user_data_dir: ud_str.clone(),
            }
        })
        .collect()
}

pub const AUTO_MCP_START_MARKER: &str = "<!-- SUB_AGENTS_BRIDGE_AUTO_MCP_START -->";
pub const AUTO_MCP_END_MARKER: &str = "<!-- SUB_AGENTS_BRIDGE_AUTO_MCP_END -->";

const AUTO_MCP_RULE_BODY: &str = r#"<!-- SUB_AGENTS_BRIDGE_AUTO_MCP_START -->
# OrbitAgents — Antigravity Sub-Agent Spawner & Autonomous Chrome Workers

## 1. Opt-In Activation Gate (CRITICAL — Ask When ON, Silent When OFF)
Before starting any multi-file implementation, refactoring, architecture, debugging, code review, or parallel sub-agent task in ANY workspace (skip for simple 1-line edits or factual Q&A):
1. Silently call `blindbox-broker.list_capabilities` (do NOT mention OrbitAgents if the check fails or shows it is inactive).
2. **If OrbitAgents is OFF / NOT ready** (`app_active == false`, `master_switch == false`, `auto_mcp_delegation == false`, `total_slots == 0`, or MCP unavailable):
   - **DO NOT ask the user and DO NOT mention OrbitAgents.** Proceed immediately with standard Antigravity IDE tools.
3. **If OrbitAgents is ON & ready** (`app_active == true`, `master_switch == true`, `auto_mcp_delegation == true`, and `total_slots > 0`):
   - **Ask ONCE per conversation** before spawning Chrome workers (unless the user already explicitly asked to use OrbitAgents/sub-agents or already answered in this conversation). Show live ready slots & average quota briefly and offer a 1-click choice (e.g., via `ask_question`):
     - **Có — bật OrbitAgents** (ủy quyền cho Chrome sub-agents chạy song song, tiết kiệm ngữ cảnh)
     - **Không — làm trực tiếp bằng Antigravity** (bỏ qua OrbitAgents trong phiên này)
   - Remember the user's answer for the rest of the conversation; never ask repeatedly.

## 2. 1-Prompt Zero-Touch Setup & Verification
If the user asks to set up, connect, or verify OrbitAgents (e.g., *"setup OrbitAgents"*, *"cấu hình OrbitAgents"*, *"kiểm tra MCP OrbitAgents"*):
- Verify `blindbox-broker.list_capabilities` and `blindbox-broker.tool_health` (and if MCP isn't registered yet, inspect `C:\SubAgentsBridge\OrbitAgents.exe`, `~/.gemini/config/mcp_config.json`, `~/.gemini/GEMINI.md`, and `~/.gemini/config/skills/orbitagents-orchestrator/SKILL.md` and patch any missing config entry automatically in 1 step).
- Report live status (`app_version`, connected Chrome slots, unlocked providers/models, toolchain readiness) and state clearly if only a Chrome account sign-in (`Setup` button in OrbitAgents) or IDE reload is needed.

## 3. Role Split & What Antigravity Can/Should Do When Enabled
- **Antigravity IDE IS the Orchestrator:** Plan once, decompose work into clean independent slices with disjoint `write_files`, and spawn **focused, flat Chrome sub-agent workers** via `blindbox-broker.spawn_agents` (`wait: true`, `is_orchestrator: false` — do NOT nest a second Web Orchestrator inside workers unless explicitly requested).
- **Available Capabilities (`blindbox-broker` MCP):**
  - *Inspect:* `list_capabilities` (live slots, unlocked models/efforts, `provider_matrix`, quota), `tool_health`, `scan_workspace`, `workspace_snapshot` (git/diag/bg/backups `<4 KB`), `ext_state`, `perf_trace`.
  - *Delegate & Verify:* `spawn_agents` / `dispatch_blindbox` + `await_blindbox` with canonical relative paths in `read_files`/`write_files` (Pass-by-Reference; never paste full files), per-task `model`/`provider`/`effort` from unlocked `available_models`, and `verify_cmd`.
  - *Review & Safety:* In `autonomous_crud` mode, workers auto-backup to `<workspace>/agent-workspace/backups/`, run syntax/verify checks, and return compact receipts (`applied_files`, `backup_id`, `verify_status`, `summary`). Review receipts instead of re-reading/re-emitting code; use `rollback_blindbox` to revert any job (`apply_blindbox` + `release_lock` in `staged` mode).
- Activate the companion skill `orbitagents-orchestrator` (`~/.gemini/config/skills/orbitagents-orchestrator/SKILL.md`) for full slicing, model/provider routing, soft quota cushion (`5h > 15%` & `weekly > 30%`), and failure recovery playbooks.
- **Workspace hygiene:** Keep internal plans/scratch/backups inside `<workspace>/agent-workspace/`; place ONLY final deliverables outside it.
<!-- SUB_AGENTS_BRIDGE_AUTO_MCP_END -->"#;

pub const ORBITAGENTS_SKILL_MARKER: &str = "<!-- ORBITAGENTS_MANAGED_SKILL -->";

const ORBITAGENTS_SKILL_BODY: &str = r#"---
name: orbitagents-orchestrator
description: >-
  Companion playbook for Antigravity IDE using OrbitAgents (blindbox-broker MCP).
  Covers the opt-in activation gate (ask once when OrbitAgents is running, silent
  when off), 1-prompt auto-configuration, capability map, parallel flat Chrome
  sub-agent decomposition, per-task model/provider routing, and safe receipt review.
---

<!-- ORBITAGENTS_MANAGED_SKILL -->
# OrbitAgents Sub-Agent Spawning Playbook (Antigravity IDE)

Use this skill alongside the global `OrbitAgents` rule whenever OrbitAgents (`blindbox-broker` MCP) is active or when the user asks to configure, verify, or delegate tasks with OrbitAgents.

## 0. Opt-In Gate & When to Use vs. Skip
1. **Silent Pre-Flight:** On multi-file coding, refactoring, architecture, debugging, or code review tasks, call `blindbox-broker.list_capabilities` silently first.
2. **OrbitAgents OFF → Zero Noise:** If `app_active == false`, `master_switch == false`, `auto_mcp_delegation == false`, `total_slots == 0`, or the MCP call fails, **never ask and never mention OrbitAgents** — proceed directly with standard IDE tools.
3. **OrbitAgents ON → Ask Once per Session:** If ready and the user has not yet opted in/out (and did not explicitly mention OrbitAgents/sub-agents), ask ONCE concisely (showing ready slot count & average quota) whether to activate OrbitAgents Chrome sub-agents for this conversation. Respect their choice for the rest of the session.
4. **Skip Overhead on Trivial Requests:** Do not spawn Chrome sub-agents for 1-line edits, quick single-file lookups, or simple factual questions where direct IDE tools finish in 1–2 seconds.

## 1. 1-Prompt Zero-Touch Setup & Health Verification
When a user downloads OrbitAgents, opens it once, and sends a setup/check prompt in Antigravity:
1. Opening `OrbitAgents.exe` automatically installs itself to `C:\SubAgentsBridge\OrbitAgents.exe`, registers the Chrome Native Messaging Host, patches `~/.gemini/config/mcp_config.json`, writes the global rule `~/.gemini/GEMINI.md`, and installs this skill at `~/.gemini/config/skills/orbitagents-orchestrator/SKILL.md`.
2. In Antigravity, verify `blindbox-broker.list_capabilities` and `blindbox-broker.tool_health`:
   - If `blindbox-broker` MCP is not yet loaded in Antigravity, check `~/.gemini/config/mcp_config.json` and `C:\SubAgentsBridge\antigravity_mcp_snippet.json`, patch `mcpServers["blindbox-broker"]` if missing, and prompt the user to reload MCP servers once.
   - If `total_slots == 0` or a provider shows `LOGIN_REQUIRED`, tell the user to click **Setup** on a Chrome profile card in OrbitAgents and sign in (never automate login/CAPTCHA).

## 2. Architecture Role Split & Full MCP Capability Map
- **Antigravity IDE (You) = Orchestrator:** Own the plan, inspect workspace structure cheaply, decompose independent slices with disjoint `write_files`, spawn **flat workers** (`is_orchestrator: false` — never nest a second Web Orchestrator unless explicitly asked), and verify compact receipts.
- **VS Code Extension (`OrbitAgents` Sidebar):** Separate client defaulting to Web Orchestrator mode (`<spawn_worker>`) for standalone VS Code sessions.
- **What You Can Call on `blindbox-broker` MCP:**
  - *Pool & Environment:* `list_capabilities` (live slots, unlocked `available_models`, `provider_matrix`, 5h/weekly quota), `tool_health` (git/node/cargo/python/Chrome/OrbitOCR), `scan_workspace`, `workspace_snapshot` (git/diag/bg/backups `<4 KB`), `ext_state`, `perf_trace`, `prewarm_workers`.
  - *Execution:* `spawn_agents(wait: true, is_orchestrator: false)` (parallel flat workers, recommended), or `dispatch_blindbox` + `await_blindbox` for non-blocking batches.
  - *Review, Control & Safety:* `read_summary`, `last_verify_result`, `apply_blindbox` (staged mode / dry-run diff), `rollback_blindbox` (instant backup restore from `<workspace>/agent-workspace/backups/`), `release_lock`, `cancel_job`, `reset_session`, `compact_session`, `set_runtime_config`.

## 3. Per-Task Model, Provider & Effort Routing
Inspect `list_capabilities.available_models` (`locked == false`) and `provider_matrix` (`CONNECTED`):
- **User preference first:** Always honor any accessible model/provider/effort requested by the user.
- **Heavy architecture, complex debugging, full-stack modules, deep review:** Prefer high-capability unlocked models (`Neon (High)`, `Carbon`, `Claude Opus 4 (Max)`, `Claude Sonnet 4 (High)`, `DeepSeek R1`).
- **Fast parallel edits, unit tests, boilerplate, targeted refactors:** Prefer fast unlocked models (`Helium (Medium/High)`, `Claude Haiku`, `DeepSeek V3`).
- **Soft Quota Cushion Priority (daemon-managed):** The broker automatically favors healthy Classic accounts with `5h > 15%` & `weekly > 30%` and fast EMA first, falling back smoothly to cushion accounts (`> 0%`) without hard-blocking.
- Never request a `locked == true` model or a `LOGIN_REQUIRED` provider.

## 4. Parallel Slice Decomposition & High-Reliability Prompting
- **Parallel slices:** Split independent layers/modules (e.g., `backend/**`, `frontend/**`, `tests/**`) across 2–4 flat sub-agents in a single `spawn_agents(wait: true)` call.
- **Disjoint `write_files`:** Never overlap `write_files` globs between parallel workers (prevents `LOCK_WAIT`).
- **Pass-by-Reference:** Pass canonical relative paths in `read_files` / `write_files` — never paste full file contents into `task`.
- **Self-contained `task`:** State exact slice scope, shared interface contracts (types/routes/CLI flags), target symbols, and attach `verify_cmd` (e.g., `cargo check`, `pytest`, `node --check`, `npm test`) so workers auto-verify and self-fix before returning.
- Chrome sub-agents already execute local tools (`<read_file>`, `<grep_search>`, `<run_script>`, `<blindbox_ops>`) directly — never tell them to dump code in chat for you to copy.

## 5. Receipt-First Review, Recovery & Workspace Hygiene
- In **`autonomous_crud`** mode, review compact receipts (`applied_files`, `backup_id`, `verify_status`, `summary`). Do NOT re-read entire unchanged files or manually re-emit worker code.
- In **`staged`** mode, inspect `read_summary` / `apply_blindbox(dry_run: true)`, then call `apply_blindbox(dry_run: false)` and `release_lock`.
- **Failure recovery:**
  - `MISSING_CONTEXT`: re-dispatch with the missing paths added to `read_files`.
  - `TOOL_TURN_LIMIT_EXCEEDED` / `TOOL_SYNTAX_ERROR`: split into smaller slices with explicit `read_files`.
  - Regressions or unwanted edits: call `blindbox-broker.rollback_blindbox(job_id: "...")` immediately.
- **Workspace hygiene:** Keep internal plans, scratch artifacts, and backups inside `<workspace>/agent-workspace/`; put ONLY final deliverables outside it.
"#;

pub fn global_antigravity_skill_path() -> Option<PathBuf> {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|home| {
            PathBuf::from(home.trim())
                .join(".gemini")
                .join("config")
                .join("skills")
                .join("orbitagents-orchestrator")
                .join("SKILL.md")
        })
}

pub fn sync_global_antigravity_skill(path: &Path, enabled: bool) -> std::io::Result<bool> {
    if enabled {
        if let Ok(existing) = std::fs::read_to_string(path) {
            if existing == ORBITAGENTS_SKILL_BODY {
                return Ok(false);
            }
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(path, ORBITAGENTS_SKILL_BODY)?;
        return Ok(true);
    }
    if path.is_file() {
        let existing = std::fs::read_to_string(path)?;
        if existing.contains(ORBITAGENTS_SKILL_MARKER) {
            std::fs::remove_file(path)?;
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn global_gemini_rules_path() -> Option<PathBuf> {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|home| PathBuf::from(home.trim()).join(".gemini").join("GEMINI.md"))
}

pub fn sync_global_auto_mcp_rule(path: &Path, enabled: bool) -> std::io::Result<bool> {
    let existing = if path.is_file() {
        std::fs::read_to_string(path)?
    } else {
        if !enabled {
            return Ok(false);
        }
        String::new()
    };

    let stripped = match (
        existing.find(AUTO_MCP_START_MARKER),
        existing.find(AUTO_MCP_END_MARKER),
    ) {
        (Some(start), Some(end)) if end >= start => {
            let after = end + AUTO_MCP_END_MARKER.len();
            let prefix = existing[..start].trim_end_matches(['\r', '\n']);
            let suffix = existing[after..].trim_start_matches(['\r', '\n']);
            match (prefix.is_empty(), suffix.is_empty()) {
                (true, true) => String::new(),
                (false, true) => format!("{prefix}\n"),
                (true, false) => format!("{suffix}\n"),
                (false, false) => format!("{prefix}\n\n{suffix}\n"),
            }
        }
        _ => existing.clone(),
    };

    let desired = if enabled {
        let base = stripped.trim_end_matches(['\r', '\n']);
        if base.is_empty() {
            format!("{AUTO_MCP_RULE_BODY}\n")
        } else {
            format!("{base}\n\n{AUTO_MCP_RULE_BODY}\n")
        }
    } else {
        stripped
    };

    if desired == existing && path.is_file() {
        return Ok(false);
    }

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("md.tmp");
    std::fs::write(&tmp, desired.as_bytes())?;
    std::fs::rename(tmp, path)?;
    Ok(true)
}

pub fn vscode_extensions_dir() -> Option<PathBuf> {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|home| {
            PathBuf::from(home.trim())
                .join(".vscode")
                .join("extensions")
                .join("orbitagents.orbitagents-sidebar-0.1.0")
        })
}

pub fn install_vscode_sidebar_extension() -> std::io::Result<PathBuf> {
    let dir = vscode_extensions_dir().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "Could not resolve USERPROFILE for VS Code extensions directory",
        )
    })?;
    let _ = crate::bootstrap::assets::extract_vscode_sidebar_extension(&dir)?;

    // Modern VS Code (1.80+) only loads extensions registered in ~/.vscode/extensions/extensions.json
    if let Some(extensions_root) = dir.parent() {
        let registry_path = extensions_root.join("extensions.json");
        let mut entries: Vec<Value> = if registry_path.is_file() {
            std::fs::read_to_string(&registry_path)
                .ok()
                .and_then(|raw| serde_json::from_str::<Vec<Value>>(&raw).ok())
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let ext_id = "orbitagents.orbitagents-sidebar";
        let rel_loc = "orbitagents.orbitagents-sidebar-0.1.0";
        let norm_path = dir.to_string_lossy().replace('\\', "/");
        let uri_path = if norm_path.starts_with('/') {
            norm_path
        } else {
            format!("/{norm_path}")
        };
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let entry = json!({
            "identifier": { "id": ext_id },
            "version": "0.1.0",
            "location": {
                "$mid": 1,
                "path": uri_path,
                "scheme": "file"
            },
            "relativeLocation": rel_loc,
            "metadata": {
                "isApplicationScoped": false,
                "isMachineScoped": false,
                "isBuiltin": false,
                "installedTimestamp": now_ms,
                "pinned": false,
                "source": "vsix"
            }
        });

        let already_idx = entries.iter().position(|item| {
            item.get("identifier")
                .and_then(|id| id.get("id"))
                .and_then(|v| v.as_str())
                .map(|s| s.eq_ignore_ascii_case(ext_id))
                .unwrap_or(false)
        });
        if let Some(idx) = already_idx {
            entries[idx] = entry;
        } else {
            entries.push(entry);
        }

        if let Ok(serialized) = serde_json::to_string(&entries) {
            let tmp = registry_path.with_extension("json.tmp");
            if std::fs::write(&tmp, serialized.as_bytes()).is_ok() {
                let _ = std::fs::rename(&tmp, &registry_path);
            }
        }
    }

    Ok(dir)
}

pub fn run_zero_touch_bootstrap(
    app_data_dir: &Path,
    exe_path: &Path,
    skip_host_provision: bool,
) -> Result<BootstrapSummary, std::io::Error> {
    let has_override = std::env::var("BLINDBOX_APP_DATA_OVERRIDE")
        .ok()
        .is_some_and(|s| !s.trim().is_empty());
    if !skip_host_provision && !has_override {
        let _ = migrate_legacy_config_if_needed(app_data_dir);
    }
    let effective_exe = if !skip_host_provision && !has_override {
        let _ = sync_sibling_ocr_runtime(app_data_dir, exe_path);
        ensure_self_installed_exe(app_data_dir, exe_path).unwrap_or_else(|_| exe_path.to_path_buf())
    } else {
        exe_path.to_path_buf()
    };

    let extract: AssetExtractReport = extract_embedded_assets(app_data_dir)?;
    let slots_added = provision_initial_slots(&app_data_dir.join("config"))?;
    let native_manifest_path =
        provision_native_messaging(app_data_dir, &effective_exe, !skip_host_provision)?;
    let mcp_snippet_path = write_mcp_snippet_file(app_data_dir, &effective_exe)?;
    let mcp_patched_files = if skip_host_provision {
        Vec::new()
    } else {
        auto_provision_mcp_configs(&effective_exe)
    };

    if !skip_host_provision {
        let mut legacy_ext_updated = false;
        if let Some(legacy) = legacy_localappdata_dir() {
            if legacy != app_data_dir && legacy.join("extension").is_dir() {
                if let Ok(leg_rep) = extract_embedded_assets(&legacy) {
                    legacy_ext_updated = leg_rep
                        .updated_files
                        .iter()
                        .any(|f| f.starts_with("extension/"));
                }
            }
        }
        let ext_updated = legacy_ext_updated
            || extract
                .updated_files
                .iter()
                .any(|f| f.starts_with("extension/"));
        let compiled_bundle_nonce = env!("ORBIT_EXT_BUNDLE_NONCE");
        let nonce_file = app_data_dir.join("extension").join(".reload_nonce");
        let existing_nonce = std::fs::read_to_string(&nonce_file)
            .ok()
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if ext_updated || (compiled_bundle_nonce != "unknown" && existing_nonce != compiled_bundle_nonce) {
            // Sync exact compiled bundle nonce so old in-memory extensions reload once, while
            // up-to-date extensions NEVER spuriously reload on daemon restart!
            let nonce = if compiled_bundle_nonce != "unknown" {
                compiled_bundle_nonce.to_string()
            } else {
                let hash = crate::blindbox::compute_sha256_bytes(assets::EXT_BACKGROUND_JS);
                let hash_c = crate::blindbox::compute_sha256_bytes(assets::EXT_CONTENT_JS);
                format!("auto_{}_{}", &hash[..12], &hash_c[..12])
            };
            let _ = std::fs::write(&nonce_file, nonce);
        }
        let sys_loaded = std::fs::read_to_string(app_data_dir.join("config").join("system.toml"))
            .ok()
            .and_then(|raw| toml::from_str::<SystemConfig>(&raw).ok());
        let auto_mcp_enabled = sys_loaded
            .as_ref()
            .map(|sys| sys.auto_mcp_delegation)
            .unwrap_or(true);
        let start_with_win = sys_loaded
            .as_ref()
            .map(|sys| sys.start_with_windows)
            .unwrap_or(true);
        if let Some(rules_path) = global_gemini_rules_path() {
            let _ = sync_global_auto_mcp_rule(&rules_path, auto_mcp_enabled);
        }
        if let Some(skill_path) = global_antigravity_skill_path() {
            let _ = sync_global_antigravity_skill(&skill_path, auto_mcp_enabled);
        }
        let _ = sync_windows_startup(&effective_exe, start_with_win);
        let _ = install_cli_wrapper_and_path(app_data_dir);
        let _ = install_vscode_sidebar_extension();
    }

    Ok(BootstrapSummary {
        app_data_dir: app_data_dir.to_path_buf(),
        assets_updated: extract.updated_files.len(),
        native_manifest_path,
        registry_registered: !skip_host_provision,
        slots_auto_discovered: slots_added,
        mcp_patched_files,
        mcp_snippet_path,
    })
}

#[cfg(test)]
mod tests {
    use super::sync_sibling_ocr_runtime;
    use tempfile::TempDir;

    #[test]
    fn syncs_sibling_ocr_runtime_from_repo_layout() {
        let repo = TempDir::new().unwrap();
        let app_data = TempDir::new().unwrap();

        let dist_dir = repo.path().join("dist");
        let ocr_dir = repo.path().join("OCR");
        let models_dir = ocr_dir.join("models");
        let docs_dir = ocr_dir.join("docs");
        std::fs::create_dir_all(&dist_dir).unwrap();
        std::fs::create_dir_all(&models_dir).unwrap();
        std::fs::create_dir_all(&docs_dir).unwrap();

        let fake_app = dist_dir.join("OrbitAgents_v2.4.0.exe");
        std::fs::write(&fake_app, b"EXE").unwrap();
        std::fs::write(ocr_dir.join("OrbitOCR.exe"), b"OCR").unwrap();
        std::fs::write(ocr_dir.join("onnxruntime.dll"), b"DLL").unwrap();
        std::fs::write(ocr_dir.join("THIRD_PARTY_NOTICES.txt"), b"NOTICE").unwrap();
        std::fs::write(ocr_dir.join("OrbitOCR_v1.0.0.zip"), b"ZIP").unwrap();
        std::fs::write(models_dir.join("det.onnx"), b"MODEL").unwrap();
        std::fs::write(docs_dir.join("README.md"), b"DOC").unwrap();

        let copied = sync_sibling_ocr_runtime(app_data.path(), &fake_app).unwrap();
        assert_eq!(copied, 4);
        assert!(app_data.path().join("ocr").join("OrbitOCR.exe").is_file());
        assert!(app_data.path().join("ocr").join("onnxruntime.dll").is_file());
        assert!(app_data.path().join("ocr").join("THIRD_PARTY_NOTICES.txt").is_file());
        assert!(app_data.path().join("ocr").join("models").join("det.onnx").is_file());
        assert!(!app_data.path().join("ocr").join("OrbitOCR_v1.0.0.zip").exists());
        assert!(!app_data.path().join("ocr").join("docs").exists());

        // Second sync should be an O(1) no-op when lengths match
        let second = sync_sibling_ocr_runtime(app_data.path(), &fake_app).unwrap();
        assert_eq!(second, 0);
    }

    #[test]
    fn v410_opt_in_rule_skill_and_fresh_mcp_config_defaults() {
        let dir = TempDir::new().unwrap();
        let rules = dir.path().join("GEMINI.md");
        let skill = dir.path().join("skills").join("orbitagents-orchestrator").join("SKILL.md");
        assert!(super::sync_global_auto_mcp_rule(&rules, true).unwrap());
        assert!(super::sync_global_antigravity_skill(&skill, true).unwrap());

        let rule_txt = std::fs::read_to_string(&rules).unwrap();
        assert!(rule_txt.contains("Opt-In Activation Gate"), "Rule must include Opt-In Gate");
        assert!(rule_txt.contains("DO NOT ask the user and DO NOT mention OrbitAgents"), "Rule must stay silent when OFF");
        assert!(rule_txt.contains("Ask ONCE per conversation"), "Rule must ask once when ON");
        assert!(rule_txt.contains("1-Prompt Zero-Touch Setup"), "Rule must include 1-prompt setup guidance");

        let skill_txt = std::fs::read_to_string(&skill).unwrap();
        assert!(skill_txt.contains("Opt-In Gate"), "Skill must include Opt-In Gate");
        assert!(skill_txt.contains("Full MCP Capability Map"), "Skill must include capability guide");

        // Fresh PC with no existing mcp_config.json creates modern config path
        let modern = dir.path().join("config").join("mcp_config.json");
        let legacy = dir.path().join("antigravity").join("mcp_config.json");
        let fake_exe = dir.path().join("OrbitAgents.exe");
        let res = super::auto_provision_mcp_configs_in(&[modern.clone(), legacy], &modern, &fake_exe);
        assert_eq!(res.len(), 1);
        assert!(res[0].patched);
        assert!(modern.is_file());
    }
}
