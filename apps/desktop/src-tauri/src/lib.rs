//! The TurnPanel desktop shell (docs/specs/distribution.md section 2).
//!
//! It shows the server's web UI in the system web view and adds only what a browser can't: a global
//! dictation shortcut, the native folder picker, native notifications, `turnpanel://` links, single
//! instance and updates. It runs only while open: it starts its bundled server as a child, and closing
//! the last window quits the app and stops that server. Everything else belongs in the web UI.

#[cfg(target_os = "linux")]
mod appimage;
mod forward;
mod legacy;
mod server;
mod settings;

use serde::Serialize;
use server::{LocalServer, ServerChild};
use settings::{Mode, Settings};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::UpdaterExt;

/// Event names the web UI listens for (apps/desktop/README.md).
const EVENT_DICTATION: &str = "turnpanel:dictation";
const EVENT_LINK: &str = "turnpanel:link";
const EVENT_FORWARD: &str = "turnpanel:forward";

/// Holds the current settings and the server child, if the shell started one.
struct Shell {
    settings: std::sync::Mutex<Settings>,
    child: ServerChild,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShellState {
    mode: Mode,
    workspace_url: Option<String>,
    local_url: &'static str,
    local_server_up: bool,
    /// Whose server answers on the local port: only the app's own is shown (`ours`).
    local_server: LocalServer,
    /// What holds the port when it isn't the app's own server, for the start page.
    local_server_holder: Option<String>,
    /// Whether the server this app started is still running.
    child_running: bool,
    startup: server::Startup,
    startup_activity: Option<String>,
    has_bundled_server: bool,
    platform: &'static str,
    dictation_shortcut: String,
}

/// What the web UI may learn about its shell.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShellInfo {
    version: String,
    platform: &'static str,
}

fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    }
}

fn local_addr() -> String {
    settings::LOCAL_URL
        .trim_start_matches("http://")
        .to_string()
}

fn local_port() -> u16 {
    local_addr()
        .rsplit(':')
        .next()
        .and_then(|p| p.parse().ok())
        .unwrap_or(7337)
}

/// Starts the app's own server again once the port is free: the first start failed while something else held it.
#[tauri::command]
fn start_local_server(app: AppHandle, shell: State<'_, Shell>) -> Result<(), String> {
    let settings = shell
        .settings
        .lock()
        .map(|s| s.clone())
        .map_err(|_| "Settings are locked by a crash. Restart TurnPanel.")?;
    if settings.mode != Mode::Local || server::resources(&app).is_none() {
        return Ok(());
    }
    if server::local_server(&local_addr(), &shell.child, true) == LocalServer::Other {
        return Err(format!(
            "Another program is still using {}.",
            settings::LOCAL_URL
        ));
    }
    launch_local_server(app, settings);
    Ok(())
}

fn launch_local_server(app: AppHandle, settings: Settings) {
    std::thread::spawn(move || {
        let shell = app.state::<Shell>();
        let _ = server::start_child(&app, &shell.child, &settings);
    });
}

/// Starts the server again when it exits asking for it (`server::RESTART_EXIT_CODE`, a staged setup restore).
/// At once and without a retry counted, so the window, whose page waits for the server to answer again, carries on.
fn watch_for_restart(app: AppHandle) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(std::time::Duration::from_millis(250));
            let shell = app.state::<Shell>();
            if !server::take_restart_request(&shell.child) {
                continue;
            }
            let settings = match shell.settings.lock() {
                Ok(s) => s.clone(),
                Err(_) => continue,
            };
            if settings.mode == Mode::Local
                && let Err(message) = server::start_child(&app, &shell.child, &settings)
            {
                eprintln!("{message}");
            }
        }
    });
}

/// These commands are available only to the bundled splash page, never a remote organization.
#[tauri::command]
fn restart_local_server(app: AppHandle) -> Result<(), String> {
    std::thread::spawn(move || {
        let shell = app.state::<Shell>();
        server::stop_child(&shell.child);
        if let Ok(mut status) = shell.child.1.lock() {
            *status = server::Startup::default();
        }
        let _ = start_local_server(app.clone(), shell);
    });
    Ok(())
}

