//! The app's own settings, in <app config dir>/settings.json. Start at login is not stored here:
//! the autostart plugin's LaunchAgent is the single source of truth for it.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    /// The first-run screen was completed (or skipped).
    pub onboarded: bool,
    /// Check GitHub releases for a new version at startup. The only network call the app makes.
    pub check_updates: bool,
    /// Tools the user connected from the app, so their hooks follow the app if it moves.
    pub connected: Connected,
    /// The engine command the hooks were last written with (detects a moved app).
    pub hook_command: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Connected {
    pub claude: bool,
    pub cursor: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { onboarded: false, check_updates: true, connected: Connected::default(), hook_command: None }
    }
}

impl Connected {
    pub fn set(&mut self, provider: crate::hooks::Provider, on: bool) {
        match provider {
            crate::hooks::Provider::Claude => self.claude = on,
            crate::hooks::Provider::Cursor => self.cursor = on,
        }
    }
}

pub fn path(config_dir: &Path) -> PathBuf {
    config_dir.join("settings.json")
}

/// A missing or unreadable file is the defaults: settings never stop the app from starting.
pub fn load(config_dir: &Path) -> Settings {
    fs::read_to_string(path(config_dir))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn save(config_dir: &Path, settings: &Settings) -> std::io::Result<()> {
    fs::create_dir_all(config_dir)?;
    let tmp = config_dir.join("settings.json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(settings)? + "\n")?;
    fs::rename(tmp, path(config_dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_when_missing_or_broken() {
        let dir = std::env::temp_dir().join(format!("st-settings-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(load(&dir), Settings::default());
        fs::create_dir_all(&dir).unwrap();
        fs::write(path(&dir), "{not json").unwrap();
        assert_eq!(load(&dir), Settings::default());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn round_trips_and_fills_new_fields() {
        let dir = std::env::temp_dir().join(format!("st-settings-rt-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut s = Settings::default();
        s.onboarded = true;
        s.connected.claude = true;
        save(&dir, &s).unwrap();
        assert_eq!(load(&dir), s);
        fs::write(path(&dir), r#"{"onboarded":true}"#).unwrap();
        let partial = load(&dir);
        assert!(partial.onboarded && partial.check_updates && !partial.connected.cursor);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn update_checks_default_on() {
        assert!(Settings::default().check_updates);
    }
}
