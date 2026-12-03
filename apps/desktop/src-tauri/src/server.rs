//! Talking to the local server: is it up, and starting it
//! as a child process and stopping it when the shell quits.

use crate::settings::Settings;
use std::{
    fs::{self, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

/// Where the release build puts the server, and Node runtime
/// (apps/desktop/README.md). Under `cargo tauri dev` there is none and the person runs the server themselves.
pub fn resources(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().resource_dir().ok()?.join("resources");
    dir.join("server")
        .join("dist")
        .join("main.js")
        .exists()
        .then_some(dir)
}

/// True when the server answers its health route. A plain HTTP/1.0 request keeps the shell free of an HTTP client.
pub fn is_up(addr: &str) -> bool {
    let Ok(sock) = addr.parse::<SocketAddr>() else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&sock, Duration::from_millis(800)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let request =
        format!("GET /api/v1/health HTTP/1.0\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut head = [0u8; 16];
    let n = stream.read(&mut head).unwrap_or(0);
    std::str::from_utf8(&head[..n]).is_ok_and(|s| s.contains(" 200"))
}

/// The server started by "run only while the app is open".
#[derive(Default)]
pub struct ServerChild(pub Mutex<Option<Child>>, pub Mutex<Startup>);

#[derive(Default, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Startup {
    pub error: Option<String>,
    pub exit_code: Option<i32>,
    pub retries: u8,
    pub ready: bool,
    #[serde(skip)]
    pub stopping: bool,
    #[serde(skip)]
    pub preparing: bool,
}

pub fn log_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("server.log"))
}