/// Sets aside an organization no available key decrypts and starts a new one in its folder. Nothing is deleted.
#[tauri::command]
fn start_fresh(app: AppHandle, shell: State<'_, Shell>) -> Result<String, String> {
    let settings = shell
        .settings
        .lock()
        .map(|s| s.clone())
        .map_err(|_| "Settings are locked by a crash. Restart TurnPanel.")?;
    server::stop_child(&shell.child);
    let moved = server::set_aside_data(&app, &settings);
    if let Ok(mut status) = shell.child.1.lock() {
        if moved.is_ok() {
            *status = server::Startup::default();
        } else {
            status.stopping = false;
        }
    }
    let (data, aside) = moved?;
    // Keep the new organization where the old one was; its key file is chosen again.
    update_settings(&app, &shell, |s| {
        s.server_data_dir = Some(data.to_string_lossy().into_owned());
        s.server_key_file = None;
    })?;
    start_local_server(app.clone(), shell)?;
    Ok(aside.display().to_string())
}

#[tauri::command]
fn startup_diagnostics(app: AppHandle, shell: State<'_, Shell>) -> String {
    format!(
        "TurnPanel {}\nOS: {}\nArchitecture: {}\nStartup: {}\nServer log: {}\n{}",
        app.package_info().version,
        std::env::consts::OS,
        std::env::consts::ARCH,
        serde_json::to_string(&server::startup(&shell.child)).unwrap_or_default(),
        server::log_path(&app)
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        server::log_tail(&app)
    )
}

#[tauri::command]
fn open_startup_logs(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let path = server::log_path(&app)?;
    app.opener()
        .open_path(
            path.parent().unwrap().to_string_lossy().into_owned(),
            None::<&str>,
        )
        .map_err(|e| e.to_string())
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Lets the page at `origin` call the commands the web UI needs and listen for the shell's events,
/// and nothing else. Added at run time because the origin is
/// either the local server or a remote workspace the person typed in.
fn allow_remote_ui(app: &AppHandle, origin: &str) -> Result<(), String> {
    // This computer's own server may also read the shell's state and connect to a team server; a remote
    // workspace's page never may.
    let local = parse_origin(settings::LOCAL_URL).is_ok_and(|(_, o)| o == origin);
    let mut capability = serde_json::json!({
        "identifier": "workspace-ui",
        "windows": ["main", "workspace-*"],
        "remote": { "urls": [format!("{origin}/*")] },
        "permissions": [
            "core:event:allow-listen",
            "core:event:allow-unlisten",
            "allow-shell-info",
            "allow-show-emoji-panel",
            "allow-pick-folder",
            "allow-notify",
            "allow-set-dictation-shortcut",
            "allow-check-for-updates",
            "allow-install-update",
            "allow-window-control",
            "allow-window-start-drag",
            "allow-window-zoom",
            "allow-window-state",
            "allow-new-window",
            "allow-forward-open",
            "allow-forward-write",
            "allow-forward-end",
            "allow-forward-close",
            "allow-forward-list",
            "allow-forward-rebind",
            "allow-forward-lan-addresses",
            // Links that open a new tab (target="_blank": a harness's sign-in page, docs, an integration's
            // consent page) go to the default browser through the opener plugin's click handler; without this
            // the system web view drops them and the click does nothing. Web, mail and phone addresses only.
            "opener:allow-open-url",
            "opener:allow-default-urls"
        ]
    });
    if local && let Some(list) = capability["permissions"].as_array_mut() {
        for p in ["allow-shell-state", "allow-open-workspace"] {
            list.push(p.into());
        }
    }
    app.add_capability(capability.to_string())
        .map_err(|e| format!("Couldn't allow the organization page to use the shell: {e}"))
}

/// Accepts only an http(s) address and returns its origin ("https://host:port").
fn parse_origin(raw: &str) -> Result<(tauri::Url, String), String> {
    let url: tauri::Url = raw
        .trim()
        .parse()
        .map_err(|_| "That doesn't look like a web address. Use something like https://turnpanel.example.org.".to_string())?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("Only http:// and https:// addresses work.".into());
    }
    let origin = url.origin().ascii_serialization();
    Ok((url, origin))
}

