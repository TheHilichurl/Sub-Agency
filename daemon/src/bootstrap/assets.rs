use crate::blindbox::compute_sha256_bytes;
use std::path::Path;

pub const EXT_MANIFEST_JSON: &[u8] = include_bytes!("../../../extension/manifest.json");
pub const EXT_SELECTORS_JSON: &[u8] = include_bytes!("../../../extension/selectors.json");
pub const EXT_ASSET_DIET_JSON: &[u8] = include_bytes!("../../../extension/rules/asset_diet.json");
pub const EXT_BACKGROUND_JS: &[u8] = include_bytes!("../../../extension/dist/background.js");
pub const EXT_CONTENT_JS: &[u8] = include_bytes!("../../../extension/dist/content.js");
pub const EXT_NET_TAP_JS: &[u8] = include_bytes!("../../../extension/dist/netTap.js");
pub const EXT_PARK_HTML: &[u8] = include_bytes!("../../../extension/park.html");
pub const CFG_SYSTEM_TOML: &[u8] = include_bytes!("../../../config/system.toml");
pub const CFG_SELECTORS_JSON: &[u8] = include_bytes!("../../../config/selectors.json");
pub const CFG_SETUP_GUIDE_HTML: &[u8] = include_bytes!("../../../config/setup-guide.html");
pub const CFG_PROVIDERS_TOML: &[u8] = include_bytes!("../../../config/providers.toml");

pub const VSCODE_EXT_PACKAGE_JSON: &[u8] = include_bytes!("../../../vscode-extension/package.json");
pub const VSCODE_EXT_ICON_SVG: &[u8] = include_bytes!("../../../vscode-extension/icon.svg");
pub const VSCODE_EXT_EXTENSION_JS: &[u8] = include_bytes!("../../../vscode-extension/extension.js");

pub fn extract_vscode_sidebar_extension(target_dir: &Path) -> Result<usize, std::io::Error> {
    std::fs::create_dir_all(target_dir)?;
    let files: &[(&str, &[u8])] = &[
        ("package.json", VSCODE_EXT_PACKAGE_JSON),
        ("icon.svg", VSCODE_EXT_ICON_SVG),
        ("extension.js", VSCODE_EXT_EXTENSION_JS),
    ];
    let mut updated = 0usize;
    for (name, bytes) in files {
        let target = target_dir.join(name);
        let expected_sha = compute_sha256_bytes(bytes);
        let matches = target
            .is_file()
            .then(|| std::fs::read(&target).ok())
            .flatten()
            .map(|cur| compute_sha256_bytes(&cur) == expected_sha)
            .unwrap_or(false);
        if !matches {
            let tmp = target.with_extension("tmp_extract");
            std::fs::write(&tmp, bytes)?;
            std::fs::rename(tmp, &target)?;
            updated += 1;
        }
    }
    Ok(updated)
}

#[derive(Debug, Default, Clone)]
pub struct AssetExtractReport {
    pub updated_files: Vec<String>,
    pub skipped_files: Vec<String>,
}

pub fn extract_embedded_assets(app_data_dir: &Path) -> Result<AssetExtractReport, std::io::Error> {
    for sub in [
        "extension/dist",
        "extension/rules",
        "config",
        "logs",
        "blindbox/jobs",
        "blindbox/locks",
    ] {
        std::fs::create_dir_all(app_data_dir.join(sub))?;
    }

    let mut report = AssetExtractReport::default();

    // Always keep extension/* and config/selectors.json synced to embedded SHA-256
    let managed_assets: &[(&str, &[u8])] = &[
        ("extension/manifest.json", EXT_MANIFEST_JSON),
        ("extension/selectors.json", EXT_SELECTORS_JSON),
        ("extension/rules/asset_diet.json", EXT_ASSET_DIET_JSON),
        ("extension/dist/background.js", EXT_BACKGROUND_JS),
        ("extension/dist/content.js", EXT_CONTENT_JS),
        ("extension/dist/netTap.js", EXT_NET_TAP_JS),
        ("extension/park.html", EXT_PARK_HTML),
        ("config/selectors.json", CFG_SELECTORS_JSON),
        ("setup-guide.html", CFG_SETUP_GUIDE_HTML),
        ("config/providers.toml", CFG_PROVIDERS_TOML),
    ];

    for (rel, bytes) in managed_assets {
        let target = app_data_dir.join(rel);
        let expected_sha = compute_sha256_bytes(bytes);
        let matches = target
            .is_file()
            .then(|| std::fs::read(&target).ok())
            .flatten()
            .map(|cur| compute_sha256_bytes(&cur) == expected_sha)
            .unwrap_or(false);

        if matches {
            report.skipped_files.push((*rel).to_string());
        } else {
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let tmp = target.with_extension("tmp_extract");
            std::fs::write(&tmp, bytes)?;
            std::fs::rename(tmp, &target)?;
            report.updated_files.push((*rel).to_string());
        }
    }

    // Write config/system.toml ONLY if missing (never overwrite user customizations!)
    let system_toml = app_data_dir.join("config/system.toml");
    if !system_toml.exists() {
        std::fs::write(&system_toml, CFG_SYSTEM_TOML)?;
        report.updated_files.push("config/system.toml".to_string());
    } else {
        report.skipped_files.push("config/system.toml".to_string());
    }

    Ok(report)
}
