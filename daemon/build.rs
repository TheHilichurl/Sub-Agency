use std::path::Path;

fn main() {
    let required = [
        "../extension/manifest.json",
        "../extension/selectors.json",
        "../extension/rules/asset_diet.json",
        "../extension/dist/background.js",
        "../extension/dist/content.js",
        "../config/system.toml",
        "../config/selectors.json",
    ];

    for rel in required {
        println!("cargo:rerun-if-changed={rel}");
        if !Path::new(rel).is_file() {
            panic!(
                "Missing embedded asset '{rel}'. Run `Set-Location extension; npm run build` before compiling daemon."
            );
        }
    }
}