pub fn log_tail(app: &AppHandle) -> String {
    let Ok(path) = log_path(app) else {
        return String::new();
    };
    let Ok(mut file) = fs::File::open(path) else {
        return String::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let _ = file.seek(SeekFrom::Start(len.saturating_sub(8192)));
    let mut bytes = Vec::new();
    let _ = file.take(8192).read_to_end(&mut bytes);
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Prefer the exception message over the stack frames that follow it.
pub fn last_error(tail: &str) -> String {
    let attempt = tail.rsplit("\nStarting TurnPanel ").next().unwrap_or(tail);
    let lines: Vec<&str> = attempt
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    lines
        .iter()
        .rev()
        .find(|line| {
            line.contains("Error:") || line.contains("Error [") || line.starts_with("error:")
        })
        .or_else(|| lines.iter().rev().find(|line| !line.starts_with("at ")))
        .copied()
        .unwrap_or("No server output was captured. Open logs for details.")
        .to_string()
}

/// The exit code with which the server asks to be started again (apps/server/src/main.ts): a setup restore is
/// staged and goes in place at the next start (backups.md section 7.4). A service manager restarts it as a failure;
/// this app restarts it at once, without counting it as a crash.
pub const RESTART_EXIT_CODE: i32 = 75;

/// True when the child has exited asking to be started again. The exited child is cleared, along with any exit the
/// splash recorded, so the next start is a fresh one. Not while quitting, restarting or preparing storage: those
/// own the child.
pub fn take_restart_request(state: &ServerChild) -> bool {
    let Ok(mut guard) = state.0.lock() else {
        return false;
    };
    if state
        .1
        .lock()
        .map(|s| s.stopping || s.preparing)
        .unwrap_or(true)
    {
        return false;
    }
    let Some(child) = guard.as_mut() else {
        return false;
    };
    if !matches!(child.try_wait(), Ok(Some(status)) if status.code() == Some(RESTART_EXIT_CODE)) {
        return false;
    }
    *guard = None;
    if let Ok(mut status) = state.1.lock() {
        status.error = None;
        status.exit_code = None;
    }
    true
}

/// Poll exits before probing health so a crash is visible on the next splash tick. An exit asking for a restart
/// is not a crash: the shell starts the server again (`take_restart_request`).
pub fn startup(state: &ServerChild) -> Startup {
    if state.1.lock().map(|s| s.preparing).unwrap_or(false) {
        return state.1.lock().map(|s| s.clone()).unwrap_or_default();
    }
    if let Ok(mut guard) = state.0.lock()
        && let Some(child) = guard.as_mut()
    {
        let error = match child.try_wait() {
            Ok(Some(status)) if status.code() == Some(RESTART_EXIT_CODE) => None,
            Ok(Some(status)) => Some((status.code(), format!("The server exited ({status})."))),
            Err(e) => Some((None, format!("Could not check the server process: {e}"))),
            Ok(None) => None,
        };
        if let Some((code, error)) = error
            && let Ok(mut status) = state.1.lock()
        {
            status.exit_code = code;
            status.error = Some(error);
        }
    }
    state.1.lock().map(|s| s.clone()).unwrap_or_default()
}

/// Whose server answers on the local port (distribution.md section 2). The window shows only the app's own: a
/// leftover background service, a server started by hand or a developer's would otherwise show its own sign-in
/// page, which TurnPanel Personal never has.
#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalServer {
    /// Nothing answers yet.
    Down,
    /// The server this app started answers.
    Ours,
    /// Something else holds the port.
    Other,
}

/// The process id of the child, while it runs.
pub fn child_pid(state: &ServerChild) -> Option<u32> {
    let mut guard = state.0.lock().ok()?;
    let child = guard.as_mut()?;
    matches!(child.try_wait(), Ok(None)).then(|| child.id())
}

/// Who answers on `addr`. With no bundled server (a build from source) whatever answers is the one to show.
pub fn local_server(addr: &str, state: &ServerChild, bundled: bool) -> LocalServer {
    if !is_up(addr) {
        // A non-HTTP program holding the port also prevents startup.
        let port = addr
            .rsplit(':')
            .next()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        if bundled
            && let Some(pid) = listening_pid(port)
            && Some(pid) != child_pid(state)
        {
            return LocalServer::Other;
        }
        return LocalServer::Down;
    }
    if !bundled {
        return LocalServer::Ours;
    }
    let Some(ours) = child_pid(state) else {
        return LocalServer::Other;
    };
    let port = addr
        .rsplit(':')
        .next()
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(0);
    match listening_pid(port) {
        Some(pid) if pid == ours => LocalServer::Ours,
        Some(_) => LocalServer::Other,
        // Nothing to ask which process listens: a child still running is taken as the one answering.
        None => LocalServer::Ours,
    }
}

/// The process listening on `port` on this machine: the TCP table on Windows, lsof on macOS and Linux.
pub fn listening_pid(port: u16) -> Option<u32> {
    #[cfg(windows)]
    {
        windows_tcp::listening_pid(port)
    }
    #[cfg(not(windows))]
    {
        let out = Command::new("lsof")
            .args(["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-t"])
            .output()
            .ok()?;
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .next()?
            .trim()
            .parse()
            .ok()
    }
}

/// Windows reads the TCP table itself (GetExtendedTcpTable, the table netstat prints) instead of parsing netstat.
/// Windows 11 26H2 reports a listening socket in an undefined state (0: neither LISTEN nor CLOSED), which netstat
/// leaves out of its output, so no line ever said LISTENING and the shell took every server for its own. A listener is
/// the row on the port with no remote end, whatever its state says; a connection accepted on the port has a remote
/// port. Reading the table also spares a netstat process on every splash tick.
#[cfg(windows)]
mod windows_tcp {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6TABLE_OWNER_PID, MIB_TCP_STATE_LISTEN, MIB_TCPTABLE_OWNER_PID,
        TCP_TABLE_OWNER_PID_ALL,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};

    /// One row of either table: local port, remote port, state and owning process.
    struct Row {
        local_port: u16,
        remote_port: u16,
        state: u32,
        pid: u32,
    }

    /// Ports are stored in network byte order in the low 16 bits.
    fn port(raw: u32) -> u16 {
        u16::from_be((raw & 0xffff) as u16)
    }

    /// The table for one address family. `u32` storage keeps the rows aligned.
    fn table(family: u16) -> Vec<u32> {
        const NO_ERROR: u32 = 0;
        const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
        let mut size: u32 = 0;
        // The first call sizes the table; it can grow before the next, so ask a few times.
        for _ in 0..4 {
            let mut buffer = vec![0u32; (size as usize).div_ceil(4)];
            let result = unsafe {
                GetExtendedTcpTable(
                    buffer.as_mut_ptr().cast(),
                    &mut size,
                    0,
                    u32::from(family),
                    TCP_TABLE_OWNER_PID_ALL,
                    0,
                )
            };
            match result {
                NO_ERROR if !buffer.is_empty() => return buffer,
                NO_ERROR | ERROR_INSUFFICIENT_BUFFER => continue,
                _ => return Vec::new(),
            }
        }
        Vec::new()
    }

    fn rows_v4() -> Vec<Row> {
        let buffer = table(AF_INET);
        if buffer.is_empty() {
            return Vec::new();
        }
        // SAFETY: the buffer holds a MIB_TCPTABLE_OWNER_PID the system wrote, dwNumEntries rows long.
        let header = unsafe { &*buffer.as_ptr().cast::<MIB_TCPTABLE_OWNER_PID>() };
        let rows = unsafe {
            std::slice::from_raw_parts(header.table.as_ptr(), header.dwNumEntries as usize)
        };
        rows.iter()
            .map(|r| Row {
                local_port: port(r.dwLocalPort),
                remote_port: port(r.dwRemotePort),
                state: r.dwState,
                pid: r.dwOwningPid,
            })
            .collect()
    }

    fn rows_v6() -> Vec<Row> {
        let buffer = table(AF_INET6);
        if buffer.is_empty() {
            return Vec::new();
        }
        // SAFETY: as above, for the IPv6 table.
        let header = unsafe { &*buffer.as_ptr().cast::<MIB_TCP6TABLE_OWNER_PID>() };
        let rows = unsafe {
            std::slice::from_raw_parts(header.table.as_ptr(), header.dwNumEntries as usize)
        };
        rows.iter()
            .map(|r| Row {
                local_port: port(r.dwLocalPort),
                remote_port: port(r.dwRemotePort),
                state: r.dwState,
                pid: r.dwOwningPid,
            })
            .collect()
    }

    pub fn listening_pid(port: u16) -> Option<u32> {
        let candidates: Vec<Row> = rows_v4()
            .into_iter()
            .chain(rows_v6())
            .filter(|r| r.local_port == port && r.remote_port == 0 && r.pid != 0)
            .collect();
        // A row that says it listens first; otherwise the only socket on the port with no remote end is the listener.
        candidates
            .iter()
            .find(|r| r.state == MIB_TCP_STATE_LISTEN as u32)
            .or(candidates.first())
            .map(|r| r.pid)
    }
}

