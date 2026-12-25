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
    let fallback = candidates
        .get(1)
        .cloned()
        .or_else(|| candidates.first().cloned())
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

**Role Split (CRITICAL):**
- **In Antigravity IDE (`blindbox-broker` MCP):** **Antigravity itself IS the Orchestrator.** Use `blindbox-broker.spawn_agents` ONLY to spawn **focused, flat Chrome sub-agent workers** (`is_orchestrator: false` by default — do NOT nest a second Web Orchestrator inside spawned workers unless the user explicitly asks). Antigravity owns the plan, decomposes work into clean slices, and reviews compact receipts.
- **In VS Code Extension (`OrbitAgents` Sidebar):** Runs in **Web Orchestrator** mode by default (a web Lead agent decomposes large tasks via `<spawn_worker>` to keep chat context clean).

When starting any multi-file implementation, refactoring, code review, architecture, debugging, or parallel sub-agent task in ANY workspace:
1. Call `blindbox-broker.list_capabilities` first (`OrbitAgents` runs in the background automatically even when its GUI window is closed).
2. If `app_active == true`, `master_switch == true`, `auto_mcp_delegation == true`, and `total_slots > 0`:
   - Activate the companion skill `orbitagents-orchestrator` (`~/.gemini/config/skills/orbitagents-orchestrator/SKILL.md`) for sub-agent decomposition, model/provider routing, soft quota cushion priority (`5h > 15%` & `weekly > 30%`), and failure recovery playbooks.
   - Act as an **ultra-thin Antigravity Orchestrator**: use `blindbox-broker.scan_workspace` when needed, split the task into clean independent slices with disjoint `write_files`, and spawn Chrome worker sub-agents via `blindbox-broker.spawn_agents` (`wait: true`, `is_orchestrator: false`) instead of built-in `invoke_subagent` or writing all code yourself.
   - **Per-Task Accessible Model Control:** Freely select `model` (`model_override`), `provider` (`gemini` | `claude` | `deepseek`), and `effort` (`Low` | `Medium` | `High` | `Max` | `Extended`) from any unlocked (`locked == false`) model on connected providers in `list_capabilities.available_models` & `provider_matrix`, honoring any user-requested model switch.
   - Always pass canonical relative paths/globs in `read_files` / `write_files` (Pass-by-Reference; never paste full files) and supply `verify_cmd` whenever applicable.
   - In **`autonomous_crud`** mode, Chrome workers apply scoped CRUD with auto-backup in `<workspace>/agent-workspace/backups/` and self-fix `verify_cmd` failures, returning compact receipts (`applied_files`, `backup_id`, `verify_status`, `summary`). Do NOT re-read full generated files or re-emit worker code — review receipts and use `rollback_blindbox` if needed (`apply_blindbox` + `release_lock` in `staged` mode).
   - **Workspace hygiene:** Keep internal plans/scratch/backups inside `<workspace>/agent-workspace/`; place ONLY final deliverables outside it.
3. If `app_active == false` or `auto_mcp_delegation == false` or `total_slots == 0`: proceed normally with standard IDE tools.
<!-- SUB_AGENTS_BRIDGE_AUTO_MCP_END -->"#;

pub const ORBITAGENTS_SKILL_MARKER: &str = "<!-- ORBITAGENTS_MANAGED_SKILL -->";

const ORBITAGENTS_SKILL_BODY: &str = r#"---
name: orbitagents-orchestrator
description: >-
  Companion playbook for Antigravity IDE using OrbitAgents (blindbox-broker MCP).
  Antigravity acts as the Orchestrator and spawns focused Chrome worker sub-agents
  in parallel for multi-file coding, refactoring, debugging, and code review.
---

<!-- ORBITAGENTS_MANAGED_SKILL -->
# OrbitAgents Sub-Agent Spawning Playbook (Antigravity IDE)

Use this skill alongside the global `OrbitAgents` rule whenever `blindbox-broker.list_capabilities` reports `app_active == true`, `master_switch == true`, `auto_mcp_delegation == true`, and `total_slots > 0`.

## 0. Architecture Role Split
- **Antigravity IDE (You):** You ARE the Orchestrator. You plan once, split work into clean independent slices, spawn flat Chrome worker sub-agents via `blindbox-broker.spawn_agents` (`is_orchestrator: false` — never nest a second Web Orchestrator inside a worker unless explicitly asked), and verify compact receipts. This keeps Antigravity's main context clean and avoids slow nested delegation.
- **VS Code Extension (`OrbitAgents` Sidebar):** Separate client that defaults to **Web Orchestrator** mode on Chrome web tabs so standalone VS Code users get automatic task splitting and clean rolling context.