/// Starts listening for a port forward (src/forward.rs); the calling page carries its connections.
#[tauri::command]
fn forward_open(
    window: tauri::WebviewWindow,
    forwards: State<'_, forward::Forwards>,
    id: String,
    port: u16,
    allow_lan: Option<bool>,
    bind_address: Option<String>,
) -> Result<forward::Opened, String> {
    let to = forward::Bind::from_args(allow_lan.unwrap_or(false), bind_address.as_deref())?;
    forwards.open(&id, window.label(), port, to)
}

/// Shares an open forward on the local network, or takes it back to this computer only, keeping its connections.
#[tauri::command]
fn forward_rebind(
    window: tauri::WebviewWindow,
    forwards: State<'_, forward::Forwards>,
    id: String,
    allow_lan: bool,
    bind_address: Option<String>,
) -> Result<forward::Opened, String> {
    let to = forward::Bind::from_args(allow_lan, bind_address.as_deref())?;
    forwards.rebind(&id, window.label(), to)
}

/// This computer's addresses on its networks, best first, for a shared forward's address and QR code.
#[tauri::command]
fn forward_lan_addresses() -> Vec<forward::LanAddress> {
    forward::lan_addresses()
}

/// Bytes from the space for a connection, as base64.
#[tauri::command]
fn forward_write(
    forwards: State<'_, forward::Forwards>,
    conn: u64,
    data: String,
) -> Result<(), String> {
    forwards.write(conn, &forward::base64_decode(&data)?)
}

/// The space's side of a connection ended.
#[tauri::command]
fn forward_end(forwards: State<'_, forward::Forwards>, conn: u64) {
    forwards.end(conn);
}

#[tauri::command]
fn forward_close(forwards: State<'_, forward::Forwards>, id: String) -> bool {
    forwards.close(&id)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ForwardList {
    open: Vec<forward::Info>,
    /// Of the ids asked about, those opened at some point since the app started.
    seen: Vec<String>,
}

#[tauri::command]
fn forward_list(forwards: State<'_, forward::Forwards>, ids: Option<Vec<String>>) -> ForwardList {
    ForwardList {
        open: forwards.list(),
        seen: ids
            .unwrap_or_default()
            .into_iter()
            .filter(|id| forwards.seen(id))
            .collect(),
    }
}

#[tauri::command]
fn shell_info(app: AppHandle) -> ShellInfo {
    ShellInfo {
        version: app.package_info().version.to_string(),
        platform: platform(),
    }
}

/// Opens the system emoji panel over the focused field (macOS Character Viewer, Windows emoji panel). Returns
/// false where the system has none (Linux), so the page shows its own picker.
#[tauri::command]
fn show_emoji_panel(app: AppHandle) -> bool {
    #[cfg(target_os = "macos")]
    {
        let _ = app.run_on_main_thread(|| {
            if let Some(mtm) = objc2::MainThreadMarker::new() {
                objc2_app_kit::NSApplication::sharedApplication(mtm)
                    .orderFrontCharacterPalette(None);
            }
        });
        true
    }
    #[cfg(windows)]
    {
        let _ = app;
        windows_emoji::open()
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = app;
        false
    }
}

/// Windows has no call for its emoji panel; it opens on the Win+. shortcut, so send that key chord.
#[cfg(windows)]
mod windows_emoji {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, SendInput, VK_LWIN,
        VK_OEM_PERIOD,
    };

    fn key(vk: u16, up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: if up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    pub fn open() -> bool {
        let inputs = [
            key(VK_LWIN, false),
            key(VK_OEM_PERIOD, false),
            key(VK_OEM_PERIOD, true),
            key(VK_LWIN, true),
        ];
        let sent = unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            )
        };
        sent == inputs.len() as u32
    }
}

