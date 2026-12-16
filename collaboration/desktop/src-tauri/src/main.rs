#[cfg(target_os = "macos")]
#[path = "../../../../app/src-tauri/src/menu.rs"]
mod menu;
#[cfg(target_os = "macos")]
#[path = "../../../../app/src-tauri/src/transfer.rs"]
mod transfer;
#[cfg(target_os = "macos")]
#[path = "../../../../app/src-tauri/src/windows.rs"]
mod windows;

// Finder transfers resolve the same provisioned endpoint as the private window.
// Dev has no general SSH commands or personal server store.
#[cfg(target_os = "macos")]
mod tunnel {
    pub struct Tunnels;

    impl Tunnels {
        pub fn endpoint(&self, id: &str) -> Option<(u16, String)> {
            let owner = id.strip_prefix("urby-")?;
            let data = super::mac::read_execution(owner.to_owned())?;
            let mut fields = data.lines();
            let token = fields.nth(2)?;
            let port = fields.nth(1)?.parse().ok()?;
            Some((port, token.to_owned()))
        }
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::{menu, transfer, tunnel, windows};
    use security_framework::passwords::{
        delete_generic_password, get_generic_password, set_generic_password,
    };
    use tauri::{Manager, RunEvent, WindowEvent};

    use std::os::unix::fs::MetadataExt;

    const SERVICE: &str = "dev.blimp.pilot";
    const ACCOUNT: &str = "device";

    #[tauri::command]
    fn read_device() -> Result<Option<String>, ()> {
        match get_generic_password(SERVICE, ACCOUNT) {
            Ok(bytes) => String::from_utf8(bytes).map(Some).map_err(|_| ()),
            Err(e) if e.code() == -25300 => Ok(None), // errSecItemNotFound
            Err(_) => Err(()),
        }
    }

    #[tauri::command]
    fn save_device(
        app: tauri::AppHandle,
        window: tauri::Window,
        value: Option<String>,
    ) -> Result<(), ()> {
        match value {
            Some(data) => set_generic_password(SERVICE, ACCOUNT, data.as_bytes()),
            None => delete_generic_password(SERVICE, ACCOUNT),
        }
        .map_err(|_| ())?;
        // Other windows must drop links and drafts from the previous account.
        for (label, other) in app.webview_windows() {
            if label != window.label() {
                other.reload().map_err(|_| ())?;
            }
        }
        Ok(())
    }

    // Installed independently on the developer's Mac. An invite or a workspace
    // admin role cannot provision an execution connection.
    #[tauri::command]
    pub(super) fn read_execution(owner: String) -> Option<String> {
        if owner.len() != 36 || !owner.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
            return None;
        }
        let dir = std::path::PathBuf::from(std::env::var_os("HOME")?)
            .join("Library/Application Support/dev.blimp.pilot");
        let account = format!("execution-{}", owner);
        let path = dir.join(&account);
        if let Ok(meta) = std::fs::symlink_metadata(&path) {
            if !meta.is_file()
                || meta.mode() & 0o777 != 0o600
                || meta.uid() != dir.metadata().ok()?.uid()
            {
                return None;
            }
            let data = std::fs::read_to_string(&path).ok()?;
            let fields: Vec<_> = data.lines().collect();
            if fields.len() != 5
                || fields[0] != owner
                || fields[1].len() != 36
                || fields[2].len() != 64
                || !fields[2].bytes().all(|b| b.is_ascii_hexdigit())
                || !fields[3].starts_with("/var/lib/")
                || !fields[3].ends_with("/blimp-dev")
                || fields[4].parse::<u16>().ok()? <= 1024
            {
                return None;
            }
            set_generic_password(SERVICE, &account, data.as_bytes()).ok()?;
            std::fs::remove_file(path).ok()?;
        }
        let bytes = get_generic_password(SERVICE, &account).ok()?;
        let data = String::from_utf8(bytes).ok()?;
        if data.lines().next()? != owner {
            return None;
        }
        // Phase 5 stored only the binding and bearer. Supply the two routing
        // fields separately without changing that Keychain item.
        if data.lines().count() == 3 {
            let route = std::fs::read_to_string(dir.join(format!("{}.route", account))).ok()?;
            return Some(format!("{}\n{}", data.trim_end(), route));
        }
        Some(data)
    }

