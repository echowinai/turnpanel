// The commands the web UI may call are listed here so each gets its own permission (src/lib.rs grants
// them to the workspace page).
fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "shell_info",
            "show_emoji_panel",
            "pick_folder",
            "notify",
            "set_dictation_shortcut",
            "check_for_updates",
            "install_update",
            "shell_state",
            "start_local_server",
            "restart_local_server",
            "start_fresh",
            "startup_diagnostics",
            "open_startup_logs",
            "open_workspace",
            "window_state",
            "window_control",
            "window_start_drag",
            "window_zoom",
            "new_window",
            "forward_open",
            "forward_write",
            "forward_end",
            "forward_close",
            "forward_list",
            "forward_rebind",
            "forward_lan_addresses",
        ]),
    ))
    .expect("the Tauri build step failed; check tauri.conf.json and capabilities/");
}
