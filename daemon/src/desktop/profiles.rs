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
    #[serde(default)]
    pub gaia_name: Option<String>,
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
        let gaia_name = meta
            .get("gaia_name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                meta.get("gaia_given_name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
            })
            .map(str::to_string);
        out.push(DiscoveredProfile {
            browser: browser.to_string(),
            user_data_dir: ud.clone(),
            profile_directory: dir_name.clone(),
            display_name,
            user_name,
            gaia_name,
        });
    }
    out.sort_by(|a, b| {
        a.browser
            .cmp(&b.browser)
            .then_with(|| a.profile_directory.cmp(&b.profile_directory))
    });
    out
}

pub fn discover_chrome_profiles_in(user_data_dir: &Path) -> Vec<DiscoveredProfile> {
    let ls = user_data_dir.join("Local State");
    if ls.is_file() {
        if let Ok(txt) = std::fs::read_to_string(&ls) {
            return parse_local_state_profiles("chrome", user_data_dir, &txt);
        }
    }
    Vec::new()
}

pub fn discover_browser_profiles() -> Vec<DiscoveredProfile> {
    let mut results = Vec::new();
    #[cfg(windows)]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let chrome_ud = PathBuf::from(local).join(r"Google\Chrome\User Data");
        results.extend(discover_chrome_profiles_in(&chrome_ud));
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
