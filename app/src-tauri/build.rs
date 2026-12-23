fn main() {
    // Listing the app's own commands puts them under capabilities like plugin commands, so
    // capabilities/default.json grants exactly these and nothing else can be invoked.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&[
                "list_installations",
                "open_installation",
                "forget_installation",
                "urby_connection",
                "read_device",
                "save_device",
                "read_execution",
                "connect",
                "disconnect",
                "drop_tunnel",
                "forward_port",
                "unforward_port",
                "update_server",
                "install_server",
                "ssh_hosts",
                "open_window",
                "focus_project",
                "drop_session",
                "drag_hover",
                "set_shown",
                "focus_session",
                "take_session",
                "take_session_link",
                "save_window_layout",
                "restore_windows",
                "download",
                "upload",
                "pick_upload",
                "cancel_transfer",
                "set_window_projects",
                "set_viewing",
                "claim_notice",
                "set_menu",
                "relaunch",
            ])),
    )
    .expect("failed to run tauri-build")
}