/// A line naming the process on `port`, for the start page: its owner and command, as far as this user may see.
pub fn describe_listener(port: u16) -> Option<String> {
    let pid = listening_pid(port)?;
    let detail = if cfg!(windows) {
        let out = Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .output()
            .ok()?;
        String::from_utf8_lossy(&out.stdout)
            .split(',')
            .next()
            .unwrap_or("")
            .trim_matches('"')
            .to_string()
    } else {
        let out = Command::new("ps")
            .args(["-o", "user=,command=", "-p", &pid.to_string()])
            .output()
            .ok()?;
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    let detail: String = detail.chars().take(160).collect();
    Some(if detail.is_empty() {
        format!("process {pid}")
    } else {
        format!("process {pid}: {detail}")
    })
}

fn node_path(resources: &Path) -> PathBuf {
    let name = if cfg!(windows) {
        "node.exe"
    } else {
        "bin/node"
    };
    resources.join("node").join(name)
}

/// The data folder the shell's server uses: an override, the saved folder, an existing `~/.turnpanel`
/// organization, or the shell's own `data/`.
pub fn data_dir(app: &AppHandle, settings: &Settings) -> Result<PathBuf, String> {
    let config = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let home_data = app
        .path()
        .home_dir()
        .map_err(|e| e.to_string())?
        .join(".turnpanel");
    // A database identifies an existing organization. An agents directory alone never does.
    let data = std::env::var("TURNPANEL_DATA_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| settings.server_data_dir.clone())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            if home_data.join("cluster.db").exists() {
                home_data
            } else {
                config.join("data")
            }
        });
    std::path::absolute(data).map_err(|e| e.to_string())
}

