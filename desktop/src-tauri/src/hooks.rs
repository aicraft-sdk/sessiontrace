//! Connect / Disconnect: exactly what `sessiontrace init-hooks` does, run through the bundled engine.
//! It only edits local files (~/.claude/settings.json, ~/.cursor/hooks.json); nothing signs in anywhere.

use crate::engine::Engine;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Claude,
    Cursor,
}

impl Provider {
    pub const ALL: [Provider; 2] = [Provider::Claude, Provider::Cursor];

    pub fn parse(s: &str) -> Result<Provider, String> {
        match s {
            "claude" => Ok(Provider::Claude),
            "cursor" => Ok(Provider::Cursor),
            other => Err(format!("unknown tool \"{other}\"")),
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Provider::Claude => "claude",
            Provider::Cursor => "cursor",
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolState {
    pub id: Provider,
    pub name: &'static str,
    /// The tool looks installed on this Mac.
    pub detected: bool,
    /// What was found, for the UI ("~/.claude", "/Applications/Cursor.app").
    pub found_at: Option<String>,
    /// sessiontrace hooks are present in the tool's user settings.
    pub connected: bool,
    /// The settings file Connect writes.
    pub settings_path: Option<String>,
}

/// Where each tool leaves a trace when it is installed. Checked in order; the first hit is shown.
pub fn candidates(provider: Provider, home: &Path) -> Vec<PathBuf> {
    match provider {
        Provider::Claude => vec![
            home.join(".claude"),
            home.join(".local/bin/claude"),
            PathBuf::from("/opt/homebrew/bin/claude"),
            PathBuf::from("/usr/local/bin/claude"),
        ],
        Provider::Cursor => vec![
            PathBuf::from("/Applications/Cursor.app"),
            home.join("Applications/Cursor.app"),
            home.join(".cursor"),
        ],
    }
}

pub fn detect(provider: Provider, home: &Path) -> Option<PathBuf> {
    candidates(provider, home).into_iter().find(|p| p.exists())
}

fn tilde(p: &Path, home: &Path) -> String {
    match p.strip_prefix(home) {
        Ok(rest) => format!("~/{}", rest.display()),
        Err(_) => p.display().to_string(),
    }
}

/// Reads the hooks status from the running engine (`GET /api/hooks/status`).
pub fn status(engine: &Engine, provider: Provider, home: &Path) -> ToolState {
    let found = detect(provider, home);
    let (connected, settings_path) = engine
        .get(&format!("/api/hooks/status?provider={}&scope=user", provider.id()))
        .ok()
        .and_then(|body| serde_json::from_str::<serde_json::Value>(&body).ok())
        .map(|v| {
            (
                v.get("installed").and_then(|b| b.as_bool()).unwrap_or(false),
                v.get("settingsPath").and_then(|s| s.as_str()).map(|s| tilde(Path::new(s), home)),
            )
        })
        .unwrap_or((false, None));
    ToolState {
        id: provider,
        name: match provider {
            Provider::Claude => "Claude Code",
            Provider::Cursor => "Cursor",
        },
        detected: found.is_some(),
        found_at: found.map(|p| tilde(&p, home)),
        connected,
        settings_path,
    }
}

/// The `init-hooks` arguments for Connect (install) or Disconnect (uninstall), user scope.
pub fn init_hooks_args(provider: Provider, connect: bool, hook_command: &str) -> Vec<String> {
    let mut args = vec!["init-hooks".to_string(), "--provider".to_string(), provider.id().to_string(), "--scope".to_string(), "user".to_string()];
    if connect {
        args.push("--command".to_string());
        args.push(hook_command.to_string());
    } else {
        args.push("--uninstall".to_string());
    }
    args
}

pub fn connect(engine: &Engine, provider: Provider) -> Result<String, String> {
    let cmd = engine.paths().hook_command()?;
    let args = init_hooks_args(provider, true, &cmd);
    engine.paths().run_cli(&args.iter().map(String::as_str).collect::<Vec<_>>())
}

pub fn disconnect(engine: &Engine, provider: Provider) -> Result<String, String> {
    let args = init_hooks_args(provider, false, "");
    engine.paths().run_cli(&args.iter().map(String::as_str).collect::<Vec<_>>())
}

/// macOS runs an app opened straight from a download or a disk image from a random read-only
/// copy (App Translocation). Hooks written from there would point at a path that disappears, so
/// Connect is refused until the app is in Applications.
pub fn is_translocated(exe: &Path) -> bool {
    let s = exe.to_string_lossy();
    s.contains("/AppTranslocation/") || s.starts_with("/Volumes/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn args_for_connect_and_disconnect() {
        assert_eq!(
            init_hooks_args(Provider::Cursor, true, "\"/a/node\" \"/a/cli.js\""),
            vec!["init-hooks", "--provider", "cursor", "--scope", "user", "--command", "\"/a/node\" \"/a/cli.js\""]
        );
        assert_eq!(init_hooks_args(Provider::Claude, false, ""), vec!["init-hooks", "--provider", "claude", "--scope", "user", "--uninstall"]);
    }

    #[test]
    fn detects_from_home_traces() {
        let home = std::env::temp_dir().join(format!("st-hooks-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".cursor")).unwrap();
        let cursor = detect(Provider::Cursor, &home);
        // /Applications/Cursor.app wins when it exists on the machine running the test.
        assert!(cursor.is_some());
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        assert_eq!(detect(Provider::Claude, &home), Some(home.join(".claude")));
        assert_eq!(tilde(&home.join(".claude"), &home), "~/.claude");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn translocation() {
        assert!(is_translocated(Path::new("/private/var/folders/x/T/AppTranslocation/ABC/d/sessiontrace.app/Contents/MacOS/sessiontrace")));
        assert!(is_translocated(Path::new("/Volumes/sessiontrace/sessiontrace.app/Contents/MacOS/sessiontrace")));
        assert!(!is_translocated(Path::new("/Applications/sessiontrace.app/Contents/MacOS/sessiontrace")));
    }

    #[test]
    fn provider_ids() {
        for p in Provider::ALL {
            assert_eq!(Provider::parse(p.id()).unwrap(), p);
        }
        assert!(Provider::parse("codex").is_err());
    }
}
