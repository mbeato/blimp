// A remote Blimp site runs in a separate browser profile with no native capabilities.
// The trusted shell only saves a canonical HTTPS origin and its random profile ID.
use crate::windows::{personal_window, Windows};
use tauri::{menu::{Menu, MenuItem, Submenu}, webview::NewWindowResponse, AppHandle, Manager, Url,
    WebviewUrl, WebviewWindowBuilder, Window};
use tauri_plugin_store::StoreExt;
use uuid::Uuid;

const STORE: &str = "installations.json";
const INVALID: &str = "Enter just the HTTPS address, such as https://blimp.example.org.";
const STORAGE: &str = "Could not read or save Blimp sites.";

fn site_url(input: &str) -> Result<Url, String> {
    let u = Url::parse(input).map_err(|_| INVALID)?;
    let address = input.strip_suffix('/').unwrap_or(input);
    let canonical = address.strip_suffix(":443").unwrap_or(address);
    if u.scheme() != "https" || !u.has_host()
        || u.host_str().unwrap_or_default().ends_with(".localhost")
        || !canonical.eq_ignore_ascii_case(&u.origin().ascii_serialization())
    {
        return Err(INVALID.into());
    }
    Ok(u)
}

fn can_navigate(site: &Url, target: &Url) -> bool {
    target.origin() == site.origin() && target.username().is_empty() && target.password().is_none()
        && matches!(target.path(), "/" | "/app") && target.query().is_none()
}

fn sites(app: &AppHandle) -> Result<Vec<(String, Uuid)>, String> {
    let mut saved = Vec::new();
    for (address, value) in app.store(STORE).map_err(|_| STORAGE)?.entries() {
        let id = Uuid::parse_str(value.as_str().ok_or(STORAGE)?).map_err(|_| STORAGE)?;
        saved.push((site_url(&address)?.origin().ascii_serialization(), id));
    }
    saved.sort();
    Ok(saved)
}

#[tauri::command]
pub fn list_installations(app: AppHandle) -> Result<Vec<String>, String> {
    Ok(sites(&app)?.into_iter().map(|(origin, _)| origin).collect())
}

#[cfg(not(target_os = "macos"))]
fn profile(app: &AppHandle, id: Uuid) -> Result<std::path::PathBuf, String> {
    Ok(app.path().app_local_data_dir().map_err(|_| STORAGE)?.join("sites").join(id.to_string()))
}

#[cfg(target_os = "macos")]
fn separate_stores() -> bool {
    std::process::Command::new("/usr/bin/sw_vers").arg("-productVersion").output().ok()
        .and_then(|out| String::from_utf8_lossy(&out.stdout).split('.').next()?.parse::<u32>().ok())
        .is_some_and(|version| version >= 14)
}

fn open(app: &AppHandle, url: Url, id: Uuid) -> Result<(), String> {
    let label = format!("site-{id}");
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        return window.set_focus().map_err(|e| e.to_string());
    }
    let title = format!("Blimp · {}", url.origin().ascii_serialization());
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url.clone()))
        .title(&title)
        .inner_size(1240.0, 810.0)
        .min_inner_size(390.0, 480.0)
        .on_navigation(move |target| can_navigate(&url, target))
        .on_document_title_changed(move |window, _| { let _ = window.set_title(&title); })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false);
    // WKWebView before macOS 14 has no separate persistent data stores.
    #[cfg(target_os = "macos")]
    let builder = if separate_stores() {
        builder.data_store_identifier(*id.as_bytes())
    } else {
        builder.incognito(true)
    };
    #[cfg(not(target_os = "macos"))]
    let builder = builder.data_directory(profile(app, id)?);
    builder.build().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn open_installation(app: AppHandle, origin: String) -> Result<(), String> {
    let url = site_url(&origin)?;
    let origin = url.origin().ascii_serialization();
    let store = app.store(STORE).map_err(|_| STORAGE)?;
    let id = match store.get(&origin) {
        Some(value) => Uuid::parse_str(value.as_str().ok_or(STORAGE)?).map_err(|_| STORAGE)?,
        None => {
            let id = Uuid::new_v4();
            store.set(&origin, id.to_string());
            store.save().map_err(|_| STORAGE)?;
            id
        }
    };
    open(&app, url, id)
}