/// Moves an organization no available key decrypts out of the way, so a new one starts in its folder.
/// Nothing is deleted: the old folder keeps its name with `-unreadable-<seconds>` added.
pub fn set_aside_data(app: &AppHandle, settings: &Settings) -> Result<(PathBuf, PathBuf), String> {
    let data = data_dir(app, settings)?;
    if !data.join("cluster.db").exists() {
        return Err(format!(
            "There is no organization in {} to set aside.",
            data.display()
        ));
    }
    let name = data
        .file_name()
        .ok_or("The data folder has no name.")?
        .to_string_lossy()
        .into_owned();
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let aside = data.with_file_name(format!("{name}-unreadable-{secs}"));
    fs::rename(&data, &aside).map_err(|e| {
        format!(
            "Couldn't move {} aside: {e}. Close anything using it and try again.",
            data.display()
        )
    })?;
    // The remembered key belonged to the old organization; let the next start choose again.
    let config = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let _ = fs::remove_file(config.join("key-selection.json"));
    if let Ok(path) = log_path(app)
        && let Ok(mut log) = OpenOptions::new().create(true).append(true).open(path)
    {
        let _ = writeln!(
            log,
            "\nMoved the organization no key decrypts from {} to {}; starting a new one.",
            data.display(),
            aside.display()
        );
    }
    Ok((data, aside))
}

pub fn start_child(
    app: &AppHandle,
    state: &ServerChild,
    settings: &Settings,
) -> Result<(), String> {
    let result = start_child_inner(app, state, settings);
    if let Err(error) = &result
        && let Ok(mut status) = state.1.lock()
    {
        status.error = Some(error.clone());
        status.preparing = false;
    }
    result
}

