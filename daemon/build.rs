use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=assets/orbitagents.rc");
    println!("cargo:rerun-if-changed=assets/orbitagents.ico");
    // Ensure Cargo ALWAYS recompiles `blindbox_broker` lib whenever embedded extension/config/VS Code assets change!
    for rel in [
        "../extension/manifest.json",
        "../extension/selectors.json",
        "../extension/rules/asset_diet.json",
        "../extension/dist/background.js",
        "../extension/dist/content.js",
        "../extension/dist/netTap.js",
        "../extension/dist/bundle_nonce.txt",
        "../config/system.toml",
        "../config/selectors.json",
        "../config/setup-guide.html",
        "../config/providers.toml",
        "../vscode-extension/package.json",
        "../vscode-extension/icon.svg",
        "../vscode-extension/extension.js",
    ] {
        println!("cargo:rerun-if-changed={rel}");
    }
    let manifest_dir_early = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let nonce_path = manifest_dir_early
        .join("..")
        .join("extension")
        .join("dist")
        .join("bundle_nonce.txt");
    let ext_bundle_nonce = std::fs::read_to_string(&nonce_path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_string());
    println!("cargo:rustc-env=ORBIT_EXT_BUNDLE_NONCE={ext_bundle_nonce}");

    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let rc_path = manifest_dir.join("assets").join("orbitagents.rc");
    if !rc_path.is_file() {
        return;
    }

    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if target_env == "gnu" {
        let obj_path = out_dir.join("orbitagents_res.o");
        let status = Command::new("windres")
            .arg(&rc_path)
            .arg("-O")
            .arg("coff")
            .arg("-o")
            .arg(&obj_path)
            .status();
        if let Ok(st) = status {
            if st.success() {
                println!("cargo:rustc-link-arg={}", obj_path.display());
            }
        }
    } else if target_env == "msvc" {
        let res_path = out_dir.join("orbitagents.res");
        let status = Command::new("rc")
            .arg("/fo")
            .arg(&res_path)
            .arg(&rc_path)
            .status();
        if let Ok(st) = status {
            if st.success() {
                println!("cargo:rustc-link-arg={}", res_path.display());
            }
        }
    }
}