#[tauri::command]
fn shell_state(app: AppHandle, shell: State<'_, Shell>) -> ShellState {
    let settings = shell.settings.lock().map(|s| s.clone()).unwrap_or_default();
    let bundled = server::resources(&app).is_some();
    let mut startup = server::startup(&shell.child);
    let local = server::local_server(&local_addr(), &shell.child, bundled);
    if local == LocalServer::Ours {
        if let Ok(mut status) = shell.child.1.lock() {
            status.ready = true;
        }
    } else if bundled
        && settings.mode == Mode::Local
        && startup.error.is_some()
        && !startup.ready
        && startup.retries == 0
        && local != LocalServer::Other
    {
        // Only retry a process that has exited; never duplicate a live startup or restart a healthy server.
        if server::child_pid(&shell.child).is_none() {
            if let Ok(mut status) = shell.child.1.lock() {
                status.retries = 1;
            }
            launch_local_server(app.clone(), settings.clone());
            startup = server::startup(&shell.child);
        }
    }
    if let Some(error) = &startup.error
        && error.starts_with("The server exited")
    {
        startup.error = Some(format!(
            "{error} {}",
            server::last_error(&server::log_tail(&app))
        ));
    }
    ShellState {
        mode: settings.mode,
        workspace_url: settings.workspace_url,
        local_url: settings::LOCAL_URL,
        local_server_up: local == LocalServer::Ours,
        local_server: local,
        local_server_holder: (local == LocalServer::Other)
            .then(|| server::describe_listener(local_port()))
            .flatten(),
        child_running: server::child_pid(&shell.child).is_some(),
        startup,
        startup_activity: server::log_tail(&app)
            .lines()
            .rev()
            .find_map(|line| line.strip_prefix("[startup] ").map(str::to_string)),
        has_bundled_server: bundled,
        platform: platform(),
        dictation_shortcut: settings.dictation_shortcut,
    }
}

fn update_settings(
    app: &AppHandle,
    shell: &Shell,
    change: impl FnOnce(&mut Settings),
) -> Result<(), String> {
    settings::update(app, &shell.settings, change)
}

/// Shows the local server (url omitted) or a remote workspace in the window.
#[tauri::command]
fn open_workspace(
    app: AppHandle,
    shell: State<'_, Shell>,
    url: Option<String>,
) -> Result<(), String> {
    let (target, origin) = match &url {
        Some(raw) => parse_origin(raw)?,
        None => parse_origin(settings::LOCAL_URL)?,
    };
    if url.is_some() {
        let remote = target.to_string();
        update_settings(&app, &shell, |s| {
            s.mode = Mode::Remote;
            s.workspace_url = Some(remote);
        })?;
    } else {
        match server::local_server(
            &local_addr(),
            &shell.child,
            server::resources(&app).is_some(),
        ) {
            LocalServer::Ours => {}
            LocalServer::Down => {
                return Err(
                    "The local server isn't running yet. Start it from the start page, then try again."
                        .into(),
                );
            }
            LocalServer::Other => {
                return Err(format!(
                    "Another program is using {}, so TurnPanel can't show its own server. Quit it, then open TurnPanel again.",
                    settings::LOCAL_URL
                ));
            }
        }
    }
    allow_remote_ui(&app, &origin)?;
    let window = app
        .get_webview_window("main")
        .ok_or("The window is gone. Restart TurnPanel.")?;
    use_page_chrome(&window);
    window
        .navigate(target)
        .map_err(|e| format!("Couldn't open the organization: {e}"))
}

/// The native folder picker, for shared folders (space-runtime.md). Returns the chosen path or nothing.
#[tauri::command]
async fn pick_folder(app: AppHandle, title: Option<String>) -> Result<Option<String>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut dialog = app.dialog().file();
    if let Some(t) = title {
        dialog = dialog.set_title(t);
    }
    dialog.pick_folder(move |picked| {
        let _ = tx.send(picked);
    });
    let picked = tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .map_err(|e| e.to_string())?;
    Ok(picked.map(|p| p.to_string()))
}

