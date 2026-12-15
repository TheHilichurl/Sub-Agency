pub mod assets;

use crate::bootstrap::assets::{extract_embedded_assets, AssetExtractReport};
use crate::config::{SlotDefinition, SlotsConfig};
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

pub fn resolve_app_data_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("BLINDBOX_APP_DATA_OVERRIDE") {
        if !override_dir.trim().is_empty() {
            return PathBuf::from(override_dir.trim());
        }
    }
    #[cfg(windows)]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local.trim()).join("Sub-Agents_Bridge");
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        if !home.trim().is_empty() {
            return PathBuf::from(home.trim()).join(".blindbox-bridge");
        }
    }
    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(".blindbox_bridge")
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

pub fn auto_provision_mcp_configs(exe_path: &Path) -> Vec<McpPatchResult> {
    let mut results = Vec::new();
    for path in candidate_antigravity_mcp_paths() {
        if path.is_file() {
            results.push(patch_mcp_config_file(&path, exe_path));
        }
    }
    results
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

pub fn run_zero_touch_bootstrap(
    app_data_dir: &Path,
    exe_path: &Path,
    skip_host_provision: bool,
) -> Result<BootstrapSummary, std::io::Error> {
    let extract: AssetExtractReport = extract_embedded_assets(app_data_dir)?;
    let slots_added = provision_initial_slots(&app_data_dir.join("config"))?;
    let native_manifest_path =
        provision_native_messaging(app_data_dir, exe_path, !skip_host_provision)?;
    let mcp_snippet_path = write_mcp_snippet_file(app_data_dir, exe_path)?;
    let mcp_patched_files = if skip_host_provision {
        Vec::new()
    } else {
        auto_provision_mcp_configs(exe_path)
    };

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
