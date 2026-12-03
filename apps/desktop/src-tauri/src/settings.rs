//! What the shell remembers between runs: whether it shows its own server or a remote workspace, and which one.
//! A small JSON file in the app's config folder. Never holds a secret.

use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

/// The direct listener's default on desktops (config-and-air-gap.md section 1).
pub const LOCAL_URL: &str = "http://127.0.0.1:7337";
pub const DEFAULT_DICTATION_SHORTCUT: &str = "CommandOrControl+Shift+Space";

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    /// The shell starts its bundled server as its child; spaces stop when the shell quits. Earlier versions'
    /// modes all come back as this one (legacy.rs).
    #[serde(alias = "unset", alias = "service", alias = "app_only")]
    Local,
    /// No local server: the shell shows a remote workspace.
    Remote,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub mode: Mode,
    /// The remote workspace address, when `mode` is `Remote`.
    pub workspace_url: Option<String>,
    pub dictation_shortcut: String,
    /// The data folder and key file the server uses instead of its defaults: those of the background service an
    /// earlier version ran, once it is removed, so the organization it held carries on (legacy.rs).
    pub server_data_dir: Option<String>,
    pub server_key_file: Option<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            mode: Mode::Local,
            workspace_url: None,
            dictation_shortcut: DEFAULT_DICTATION_SHORTCUT.to_string(),
            server_data_dir: None,
            server_key_file: None,
        }
    }
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Couldn't find the app's config folder: {e}"))?;
    Ok(dir.join("shell.json"))
}

pub fn load(app: &AppHandle) -> Settings {
    path(app)
        .ok()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

/// The mode as saved, before it is read into `Mode`: "service" when an earlier version ran the server in the
/// background.
pub fn saved_mode(app: &AppHandle) -> Option<String> {
    let text = fs::read_to_string(path(app).ok()?).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value.get("mode")?.as_str().map(str::to_string)
}

fn save_at(p: &Path, settings: &Settings) -> Result<(), String> {
    if let Some(dir) = p.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;
    }
    let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    fs::write(&p, text).map_err(|e| format!("Couldn't save {}: {e}", p.display()))
}

/// Every settings mutation updates the in-memory owner and its persisted copy together.
pub fn update(
    app: &AppHandle,
    current: &Mutex<Settings>,
    change: impl FnOnce(&mut Settings),
) -> Result<(), String> {
    update_at(&path(app)?, current, change)
}

fn update_at(
    p: &Path,
    current: &Mutex<Settings>,
    change: impl FnOnce(&mut Settings),
) -> Result<(), String> {
    let mut settings = current
        .lock()
        .map_err(|_| "Settings are locked by a crash. Restart TurnPanel.")?;
    change(&mut settings);
    save_at(p, &settings)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn storage_choice_survives_an_unrelated_settings_write() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("tp-shell-settings-{}-{unique}", std::process::id()));
        let file = dir.join("shell.json");
        let current = Mutex::new(Settings::default());
        update_at(&file, &current, |s| {
            s.server_data_dir = Some("fictional-data".into());
            s.server_key_file = Some("fictional-keys/secret.key".into());
        })
        .unwrap();
        update_at(&file, &current, |s| {
            s.dictation_shortcut = "Control+Shift+D".into()
        })
        .unwrap();
        let saved: Settings = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(saved.server_data_dir.as_deref(), Some("fictional-data"));
        assert_eq!(
            saved.server_key_file.as_deref(),
            Some("fictional-keys/secret.key")
        );
        assert_eq!(saved.dictation_shortcut, "Control+Shift+D");
        assert_eq!(
            current.lock().unwrap().server_data_dir,
            saved.server_data_dir
        );
        fs::remove_dir_all(dir).unwrap();
    }
}