/// Draws the window's chrome in the page on Windows: it loses its native frame and the page draws minimize,
/// maximize and close. Called when a workspace page opens, so the shell's own start page keeps its frame.
/// A Mac window has its title bar overlaid and its title hidden from the start (tauri.conf.json, `new_window`):
/// switching the style later left the web view short of the window, with the window's white showing round it.
fn use_page_chrome(window: &tauri::WebviewWindow) {
    #[cfg(windows)]
    let _ = window.set_decorations(false);
    #[cfg(not(windows))]
    let _ = window;
}

/// The app's frame colour for the system theme (apps/ui/index.html's theme-color), for the window and the web
/// view behind the page, so no white shows before a page paints or at the window's edges.
fn frame_color(window: &tauri::WebviewWindow) -> tauri::window::Color {
    match window.theme() {
        Ok(tauri::Theme::Dark) => tauri::window::Color(0x0e, 0x10, 0x16, 0xff),
        _ => tauri::window::Color(0xee, 0xf0, 0xf8, 0xff),
    }
}

fn paint_frame(window: &tauri::WebviewWindow) {
    let _ = window.set_background_color(Some(frame_color(window)));
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct WindowState {
    maximized: bool,
    full_screen: bool,
    /// True when the page draws the controls (Windows); macOS draws its own, Linux keeps its frame.
    page_controls: bool,
    /// How much of the bar's left edge the macOS traffic lights cover, in CSS pixels.
    mac_inset: u32,
}

fn window_state_of(window: &tauri::WebviewWindow) -> WindowState {
    WindowState {
        maximized: window.is_maximized().unwrap_or(false),
        full_screen: window.is_fullscreen().unwrap_or(false),
        page_controls: cfg!(windows),
        mac_inset: if cfg!(target_os = "macos") { 78 } else { 0 },
    }
}

#[tauri::command]
fn window_state(window: tauri::WebviewWindow) -> WindowState {
    window_state_of(&window)
}

/// minimize, toggle-maximize or close (closing the last window quits the app).
#[tauri::command]
fn window_control(window: tauri::WebviewWindow, action: String) -> Result<WindowState, String> {
    match action.as_str() {
        "minimize" => window.minimize(),
        "toggle-maximize" => {
            if window.is_maximized().unwrap_or(false) {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        "close" => window.close(),
        other => {
            return Err(format!(
                "{other} isn't a window action. Use minimize, toggle-maximize or close."
            ));
        }
    }
    .map_err(|e| format!("The window didn't respond: {e}"))?;
    Ok(window_state_of(&window))
}

/// Page zoom for Cmd/Ctrl + - and 0 (a web view has no zoom keys of its own inside the shell).
#[tauri::command]
fn window_zoom(webview: tauri::WebviewWindow, factor: f64) -> Result<(), String> {
    if !(0.5..=3.0).contains(&factor) {
        return Err("Zoom must be between 50% and 300%.".into());
    }
    webview
        .set_zoom(factor)
        .map_err(|e| format!("Couldn't change the zoom: {e}"))
}

#[tauri::command]
fn window_start_drag(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .start_dragging()
        .map_err(|e| format!("The window couldn't be moved: {e}"))
}

/// Opens another window on the same workspace at `path` (a page inside it, such as /spaces/spc_x/jobs/job_y).
#[tauri::command]
fn new_window(
    app: AppHandle,
    window: tauri::WebviewWindow,
    path: Option<String>,
) -> Result<(), String> {
    let current = window.url().map_err(|e| e.to_string())?;
    let mut target = current.clone();
    let wanted = path.unwrap_or_else(|| "/".into());
    if !wanted.starts_with('/') || wanted.starts_with("//") {
        return Err("A new window opens a page inside this organization, such as /spaces.".into());
    }
    target.set_path("/");
    target.set_query(None);
    let target = target
        .join(&wanted)
        .map_err(|_| "That page address isn't valid.".to_string())?;
    if target.origin() != current.origin() {
        return Err("A new window can only open a page of this organization.".into());
    }
    let n = app.webview_windows().len() + 1;
    let created = tauri::WebviewWindowBuilder::new(
        &app,
        format!("workspace-{n}-{}", std::process::id()),
        tauri::WebviewUrl::External(target),
    )
    .title("TurnPanel")
    .inner_size(1180.0, 800.0)
    .min_inner_size(480.0, 600.0);
    #[cfg(target_os = "macos")]
    let created = created
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    let created = created
        .build()
        .map_err(|e| format!("Couldn't open a new window: {e}"))?;
    paint_frame(&created);
    use_page_chrome(&created);
    Ok(())
}

#[tauri::command]
fn notify(app: AppHandle, title: String, body: String) -> Result<(), String> {
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| format!("Couldn't show the notification: {e}"))
}

fn register_dictation(app: &AppHandle, accelerator: &str) -> Result<(), String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    // An empty shortcut is the person turning it off (Keyboard shortcuts, Delete).
    if accelerator.trim().is_empty() {
        return Ok(());
    }
    gs.on_shortcut(accelerator, |app, _shortcut, event| {
        // Pressed and released both go out so the UI can tell a hold from a tap.
        let pressed = matches!(event.state, ShortcutState::Pressed);
        let state = if pressed { "pressed" } else { "released" };
        // One window answers, so a press never opens two microphones: the window in front, else the main
        // window, brought forward on the press because the words go into its message box.
        let focused = app
            .webview_windows()
            .into_iter()
            .find(|(_, w)| w.is_focused().unwrap_or(false))
            .map(|(label, _)| label);
        let label = match focused {
            Some(label) => label,
            None => {
                if pressed {
                    show_main(app);
                }
                "main".to_string()
            }
        };
        let _ = app.emit_to(label.as_str(), EVENT_DICTATION, serde_json::json!({ "state": state }));
    })
    .map_err(|e| format!("Couldn't use {accelerator} as the dictation shortcut: {e}. Another app may be using it; try another key combination."))
}

#[tauri::command]
fn set_dictation_shortcut(
    app: AppHandle,
    shell: State<'_, Shell>,
    accelerator: String,
) -> Result<(), String> {
    register_dictation(&app, &accelerator)?;
    update_settings(&app, &shell, |s| s.dictation_shortcut = accelerator)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateInfo {
    version: String,
    notes: Option<String>,
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum ReleaseChannel {
    Stable,
    Beta,
    Nightly,
}

impl ReleaseChannel {
    fn manifest(self) -> &'static str {
        match self {
            Self::Stable => "stable.json",
            Self::Beta => "beta.json",
            Self::Nightly => "nightly.json",
        }
    }
}

/// The local Personal settings can choose a sibling feed at the build's configured release origin.
fn desktop_updater(
    app: &AppHandle,
    window: &tauri::WebviewWindow,
    channel: Option<ReleaseChannel>,
) -> Result<tauri_plugin_updater::Updater, String> {
    // On Windows the updater starts the installer and ends this process with `process::exit`, which skips
    // `RunEvent::Exit`. Stop the server first so its programs don't hold files the installer replaces.
    let handle = app.clone();
    let mut builder = app.updater_builder().on_before_exit(move || {
        if let Some(shell) = handle.try_state::<Shell>() {
            server::stop_child(&shell.child);
        }
    });
    if let Some(channel) = channel
        && window
            .url()
            .is_ok_and(|page| page.origin().ascii_serialization() == settings::LOCAL_URL)
        && let Some(config) = app.config().plugins.0.get("updater")
        && let Ok(config) = serde_json::from_value::<tauri_plugin_updater::Config>(config.clone())
        && let [endpoint] = config.endpoints.as_slice()
        && let Some((prefix, filename)) = endpoint.path().rsplit_once('/')
        && prefix.ends_with("/desktop")
        && matches!(filename, "nightly.json" | "beta.json" | "stable.json")
    {
        let mut selected = endpoint.clone();
        selected.set_path(&format!("{prefix}/{}", channel.manifest()));
        builder = builder
            .endpoints(vec![selected])
            .map_err(|e| e.to_string())?;
    }
    builder
        .build()
        .map_err(|e| format!("Updates aren't set up in this build: {e}"))
}

/// Beta manifests keep the version embedded in the signed bytes. The beta alias is for display.
fn update_label(update: &tauri_plugin_updater::Update) -> &str {
    if let Some((base, number)) = update.version.split_once("-nightly.")
        && let Some(label) = update.raw_json["displayVersion"].as_str()
        && label == format!("{base}-beta.{number}")
    {
        return label;
    }
    &update.version
}

/// Looks for a new shell. The web UI calls this only after the server's update checks setting allows
/// it (config-and-air-gap.md section 2); the shell does no checking of its own on a timer.
#[tauri::command]
async fn check_for_updates(
    app: AppHandle,
    window: tauri::WebviewWindow,
    channel: Option<ReleaseChannel>,
) -> Result<Option<UpdateInfo>, String> {
    let updater = desktop_updater(&app, &window, channel)?;
    let found = updater
        .check()
        .await
        .map_err(|e| format!("Couldn't check for updates: {e}"))?;
    Ok(found.map(|u| UpdateInfo {
        version: update_label(&u).to_string(),
        notes: u.body,
    }))
}

/// Downloads and installs the update after a native confirmation, then restarts the shell. The
/// server is updated with it; data migrations run at the next start and are forward only.
#[tauri::command]
async fn install_update(
    app: AppHandle,
    window: tauri::WebviewWindow,
    channel: Option<ReleaseChannel>,
) -> Result<(), String> {
    let updater = desktop_updater(&app, &window, channel)?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|e| format!("Couldn't check for updates: {e}"))?
    else {
        return Err("TurnPanel is already up to date.".into());
    };
    let sure = app
        .dialog()
        .message(format!(
            "TurnPanel {} is ready. Spaces restart during the update, and database changes can't be undone, so make a backup first.",
            update_label(&update)
        ))
        .title("Install update")
        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom("Install".into(), "Not now".into()))
        .blocking_show();
    if !sure {
        return Ok(());
    }
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| format!("The update failed: {e}. Nothing was changed."))?;
    app.restart()
}