#[tauri::command]
pub async fn forget_installation(app: AppHandle, origin: String) -> Result<(), String> {
    let store = app.store(STORE).map_err(|_| STORAGE)?;
    let Some(value) = store.get(&origin) else { return Ok(()) };
    let id = Uuid::parse_str(value.as_str().ok_or(STORAGE)?).map_err(|_| STORAGE)?;
    if let Some(window) = app.get_webview_window(&format!("site-{id}")) {
        window.destroy().map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    if separate_stores() {
        app.remove_data_store(*id.as_bytes()).await.map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let dir = profile(&app, id)?;
        if dir.exists() {
            std::fs::remove_dir_all(dir).map_err(|_| "Close the site and try again to remove its browser data.")?;
        }
    }
    store.delete(&origin);
    store.save().map_err(|_| STORAGE.to_string())
}

// Render the switcher in native chrome. Site content never receives the list of
// other installations, even when the account names on both sites are identical.
fn menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    #[cfg(target_os = "macos")]
    let bar = crate::menu::build(app, &crate::menu::fallback())?;
    #[cfg(not(target_os = "macos"))]
    let bar = Menu::new(app)?;
    let switcher = Submenu::new(app, "Switch Server", true)?;
    switcher.append(&MenuItem::with_id(app, "site-home", "Personal Blimp", true, None::<&str>)?)?;
    for (origin, id) in sites(app).unwrap_or_default() {
        switcher.append(&MenuItem::with_id(app, format!("site-{id}"), origin, true, None::<&str>)?)?;
    }
    #[cfg(target_os = "macos")]
    {
        use tauri::menu::PredefinedMenuItem;
        switcher.append(&PredefinedMenuItem::separator(app)?)?;
        switcher.append(&PredefinedMenuItem::close_window(app, Some("Close Window"))?)?;
    }
    bar.append(&switcher)?;
    Ok(bar)
}

pub fn show_menu(window: &Window) {
    if let Ok(menu) = menu(window.app_handle()) {
        #[cfg(target_os = "macos")]
        let _ = window.app_handle().set_menu(menu);
        #[cfg(not(target_os = "macos"))]
        let _ = window.set_menu(menu);
    }
}

pub fn switch(app: &AppHandle, id: &str) -> bool {
    let Some(action) = id.strip_prefix("site-") else { return false };
    if action == "home" {
        if let Some(window) = personal_window(app) {
            let _ = window.unminimize();
            let _ = window.set_focus();
        } else {
            let _ = crate::windows::create(app, &app.state::<Windows>(), "", None);
        }
    } else if let Ok(id) = Uuid::parse_str(action) {
        if let Some((origin, _)) = sites(app).unwrap_or_default().into_iter().find(|(_, i)| *i == id) {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Ok(url) = site_url(&origin) { let _ = open(&app, url, id); }
            });
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::windows::workbench;

    #[test]
    fn only_an_https_origin_can_be_saved() {
        assert_eq!(site_url("https://HOME.example.org/").unwrap().origin().ascii_serialization(), "https://home.example.org");
        assert_eq!(site_url("https://home.example.org:443/").unwrap().origin().ascii_serialization(), "https://home.example.org");
        assert!(site_url("https://home.example.org:8443").is_ok());
        for bad in ["", "http://home.test", "file:///home", "tauri://localhost", "https://user@home.test",
            "https://a:b@home.test", "https://home.test/?q=something", "https://home.test/#join=secret",
            "https://home.test/chat", "https://home.test/../", "https://ipc.localhost", "https://tauri.localhost",
            "https://home.test\\@office.test", "https://home.test\n.evil"] {
            assert!(site_url(bad).is_err(), "accepted {bad}");
        }
    }

    #[test]
    fn a_site_cannot_navigate_to_another_installation_or_native_ui() {
        let base = site_url("https://household.test").unwrap();
        for good in ["https://household.test", "https://household.test/app", "https://household.test/#join=sample"] {
            assert!(can_navigate(&base, &Url::parse(good).unwrap()));
        }
        for bad in ["http://household.test", "https://household.test:444", "https://office.test/",
            "https://household.test/files", "https://household.test/?token=x", "tauri://localhost", "blimp://session",
            "https://household.test.evil.example", "https://user@household.test"] {
            assert!(!can_navigate(&base, &Url::parse(bad).unwrap()));
        }
    }

    #[test]
    fn only_bundled_workbench_windows_receive_private_events() {
        for name in ["w-2", "main"] { assert!(workbench(name)); }
        for name in ["site-15", "site-main", "hosted", "pilot"] { assert!(!workbench(name)); }
        let cap: serde_json::Value = serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert_eq!(cap["webviews"], serde_json::json!(["main", "w-*"]));
        assert!(cap.get("remote").is_none());
    }
}
