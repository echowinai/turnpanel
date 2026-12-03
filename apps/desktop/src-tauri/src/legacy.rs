//! Cleans up after versions that could run the server as a background service and open at login
//! (distribution.md section 2). An update leaves both behind: the service keeps an old server on the
//! local port, so the updated app would show it instead of its own. The first launch that finds them
//! removes them, with one admin prompt for the service; a cancelled prompt asks again next launch.

use std::{
    path::{Path, PathBuf},
    process::Command,
};

const MAC_LABEL: &str = "com.turnpanel.server";
const MAC_PLIST: &str = "/Library/LaunchDaemons/com.turnpanel.server.plist";
const MAC_DATA: &str = "/Library/Application Support/TurnPanel";
const MAC_KEYS: &str = "/Library/Application Support/TurnPanel-keys";
const MAC_LOGS: &str = "/Library/Logs/TurnPanel";
const MAC_SERVICE_USER: &str = "_turnpanel";
const WIN_SERVICE: &str = "TurnPanel";
const WIN_RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

/// The service's data folder and key file, for the app's own server to carry on with.
pub struct ServiceData {
    pub data_dir: String,
    pub key_file: Option<String>,
}

/// A command with no console window flashing up on Windows.
fn quiet(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn win_program_data() -> PathBuf {
    PathBuf::from(std::env::var("ProgramData").unwrap_or_else(|_| r"C:\ProgramData".into()))
}

pub fn service_installed() -> bool {
    if cfg!(target_os = "macos") {
        return Path::new(MAC_PLIST).exists();
    }
    if cfg!(windows) {
        return quiet("sc")
            .args(["query", WIN_SERVICE])
            .output()
            .is_ok_and(|o| o.status.success());
    }
    false
}

/// Where the service kept its organization, when it has one.
pub fn service_data() -> Option<ServiceData> {
    let (data, key) = if cfg!(target_os = "macos") {
        (
            PathBuf::from(MAC_DATA),
            Path::new(MAC_KEYS).join("secret.key"),
        )
    } else if cfg!(windows) {
        let base = win_program_data();
        (
            base.join("TurnPanel"),
            base.join("TurnPanel-keys").join("secret.key"),
        )
    } else {
        return None;
    };
    data.join("cluster.db").exists().then(|| ServiceData {
        data_dir: data.to_string_lossy().into_owned(),
        key_file: key.exists().then(|| key.to_string_lossy().into_owned()),
    })
}

/// Single-quotes a value for /bin/sh.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Escapes a value for use inside an AppleScript string literal.
fn applescript_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

/// Single-quotes a value for PowerShell.
fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Stops and removes the service, and gives its data folder to the person using the app, so it is theirs to keep
/// using or delete. Nothing in the folder is deleted.
pub fn remove_service() -> Result<(), String> {
    if cfg!(target_os = "macos") {
        let user = std::env::var("USER").map_err(|_| "Couldn't tell who is signed in.")?;
        let q = sh_quote(&user);
        let folders = [MAC_DATA, MAC_KEYS, MAC_LOGS]
            .iter()
            .map(|f| sh_quote(f))
            .collect::<Vec<_>>()
            .join(" ");
        let script = format!(
            "launchctl bootout system/{MAC_LABEL} 2>/dev/null; rm -f {plist}; \
             for f in {folders}; do [ -e \"$f\" ] && chown -R {q}:\"$(id -gn {q})\" \"$f\"; done; \
             dscl . -delete /Users/{MAC_SERVICE_USER} 2>/dev/null; dscl . -delete /Groups/{MAC_SERVICE_USER} 2>/dev/null; true",
            plist = sh_quote(MAC_PLIST),
        );
        let osa = format!(
            "do shell script \"{}\" with administrator privileges with prompt \"TurnPanel no longer runs in the background. Allow it to remove the background service an earlier version installed. Your work is kept.\"",
            applescript_escape(&script)
        );
        let out = quiet("osascript")
            .args(["-e", &osa])
            .output()
            .map_err(|e| format!("Couldn't ask for permission: {e}"))?;
        return finished(out);
    }
    if cfg!(windows) {
        let user = match (std::env::var("USERDOMAIN"), std::env::var("USERNAME")) {
            (Ok(domain), Ok(name)) => format!("{domain}\\{name}"),
            (_, Ok(name)) => name,
            _ => return Err("Couldn't tell who is signed in.".into()),
        };
        let base = win_program_data();
        let data = base.join("TurnPanel");
        let keys = base.join("TurnPanel-keys");
        let wrapper = data.join("turnpanel-service.exe");
        let script = format!(
            "$w = {w}\r\n\
             if (Test-Path $w) {{ & $w stop; & $w uninstall }} else {{ sc.exe stop {WIN_SERVICE}; sc.exe delete {WIN_SERVICE} }}\r\n\
             Remove-Item (Join-Path {d} 'turnpanel-service*') -Force -ErrorAction SilentlyContinue\r\n\
             foreach ($f in @({d}, {k})) {{ if (Test-Path $f) {{ icacls $f /grant ({u} + ':(OI)(CI)F') /T | Out-Null }} }}\r\n",
            w = ps_quote(&wrapper.to_string_lossy()),
            d = ps_quote(&data.to_string_lossy()),
            k = ps_quote(&keys.to_string_lossy()),
            u = ps_quote(&user),
        );
        let file = std::env::temp_dir().join("turnpanel-remove-service.ps1");
        std::fs::write(&file, script).map_err(|e| format!("Couldn't write {}: {e}", file.display()))?;
        let cmd = format!(
            "Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',{}",
            ps_quote(&file.to_string_lossy())
        );
        let out = quiet("powershell")
            .args(["-NoProfile", "-Command", &cmd])
            .output()
            .map_err(|e| format!("Couldn't ask for permission: {e}"));
        let _ = std::fs::remove_file(&file);
        return finished(out?);
    }
    Ok(())
}

fn finished(out: std::process::Output) -> Result<(), String> {
    let text = String::from_utf8_lossy(&out.stderr);
    if text.contains("User canceled") || text.contains("-128") || text.contains("canceled by the user") {
        return Err("The permission request was cancelled, so the old background service is still there.".into());
    }
    if service_installed() {
        return Err(format!(
            "The old background service couldn't be removed: {}",
            text.trim()
        ));
    }
    Ok(())
}

/// Removes the start-at-login entry the old app wrote (it launched with --hidden). Needs no admin.
pub fn remove_login_item(home: Option<&Path>) {
    if cfg!(target_os = "macos") {
        let Some(home) = home else { return };
        let agent = home.join("Library").join("LaunchAgents").join("TurnPanel.plist");
        if std::fs::read_to_string(&agent).is_ok_and(|t| t.contains("--hidden")) {
            let _ = std::fs::remove_file(&agent);
        }
    } else if cfg!(windows) {
        let found = quiet("reg")
            .args(["query", WIN_RUN_KEY, "/v", "TurnPanel"])
            .output()
            .is_ok_and(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).contains("--hidden"));
        if found {
            let _ = quiet("reg")
                .args(["delete", WIN_RUN_KEY, "/v", "TurnPanel", "/f"])
                .output();
        }
    }
}