fn start_child_inner(
    app: &AppHandle,
    state: &ServerChild,
    settings: &Settings,
) -> Result<(), String> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "The server state is locked by a crash. Restart TurnPanel.")?;
    if state
        .1
        .lock()
        .map(|s| s.stopping || s.preparing)
        .unwrap_or(true)
    {
        return Ok(());
    }
    if let Some(child) = guard.as_mut()
        && matches!(child.try_wait(), Ok(None))
    {
        return Ok(());
    }
    let resources = resources(app).ok_or(
        "This build has no bundled server. Start turnpanel-server yourself, or install a release build.",
    )?;
    #[cfg(target_os = "linux")]
    let from_appimage = std::env::var_os("APPIMAGE").is_some();
    #[cfg(target_os = "linux")]
    let resources = if from_appimage {
        let runtime_dir = app
            .path()
            .app_local_data_dir()
            .map_err(|e| e.to_string())?
            .join("appimage-runtime");
        crate::appimage::stage(&resources, &runtime_dir).map_err(|e| {
            format!(
                "Couldn't prepare the bundled AppImage runtime at {}: {e}",
                runtime_dir.display()
            )
        })?
    } else {
        resources
    };
    let mut command = Command::new(node_path(&resources));
    command
        .arg(resources.join("server").join("dist").join("main.js"))
        // The desktop app is TurnPanel Personal (editions.md section 0).
        .env("TURNPANEL_VARIANT", "personal");
    let path = log_path(app)?;
    // Bound disk use while retaining the previous attempt for diagnostics.
    if fs::metadata(&path).is_ok_and(|m| m.len() > 2 * 1024 * 1024) {
        let _ = fs::rename(&path, path.with_extension("previous.log"));
    }
    let mut log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    let _ = writeln!(
        log,
        "\nStarting TurnPanel {} ({}/{})",
        app.package_info().version,
        std::env::consts::OS,
        std::env::consts::ARCH
    );
    let config = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let data = data_dir(app, settings)?;
    let preferred = std::env::var("TURNPANEL_SECRET_KEY_FILE")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| settings.server_key_file.clone());
    let mut prepare = Command::new(node_path(&resources));
    prepare
        .arg(resources.join("server/dist/desktop-prepare-main.js"))
        .arg(&config)
        .arg(&data);
    #[cfg(target_os = "linux")]
    if from_appimage {
        crate::appimage::configure_child(&mut command).map_err(|e| e.to_string())?;
        crate::appimage::configure_child(&mut prepare).map_err(|e| e.to_string())?;
    }
    if let Some(file) = preferred {
        prepare.arg(std::path::absolute(file).map_err(|e| e.to_string())?);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        prepare.creation_flags(0x08000000);
    }
    // Track preparation as the owned child too. Splash polling and quit must remain responsive.
    let mut preparing = prepare
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log.try_clone().map_err(|e| e.to_string())?))
        .spawn()
        .map_err(|e| format!("Couldn't prepare server storage: {e}"))?;
    let stdout = preparing
        .stdout
        .take()
        .ok_or("No storage preparation output pipe.")?;
    let output_reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.take(1024 * 1024).read_to_end(&mut bytes);
        bytes
    });
    let preparation_pid = preparing.id();
    *guard = Some(preparing);
    if let Ok(mut status) = state.1.lock() {
        status.preparing = true;
    }
    drop(guard);
    let deadline = Instant::now() + Duration::from_secs(45);
    let (mut guard, exit) = loop {
        let mut current = state.0.lock().map_err(|_| "The server state is locked.")?;
        if state.1.lock().map(|s| s.stopping).unwrap_or(true) {
            return Ok(());
        }
        let Some(child) = current.as_mut() else {
            return Ok(());
        };
        if child.id() != preparation_pid {
            return Ok(());
        }
        if let Some(exit) = child.try_wait().map_err(|e| e.to_string())? {
            break (current, exit);
        }
        if Instant::now() >= deadline {
            terminate(child);
            *current = None;
            return Err("Storage preparation timed out. Open logs to check the OS key source and restart TurnPanel.".into());
        }
        drop(current);
        std::thread::sleep(Duration::from_millis(100));
    };
    // A completed preparer is not the server: preserve setup/spawn errors instead of reporting its exit 0.
    *guard = None;
    let output = output_reader
        .join()
        .map_err(|_| "Couldn't read storage preparation output.")?;
    if !exit.success() {
        return Err(format!(
            "Could not prepare server storage ({exit}): {}",
            last_error(&log_tail(app))
        ));
    }
    let prepared: serde_json::Value = serde_json::from_slice(&output)
        .map_err(|e| format!("Invalid storage preparation result: {e}"))?;
    let key = prepared
        .get("keyFile")
        .and_then(|v| v.as_str())
        .ok_or("Storage preparation returned no key file.")?;
    command
        .env("TURNPANEL_DATA_DIR", &data)
        .env("TURNPANEL_SECRET_KEY_FILE", key);
    writeln!(log, "Server environment: TURNPANEL_VARIANT=personal TURNPANEL_DATA_DIR={} TURNPANEL_SECRET_KEY_FILE={key}", data.display()).map_err(|e| e.to_string())?;
    let shell = app.state::<crate::Shell>();
    crate::update_settings(app, &shell, |saved| {
        saved.server_data_dir = Some(data.to_string_lossy().into_owned());
        saved.server_key_file = Some(key.to_string());
    })?;
    command.current_dir(&resources);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW: the shell owns the window.
    }
    let child = command
        .stdin(Stdio::null())
        .stdout(Stdio::from(log.try_clone().map_err(|e| e.to_string())?))
        .stderr(Stdio::from(log))
        .spawn()
        .map_err(|e| {
            let message = format!("Couldn't start the server: {e}. Check the bundled Node runtime and Windows Security protection history if access was denied or a file was quarantined.");
            if let Ok(mut status) = state.1.lock() { status.error = Some(message.clone()); }
            message
        })?;
    *guard = Some(child);
    if let Ok(mut status) = state.1.lock() {
        status.error = None;
        status.exit_code = None;
        status.preparing = false;
    }
    Ok(())
}

fn terminate(child: &mut Child) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .output();
    }
    let _ = child.kill();
    let _ = child.wait();
}