/// Forwards a `turnpanel://` link to the page, which routes it. Links that arrive before the page has
/// loaded are re-sent by the page asking again (see README, "Links").
/// Removes the background service and login item an earlier version may have left (legacy.rs). When the app ran
/// through that service, its server carries on with the service's organization.
fn clean_up_earlier_version(app: &AppHandle, was_service: bool) {
    legacy::remove_login_item(app.path().home_dir().ok().as_deref());
    if !legacy::service_installed() {
        return;
    }
    if let Err(message) = legacy::remove_service() {
        eprintln!("{message}");
        return;
    }
    if !was_service {
        return;
    }
    let Some(data) = legacy::service_data() else {
        return;
    };
    let shell = app.state::<Shell>();
    if let Err(message) = update_settings(app, &shell, |s| {
        s.server_data_dir = Some(data.data_dir);
        s.server_key_file = data.key_file;
    }) {
        eprintln!("{message}");
    }
}

fn forward_links(app: &AppHandle, urls: Vec<String>) {
    show_main(app);
    for url in urls.into_iter().filter(|u| u.starts_with("turnpanel://")) {
        let _ = app.emit(EVENT_LINK, serde_json::json!({ "url": url }));
    }
}

pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "linux")]
    let builder = if std::env::var_os("TURNPANEL_APPIMAGE_SMOKE").is_some() {
        builder.on_page_load(|webview, page| {
            if webview.label() == "main"
                && matches!(page.event(), tauri::webview::PageLoadEvent::Finished)
                && page.url().origin().ascii_serialization() == settings::LOCAL_URL
            {
                eprintln!("TurnPanel AppImage workspace loaded");
            }
        })
    } else {
        builder
    };

    let app = builder
        // First: a second launch (or a turnpanel:// link on Windows and Linux) lands here, not in a new process.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            forward_links(app, argv);
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            shell_info,
            show_emoji_panel,
            shell_state,
            start_local_server,
            restart_local_server,
            start_fresh,
            startup_diagnostics,
            open_startup_logs,
            open_workspace,
            pick_folder,
            notify,
            set_dictation_shortcut,
            check_for_updates,
            install_update,
            window_state,
            window_control,
            window_start_drag,
            window_zoom,
            new_window,
            forward_open,
            forward_write,
            forward_end,
            forward_close,
            forward_list,
            forward_rebind,
            forward_lan_addresses
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let settings = settings::load(&handle);
            app.manage(Shell {
                settings: std::sync::Mutex::new(settings.clone()),
                child: ServerChild::default(),
            });
            // A forward's events go to the page that opened it, which carries its traffic to the space.
            let forward_handle = handle.clone();
            app.manage(forward::Forwards::new(std::sync::Arc::new(
                move |owner: &str, event: forward::Event| {
                    let payload = match event {
                        forward::Event::Accept { id, conn } => {
                            serde_json::json!({ "kind": "accept", "id": id, "conn": conn })
                        }
                        forward::Event::Data { conn, data } => serde_json::json!({
                            "kind": "data", "conn": conn, "data": forward::base64_encode(&data)
                        }),
                        forward::Event::End { conn } => {
                            serde_json::json!({ "kind": "end", "conn": conn })
                        }
                    };
                    let _ = forward_handle.emit_to(owner, EVENT_FORWARD, payload);
                },
            )));

            if let Some(w) = app.get_webview_window("main") {
                paint_frame(&w);
            }
            // Local voice is retired; do not reserve a system dictation shortcut.


            // Links that opened the app. Linux and Windows deliver them as arguments (handled by
            // single-instance on a second launch); macOS delivers them as events.
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let link_handle = handle.clone();
                app.deep_link().on_open_url(move |event| {
                    forward_links(
                        &link_handle,
                        event.urls().iter().map(|u| u.to_string()).collect(),
                    );
                });
            }

            // The bundled server runs as this app's child for as long as the app is open. Off the main thread,
            // because clearing up after an earlier version can wait on an admin prompt first.
            let was_service = settings::saved_mode(&handle).as_deref() == Some("service");
            watch_for_restart(handle.clone());
            std::thread::spawn(move || {
                clean_up_earlier_version(&handle, was_service);
                let shell = handle.state::<Shell>();
                let settings = match shell.settings.lock() {
                    Ok(s) => s.clone(),
                    Err(_) => return,
                };
                if settings.mode == Mode::Local
                    && server::resources(&handle).is_some()
                    && let Err(message) = server::start_child(&handle, &shell.child, &settings)
                {
                    eprintln!("{message}");
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // The page that carried a window's forwards is gone; another window's page opens them again.
            if let WindowEvent::Destroyed = event
                && let Some(forwards) = window.app_handle().try_state::<forward::Forwards>()
            {
                forwards.close_owner(window.label());
            }
            // The page redraws its maximize glyph and the macOS inset from this (resize covers snap and full screen).
            if let WindowEvent::Resized(_) = event
                && let Some(w) = window.app_handle().get_webview_window(window.label())
            {
                let _ = w.emit("turnpanel:window", window_state_of(&w));
            }
            // Light or dark changed: the frame behind the page follows.
            if let WindowEvent::ThemeChanged(_) = event
                && let Some(w) = window.app_handle().get_webview_window(window.label())
            {
                paint_frame(&w);
            }
        })
        .build(tauri::generate_context!())
        .expect(
            "TurnPanel couldn't start its window. Check that the system web view is installed.",
        );

    app.run(|app, event| {
        if let RunEvent::Exit = event
            && let Some(shell) = app.try_state::<Shell>()
        {
            server::stop_child(&shell.child);
        }
    });
}