## 1. Pre-Flight Pool Audit
1. Call `blindbox-broker.list_capabilities` once at task start.
2. Inspect:
   - `available_models`: unlocked (`locked == false`) models per provider (`gemini`, `claude`, `deepseek`) and their supported `efforts`.
   - `provider_matrix`: which providers are `CONNECTED` vs `LOGIN_REQUIRED` per Chrome profile.
   - `slots_info` / `quota_by_model`: remaining 5h & weekly quota percentages.
   - **Soft Quota Cushion Priority (handled automatically by the daemon):** Across `Sticky Session` (default), `Drain One-by-One`, and `Round-Robin`, the broker prioritizes healthy accounts with **`5h > 15%` AND `weekly > 30%`** first, and softly falls back to cushion accounts (`> 0%`) only when no Tier-0 account remains — never hard-blocking.
3. If the target repository is unfamiliar or large, call `blindbox-broker.scan_workspace` once (do not manually `list_dir` dozens of folders).

## 2. Per-Task Model, Provider & Effort Routing
You may choose any unlocked model/provider/effort on connected slots per sub-agent in `spawn_agents` / `dispatch_blindbox`:
- **User-requested model/provider:** Always honor the exact accessible model/provider/effort requested by the user.
- **Complex architecture, multi-file debugging, deep review:** Prefer high-capability unlocked models (`Neon (High)`, `Carbon`, `Sonnet 5.6 (High)`, `Claude Opus 4 (Max)`, `DeepSeek R1`).
- **Fast parallel edits, focused refactors, tests, discovery:** Prefer fast unlocked models (`Helium (Medium/High)`, `Haiku 5.5`, `DeepSeek V3`).
- Never request a `locked == true` model or a `LOGIN_REQUIRED` provider.

## 3. Parallel Slice Decomposition & Disjoint Write Scopes
- Split independent modules/files across multiple flat sub-agents (`is_orchestrator: false`) in a single `spawn_agents` (`wait: true`) call so Chrome profiles execute in parallel with anti-burst pacing.
- **Disjoint `write_files`:** Give each parallel sub-agent non-overlapping `write_files` paths or globs (e.g., `["daemon/src/config/**"]` vs `["extension/src/**"]`) to eliminate `LOCK_WAIT` contention.
- **Pass-by-Reference:** Pass canonical relative paths in `read_files` / `write_files`. Never inline full source files into `task` prompts.
- **Verification:** Attach `verify_cmd` (e.g., `cargo check`, `npm --prefix extension run test`, `npx tsc --noEmit`) whenever the sub-agent edits compilable/testable code.

## 4. High-Reliability Sub-Agent Prompting
Each sub-agent `task` string should be concise, self-contained, and concrete:
- Exact slice goal, shared interface contracts (paths/signatures/routes), and acceptance criteria.
- Target files/symbols to inspect or modify.
- Expected verification command or test assertions.
- Note that Chrome sub-agents already have full local XML tools (`<read_file>`, `<grep_search>`, `<run_cmd>`, `<blindbox_ops>`) — never tell them to "output code in chat for me to copy".

## 5. Receipt-First Review & Failure Recovery
- In `autonomous_crud` mode, inspect compact receipts (`applied_files`, `backup_id`, `verify_status`, `summary`). Do NOT re-read entire unchanged files or re-write worker edits manually.
- In `staged` mode, review `read_summary` / `apply_blindbox(dry_run: true)`, then call `apply_blindbox(dry_run: false)` and `release_lock`.
- **Error recovery:**
  - `MISSING_CONTEXT`: re-dispatch with the missing relative paths added to `read_files`.
  - `TOOL_TURN_LIMIT_EXCEEDED` / `TOOL_SYNTAX_ERROR`: split the task into smaller, focused parallel slices with explicit `read_files`.
  - Unwanted or broken edits: call `blindbox-broker.rollback_blindbox` with the job's `job_id` to restore pre-write backups from `<workspace>/agent-workspace/backups/`.

## 6. Workspace Hygiene
- Store internal plans, scratch artifacts, and backups inside `<workspace>/agent-workspace/`.
- Place ONLY final user-facing deliverables outside `agent-workspace/`.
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
}
