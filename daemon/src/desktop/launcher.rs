use crate::config::{SlotDefinition, SystemConfig};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use thiserror::Error;

const FORBIDDEN_CDP_FLAGS: &[&str] = &[
    "--remote-debugging-port",
    "--remote-debugging-pipe",
    "--enable-automation",
    "chromedriver",
];

#[derive(Debug, Error)]
pub enum LauncherError {
    #[error("forbidden CDP/WebDriver flag detected: {0}")]
    ForbiddenCdpFlag(String),
    #[error("no Google Chrome executable found; configure browser_executable in system.toml")]
    BrowserNotFound,
    #[error("failed to launch browser process: {0}")]
    Spawn(#[from] std::io::Error),
}

#[derive(Debug, Clone)]
pub struct BrowserLaunchSpec {
    pub executable: PathBuf,
    pub args: Vec<String>,
}

pub struct BrowserLauncher;

impl BrowserLauncher {
    pub fn detect_browser_executable(configured: &str) -> Result<PathBuf, LauncherError> {
        if !configured.trim().is_empty() {
            let p = PathBuf::from(configured.trim());
            if p.exists() {
                return Ok(p);
            }
            return Err(LauncherError::BrowserNotFound);
        }

        #[cfg(windows)]
        {
            let candidates = [
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
            ];
            for c in candidates {
                let p = PathBuf::from(c);
                if p.exists() {
                    return Ok(p);
                }
            }
            if let Ok(local) = std::env::var("LOCALAPPDATA") {
                let p = PathBuf::from(local).join(r"Google\Chrome\Application\chrome.exe");
                if p.exists() {
                    return Ok(p);
                }
            }
        }

        #[cfg(not(windows))]
        {
            for c in ["google-chrome", "chromium", "chromium-browser"] {
                let p = PathBuf::from(format!("/usr/bin/{c}"));
                if p.exists() {
                    return Ok(p);
                }
            }
        }

        Err(LauncherError::BrowserNotFound)
    }

    pub fn default_chrome_user_data_dir() -> Option<PathBuf> {
        #[cfg(windows)]
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let p = PathBuf::from(local).join(r"Google\Chrome\User Data");
            return Some(p);
        }
        #[cfg(not(windows))]
        if let Ok(home) = std::env::var("HOME") {
            return Some(PathBuf::from(home).join(".config/google-chrome"));
        }
        None
    }

    pub fn validate_launch_args(args: &[String]) -> Result<(), LauncherError> {
        for arg in args {
            let lower = arg.to_ascii_lowercase();
            for forbidden in FORBIDDEN_CDP_FLAGS {
                if lower.contains(forbidden) {
                    return Err(LauncherError::ForbiddenCdpFlag(arg.clone()));
                }
            }
        }
        Ok(())
    }

    pub fn build_launch_args(
        sys: &SystemConfig,
        user_data_dir: &Path,
        extension_dir: &Path,
        slot: &SlotDefinition,
    ) -> Result<Vec<String>, LauncherError> {
        let width = sys.window_width.max(1280);
        let height = sys.window_height.max(800);

        let mut args = vec![
            format!("--user-data-dir={}", user_data_dir.display()),
            format!("--profile-directory={}", slot.profile_directory),
            format!("--window-size={width},{height}"),
            "--new-window".to_string(),
            "--no-first-run".to_string(),
            "--no-default-browser-check".to_string(),
            "--hide-crash-restore-bubble".to_string(),
            "--disable-backgrounding-occluded-windows".to_string(),
            "--disable-renderer-backgrounding".to_string(),
            "--disable-background-timer-throttling".to_string(),
            "--disable-background-networking".to_string(),
            "--disable-component-update".to_string(),
            "--disable-default-apps".to_string(),
            "--disable-domain-reliability".to_string(),
            "--disable-sync".to_string(),
            "--disable-breakpad".to_string(),
            "--metrics-recording-only".to_string(),
            "--mute-audio".to_string(),
            "--disable-features=Translate,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,AutofillServerCommunication,BackForwardCache,CalculateNativeWinOcclusion".to_string(),
        ];
        if sys.zero_dom_mode {
            // Keep 512 MB V8 headroom without `--disable-gpu` so Gemini 4 React/StyleX tabs
            // (Neon / Helium High) use normal compositor flushing instead of stalled SwiftShader CPU rendering.
            args.push("--js-flags=--max-old-space-size=512".to_string());
        }
        if sys.use_load_extension_flag {
            args.push(format!("--load-extension={}", extension_dir.display()));
        }
        if sys.zero_dom_mode {
            // Start parked on our 0-network static extension page (`[OrbitWorker]` title, ~0 MB Gemini RAM)
            // which ALWAYS boots/wakes the unpacked MV3 Service Worker (unlike `data:text/html`!).
            args.push(format!(
                "chrome-extension://{}/park.html",
                crate::native_msg::PINNED_EXTENSION_ID
            ));
        } else if let Some(url) = &slot.target_url {
            let trimmed = url.trim();
            if !trimmed.is_empty() {
                args.push(Self::with_orbit_worker_hash(trimmed));
            }
        }
        Self::validate_launch_args(&args)?;
        Ok(args)
    }