pub fn stop_child(state: &ServerChild) {
    if let Ok(mut guard) = state.0.lock() {
        // Serialize shutdown with spawn, including the startup thread finishing legacy cleanup.
        if let Ok(mut status) = state.1.lock() {
            status.stopping = true;
        }
        if let Some(mut child) = guard.take()
            && matches!(child.try_wait(), Ok(None))
        {
            terminate(&mut child);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_the_exception_instead_of_its_stack_frames() {
        let tail = "[startup] Loading\nApiError: The key file cannot be read.\n    at startServer (server.js:152)\nNode.js v24.22.1\n";
        assert_eq!(last_error(tail), "ApiError: The key file cannot be read.");
        assert_eq!(
            last_error(
                "Error [ERR_MODULE_NOT_FOUND]: Missing server dependency\n    at startServer (server.js:152)\nNode.js v24.22.1"
            ),
            "Error [ERR_MODULE_NOT_FOUND]: Missing server dependency"
        );
        assert_eq!(
            last_error("Error: old attempt\nStarting TurnPanel 0.1.0\nCurrent failure"),
            "Current failure"
        );
        assert_eq!(
            last_error("Could not restrict the key directory\n"),
            "Could not restrict the key directory"
        );
    }

    #[test]
    fn reports_an_exited_child_without_a_health_timeout() {
        let state = ServerChild::default();
        let mut command = if cfg!(windows) {
            let mut c = Command::new("cmd.exe");
            c.args(["/C", "exit 23"]);
            c
        } else {
            let mut c = Command::new("sh");
            c.args(["-c", "exit 23"]);
            c
        };
        let mut child = command.spawn().unwrap();
        child.wait().unwrap();
        *state.0.lock().unwrap() = Some(child);
        let status = startup(&state);
        assert_eq!(status.exit_code, Some(23));
        assert!(status.error.unwrap().contains("exited"));
        stop_child(&state);
        assert!(child_pid(&state).is_none());
    }

    fn exited(code: i32) -> Child {
        let mut command = if cfg!(windows) {
            let mut c = Command::new("cmd.exe");
            c.args(["/C", &format!("exit {code}")]);
            c
        } else {
            let mut c = Command::new("sh");
            c.args(["-c", &format!("exit {code}")]);
            c
        };
        let mut child = command.spawn().unwrap();
        child.wait().unwrap();
        child
    }

    #[test]
    fn an_exit_asking_for_a_restart_is_restarted_and_not_reported() {
        let state = ServerChild::default();
        *state.0.lock().unwrap() = Some(exited(RESTART_EXIT_CODE));
        // The splash may poll before the watcher sees it: no failure either way.
        let status = startup(&state);
        assert!(status.error.is_none());
        assert_eq!(status.exit_code, None);
        assert_eq!(status.retries, 0);
        assert!(take_restart_request(&state));
        assert!(state.0.lock().unwrap().is_none());
        assert!(startup(&state).error.is_none());
        // Taken once: the next start is the shell's.
        assert!(!take_restart_request(&state));
    }

    #[test]
    fn another_exit_stays_a_failure_and_is_not_restarted() {
        let state = ServerChild::default();
        *state.0.lock().unwrap() = Some(exited(23));
        assert!(!take_restart_request(&state));
        assert!(state.0.lock().unwrap().is_some());
        let status = startup(&state);
        assert_eq!(status.exit_code, Some(23));
        assert!(status.error.unwrap().contains("exited"));
    }

    #[test]
    fn a_restart_request_while_quitting_is_left_alone() {
        let state = ServerChild::default();
        *state.0.lock().unwrap() = Some(exited(RESTART_EXIT_CODE));
        state.1.lock().unwrap().stopping = true;
        assert!(!take_restart_request(&state));
    }

    #[test]
    fn preparation_is_owned_and_can_be_stopped_without_a_health_timeout() {
        let state = ServerChild::default();
        let mut command = if cfg!(windows) {
            let mut c = Command::new("cmd.exe");
            c.args(["/C", "ping -n 30 127.0.0.1 >NUL"]);
            c
        } else {
            let mut c = Command::new("sh");
            c.args(["-c", "exec sleep 30"]);
            c
        };
        *state.0.lock().unwrap() = Some(command.spawn().unwrap());
        state.1.lock().unwrap().preparing = true;
        assert!(startup(&state).error.is_none());
        assert!(child_pid(&state).is_some());
        stop_child(&state);
        assert!(child_pid(&state).is_none());
    }

    #[test]
    fn finds_the_process_listening_on_a_port() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_eq!(listening_pid(port), Some(std::process::id()));
        assert!(
            describe_listener(port)
                .unwrap()
                .starts_with(&format!("process {}", std::process::id()))
        );
    }

    #[test]
    fn a_port_nobody_answers_on_is_down() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        drop(listener);
        assert!(local_server(&addr, &ServerChild::default(), true) == LocalServer::Down);
    }
}
