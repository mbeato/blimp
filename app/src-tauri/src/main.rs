// The native half of the blimp app: it opens SSH tunnels to blimpd and hosts the UI.
// Sessions, terminals and files all live in the UI, which talks to blimpd through the tunnel.

mod installations;
mod menu;
mod relaunch;
mod transfer;
mod tunnel;
mod windows;
mod urby;

use tauri::{Manager, RunEvent, WindowEvent};

fn main() {
    let builder = tauri::Builder::default();
    // A small menu until the first window describes the full one (menu.rs).
    #[cfg(target_os = "macos")]
    let builder = builder.menu(|app| menu::build(app, &menu::fallback()));
    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(urby::Urby::default())
        .manage(tunnel::Tunnels::default())
        .manage(transfer::Transfers::default())
        .manage(windows::Windows::default())
        .setup(|app| {
            // The last run's windows, for the first window to reopen (restore_windows).
            app.state::<windows::Windows>().load(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            installations::list_installations,
            installations::open_installation,
            installations::forget_installation,
            urby::urby_connection,
            urby::read_device,
            urby::save_device,
            urby::read_execution,
            tunnel::connect,
            tunnel::disconnect,
            tunnel::drop_tunnel,
            tunnel::forward_port,
            tunnel::unforward_port,
            tunnel::update_server,
            tunnel::install_server,
            tunnel::ssh_hosts,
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
            relaunch::relaunch
        ])
        .on_window_event(|window, event| match event {
            _ if !windows::workbench(window.label()) => {
                if matches!(event, WindowEvent::Focused(true)) {
                    installations::show_menu(window);
                }
            }
            WindowEvent::Destroyed => {
                window.state::<urby::Urby>().release(window.label());
                window.state::<windows::Windows>().forget(window.app_handle(), window.label());
                // The last window is gone, and with it the page that described the menu and
                // would act on its items.
                if window.app_handle().webview_windows().keys().all(|l| !windows::workbench(l) || l == window.label()) {
                    let _ = menu::show(window.app_handle(), &menu::fallback());
                }
            }
            WindowEvent::Focused(true) => window.state::<windows::Windows>().focused(window.label()),
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => window.state::<windows::Windows>().moved(window),
            // Files let go on a window from Finder may be uploaded (the page gets the same event).
            // Only on the drop: a file merely dragged across the window isn't one.
            WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => window.state::<transfer::Transfers>().allow(paths),
            _ => {}
        })
        // A click on one of the page's menu items (menu.rs).
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if !installations::switch(app, id) {
                menu::clicked(app, id)
            }
        })
        .build(tauri::generate_context!())
        .expect("error while starting blimp")
        .run(|app, event| match event {
            // ssh children would otherwise outlive the app and keep their tunnels open.
            RunEvent::Exit => {
                app.state::<windows::Windows>().exiting(app);
                app.state::<urby::Urby>().close();
                app.state::<tunnel::Tunnels>().close_all()
            }
            #[cfg(target_os = "macos")]
            RunEvent::Opened { urls } => {
                for url in urls {
                    app.state::<windows::Windows>().open_session_link(app, url);
                }
            }
            // Clicking the Dock icon with every window closed opens a new one, as Mac apps do.
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { has_visible_windows: false, .. } => {
                let _ = windows::create(app, &app.state::<windows::Windows>(), "", None);
            }
            _ => {}
        });
}