    #[tauri::command]
    async fn open_collaboration(app: tauri::AppHandle) -> Result<(), String> {
        if let Some(window) = app.get_webview_window("pilot") {
            let _ = window.unminimize();
            return window.set_focus().map_err(|e| e.to_string());
        }
        tauri::WebviewWindowBuilder::new(&app, "pilot", tauri::WebviewUrl::App("index.html".into()))
            .title("Blimp Dev — Workspace")
            .inner_size(1180.0, 740.0)
            .min_inner_size(760.0, 540.0)
            .build()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    pub fn run() {
        tauri::Builder::default()
            .plugin(
                tauri::plugin::Builder::<tauri::Wry>::new("local")
                    .on_navigation(|_, url| {
                        url.scheme() == "tauri" && url.host_str() == Some("localhost")
                    })
                    .build(),
            )
            .menu(|app| menu::build(app, &menu::fallback()))
            .plugin(tauri_plugin_notification::init())
            .plugin(tauri_plugin_opener::init())
            .plugin(tauri_plugin_store::Builder::new().build())
            .plugin(tauri_plugin_dialog::init())
            .manage(tunnel::Tunnels)
            .manage(transfer::Transfers::default())
            .manage(windows::Windows::default())
            .setup(|app| {
                // The last run's windows, for the first window to reopen (restore_windows).
                app.state::<windows::Windows>().load(app.handle());
                Ok(())
            })
            .invoke_handler(tauri::generate_handler![
                read_device,
                save_device,
                read_execution,
                open_collaboration,
                windows::open_window,
                windows::focus_project,
                windows::drop_session,
                windows::drag_hover,
                windows::set_ownership,
                windows::focus_session,
                windows::take_session,
                windows::take_session_link,
                windows::save_window_layout,
                windows::restore_windows,
                transfer::download,
                transfer::upload,
                transfer::pick_upload,
                transfer::cancel_transfer,
                windows::set_window_projects,
                windows::set_viewing,
                windows::claim_notice,
                menu::set_menu,
            ])
            .on_window_event(|window, event| match event {
                WindowEvent::Destroyed => {
                    window
                        .state::<windows::Windows>()
                        .forget(window.app_handle(), window.label());
                    // The last window is gone, and with it the page that described the menu and
                    // would act on its items.
                    if window
                        .app_handle()
                        .webview_windows()
                        .keys()
                        .all(|l| l == window.label())
                    {
                        let _ = menu::show(window.app_handle(), &menu::fallback());
                    }
                }
                WindowEvent::Focused(true) => {
                    window.state::<windows::Windows>().focused(window.label())
                }
                WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                    window.state::<windows::Windows>().moved(window)
                }
                // Files let go on a window from Finder may be uploaded (the page gets the same event).
                // Only on the drop: a file merely dragged across the window isn't one.
                WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                    window.state::<transfer::Transfers>().allow(paths)
                }
                _ => {}
            })
            // A click on one of the page's menu items (menu.rs).
            .on_menu_event(|app, event| menu::clicked(app, event.id().as_ref()))
            .build(tauri::generate_context!())
            .expect("error while starting blimp")
            .run(|app, event| match event {
                RunEvent::Exit => app.state::<windows::Windows>().exiting(app),
                // Clicking the Dock icon with every window closed opens a new one, as Mac apps do.
                #[cfg(target_os = "macos")]
                RunEvent::Reopen {
                    has_visible_windows: false,
                    ..
                } => {
                    let _ = windows::create(app, &app.state::<windows::Windows>(), "", None);
                }
                _ => {}
            });
    }
}

fn main() {
    #[cfg(target_os = "macos")]
    mac::run();
    #[cfg(not(target_os = "macos"))]
    {
        let _: tauri::Context<tauri::Wry> = tauri::generate_context!();
        eprintln!("Use the private browser client on this platform.");
    }
}