    /// Launches a single enabled Google Chrome profile into the shared Chrome user-data-dir process.
    pub fn launch_single_profile(
        sys: &SystemConfig,
        user_data_dir: &Path,
        extension_dir: &Path,
        slot: &SlotDefinition,
        extra_urls: &[String],
    ) -> Result<Child, LauncherError> {
        let exe = Self::detect_browser_executable(&sys.browser_executable)?;
        let mut args = Self::build_launch_args(sys, user_data_dir, extension_dir, slot)?;
        for url in extra_urls {
            if !url.trim().is_empty() {
                args.push(url.trim().to_string());
            }
        }
        Self::validate_launch_args(&args)?;
        Ok(Command::new(&exe).args(&args).spawn()?)
    }

    /// Launches a guided onboarding Chrome window for one profile (1280x720, zero CDP flags).
    pub fn launch_setup_chrome(
        sys: &SystemConfig,
        user_data_dir: &Path,
        profile_directory: &str,
        urls: &[String],
    ) -> Result<Child, LauncherError> {
        let exe = Self::detect_browser_executable(&sys.browser_executable)?;
        let width = sys.window_width.max(1280);
        let height = sys.window_height.max(800);
        let mut args = vec![
            format!("--user-data-dir={}", user_data_dir.display()),
            format!("--profile-directory={}", profile_directory.trim()),
            format!("--window-size={width},{height}"),
            "--new-window".to_string(),
            "--no-first-run".to_string(),
            "--no-default-browser-check".to_string(),
            "--disable-fre".to_string(),
            "--no-service-autorun".to_string(),
            "--hide-crash-restore-bubble".to_string(),
        ];
        for url in urls {
            if !url.trim().is_empty() {
                args.push(url.trim().to_string());
            }
        }
        Self::validate_launch_args(&args)?;
        Ok(Command::new(&exe).args(&args).spawn()?)
    }

    /// Launches the primary shared Chromium process for the first enabled slot,
    /// then opens additional enabled profile windows into that same Chromium process.
    pub fn launch_shared_profiles(
        sys: &SystemConfig,
        user_data_dir: &Path,
        extension_dir: &Path,
        slots: &[SlotDefinition],
    ) -> Result<Vec<Child>, LauncherError> {
        let exe = Self::detect_browser_executable(&sys.browser_executable)?;
        let enabled: Vec<&SlotDefinition> = slots.iter().filter(|s| s.enabled).collect();
        let mut children = Vec::with_capacity(enabled.len());

        for (idx, slot) in enabled.iter().enumerate() {
            let args = Self::build_launch_args(sys, user_data_dir, extension_dir, slot)?;
            let child = Command::new(&exe).args(&args).spawn()?;
            children.push(child);
            if idx == 0 {
                // Give primary browser process brief head start to claim the user-data-dir singleton
                std::thread::sleep(std::time::Duration::from_millis(400));
            }
        }
        Ok(children)
    }

    pub fn with_orbit_worker_hash(url: &str) -> String {
        let trimmed = url.trim();
        if trimmed.is_empty() || trimmed.contains("orbit_worker=") {
            return trimmed.to_string();
        }
        if trimmed.contains('#') {
            format!("{trimmed}&orbit_worker=1")
        } else {
            format!("{trimmed}#orbit_worker=1")
        }
    }
}
