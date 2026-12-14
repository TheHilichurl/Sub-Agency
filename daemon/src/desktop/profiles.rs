use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiscoveredProfile {
    pub browser: String,
    pub user_data_dir: String,
    pub profile_directory: String,
    pub display_name: String,
    pub user_name: Option<String>,
}

pub fn parse_local_state_profiles(
    browser: &str,
    user_data_dir: &Path,
    local_state_json: &str,
) -> Vec<DiscoveredProfile> {
    let Ok(val) = serde_json::from_str::<Value>(local_state_json) else {
        return Vec::new();
    };
    let Some(info_cache) = val
        .get("profile")
        .and_then(|p| p.get("info_cache"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };

    let mut out = Vec::with_capacity(info_cache.len());
    let ud = user_data_dir.to_string_lossy().to_string();
    for (dir_name, meta) in info_cache {
        let display_name = meta
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(dir_name)
            .to_string();
        let user_name = meta
            .get("user_name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        out.push(DiscoveredProfile {
            browser: browser.to_string(),
            user_data_dir: ud.clone(),
            profile_directory: dir_name.clone(),
            display_name,
            user_name,
        });
    }
    out.sort_by(|a, b| {
        a.browser
            .cmp(&b.browser)
            .then_with(|| a.profile_directory.cmp(&b.profile_directory))
    });
    out
}

pub fn discover_browser_profiles() -> Vec<DiscoveredProfile> {
    let mut results = Vec::new();
    let mut roots: Vec<(&str, PathBuf)> = Vec::new();

    #[cfg(windows)]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(local);
        roots.push(("chrome", base.join(r"Google\Chrome\User Data")));
        roots.push(("edge", base.join(r"Microsoft\Edge\User Data")));
    }

    for (browser, ud) in roots {
        let ls = ud.join("Local State");
        if ls.is_file() {
            if let Ok(txt) = std::fs::read_to_string(&ls) {
                results.extend(parse_local_state_profiles(browser, &ud, &txt));
            }
        }
    }
    results
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_chrome_local_state_info_cache() {
        let sample = r#"{
          "profile": {
            "info_cache": {
              "Default": { "name": "Personal", "user_name": "a@example.com" },
              "Profile 2": { "name": "Worker Two", "user_name": "" }
            }
          }
        }"#;
        let profiles = parse_local_state_profiles(
            "chrome",
            Path::new(r"C:\Users\Test\AppData\Local\Google\Chrome\User Data"),
            sample,
        );
        assert_eq!(profiles.len(), 2);
        assert_eq!(profiles[0].profile_directory, "Default");
        assert_eq!(profiles[0].display_name, "Personal");
        assert_eq!(profiles[0].user_name.as_deref(), Some("a@example.com"));
        assert_eq!(profiles[1].profile_directory, "Profile 2");
        assert_eq!(profiles[1].user_name, None);
    }
}
