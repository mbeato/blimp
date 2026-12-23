//! Several windows, each with project tabs (docs/superpowers/specs/2026-10-19-workbench-layout-design.md).
//! Rust keeps what each window has open, so ⌘K can focus a window that has a project, and it
//! decides which window sends a "waiting for you" notification: every window watches the same
//! sessions, and only the first to ask for a given wait gets to notify.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewUrl, WebviewWindowBuilder, Window};
use tauri_plugin_store::StoreExt;

// Only the bundled workbench receives personal session links and drag events.
pub fn workbench(label: &str) -> bool {
    label == "main" || label.starts_with("w-")
}

pub fn personal_window(app: &AppHandle) -> Option<Window> {
    app.get_window("main").or_else(|| app.windows().into_values().find(|w| workbench(w.label())))
}

/// A window closed this long before the app quits counts as part of quitting (⌘Q closes every
/// window, then the app ends), so it comes back at the next launch. One closed earlier was
/// closed on purpose and doesn't.
const QUIT_GRACE: Duration = Duration::from_secs(3);

/// What the next launch reopens, per window: its tabs (the page's layout, as JSON) and where it
/// was (logical x, y, width, height).
#[derive(Clone, Serialize, Deserialize)]
pub struct Saved {
    layout: String,
    bounds: Option<[f64; 4]>,
}

struct Open {
    label: String,
    saved: Saved,
    closed: Option<Instant>,
}

#[derive(Default)]
pub struct Windows {
    inner: Mutex<Inner>,
    next: AtomicU64,
}

#[derive(Clone, Serialize)]
pub struct OwnershipPayload {
    claimed: HashMap<String, Vec<String>>,
    primary: HashMap<String, String>,
}

#[derive(Default)]
struct Inner {
    /// Window label -> the "<server key>\n<folder>" of each of its tabs.
    projects: HashMap<String, Vec<String>>,
    /// Window label -> the "<server key>\n<folder>" of its unscoped (non-pop-out) tabs.
    unscoped_projects: HashMap<String, Vec<String>>,
    /// Window label -> the "<server key>/<session>"s on screen (one per terminal split), only
    /// while that window has focus.
    viewing: HashMap<String, Vec<String>>,
    /// Waits already announced: "<server key>/<session>/<wait start>".
    noticed: HashSet<String>,
    /// Window label -> the "<server key>/<session>" explicitly claimed across its tabs (active
    /// splits and kept split groups, plus all `owned` sessions on scoped tabs), kept while in the
    /// background too so sessions appear in at most one window at a time.
    shown: HashMap<String, Vec<String>>,
    /// "<server key>/<session>" -> the window that last took it on purpose (a click, a drop, ⌘K),
    /// until that window stops showing it: if another window shows it too, this one keeps it.
    taken: HashMap<String, String>,
    /// Window labels, the one focused most recently last: where windows overlap, a drop goes
    /// to the one most likely on top.
    focus_order: Vec<String>,
    /// Every window's tabs and place, in the order the windows opened, for the next launch.
    open: Vec<Open>,
    /// What the last run left, until the first window takes it (restore_windows).
    previous: Option<Vec<Saved>>,
    /// The window a session dragged out of another one is over (drag_hover), to tell it when
    /// the drag leaves.
    hovered: Option<String>,
    /// An external link can arrive before the first window installs its listener.
    pending_link: Option<String>,
}

impl Inner {
    /// Window `label` now shows `sessions`. A session is in one window at a time: one it just
    /// added that another window shows already (an empty terminal filled, a split group brought
    /// back) stays there, unless this window took it on purpose. Returns (window, session) for
    /// each window that lets a session go.
    fn show(&mut self, label: &str, sessions: Vec<String>) -> Vec<(String, String)> {
        let old = self.shown.insert(label.to_string(), sessions.clone()).unwrap_or_default();
        self.taken.retain(|s, l| l != label || !old.contains(s) || sessions.contains(s));
        let mut release = Vec::new();
        for s in sessions.iter().filter(|s| !old.contains(s)) {
            let others: Vec<&String> = self.shown.iter().filter(|(l, v)| *l != label && v.contains(s)).map(|(l, _)| l).collect();
            if others.is_empty() {
                continue;
            }
            if self.taken.get(s).is_some_and(|l| l == label) {
                release.extend(others.into_iter().map(|l| (l.clone(), s.clone())));
            } else {
                release.push((label.to_string(), s.clone()));
            }
        }
        release
    }

    /// Window `label` takes `session` on purpose: the other windows showing it, to let it go.
    fn take(&mut self, label: &str, session: &str) -> Vec<String> {
        self.taken.insert(session.to_string(), label.to_string());
        self.shown.iter().filter(|(l, v)| *l != label && v.iter().any(|s| s == session)).map(|(l, _)| l.clone()).collect()
    }

    fn set_ownership(&mut self, label: &str, claimed: Vec<String>, unscoped_projects: Vec<String>) -> Vec<(String, String)> {
        self.unscoped_projects.insert(label.to_string(), unscoped_projects);
        self.show(label, claimed)
    }

    fn primary_owners(&self) -> HashMap<String, String> {
        let mut primary = HashMap::new();
        for o in self.open.iter().filter(|o| o.closed.is_none()) {
            if let Some(projects) = self.unscoped_projects.get(&o.label) {
                for p in projects {
                    primary.entry(p.clone()).or_insert_with(|| o.label.clone());
                }
            }
        }
        // Fallback if a window reported unscoped_projects before save_window_layout added it to `open`.
        let mut extra: Vec<&String> = self.unscoped_projects.keys().filter(|l| !self.open.iter().any(|o| &o.label == *l)).collect();
        extra.sort();
        for label in extra {
            if let Some(projects) = self.unscoped_projects.get(label) {
                for p in projects {
                    primary.entry(p.clone()).or_insert_with(|| label.clone());
                }
            }
        }
        primary
    }

    fn ownership(&self) -> OwnershipPayload {
        let mut claimed = HashMap::new();
        for (label, sessions) in &self.shown {
            let filtered = sessions
                .iter()
                .filter(|s| !self.taken.get(*s).is_some_and(|owner| owner != label && self.shown.get(owner).is_some_and(|v| v.contains(*s))))
                .cloned()
                .collect();
            claimed.insert(label.clone(), filtered);
        }
        OwnershipPayload { claimed, primary: self.primary_owners() }
    }

    fn register_open(&mut self, label: &str, saved: Saved) {
        if let Some(o) = self.open.iter_mut().find(|o| o.label == label) {
            o.saved = saved;
            o.closed = None;
        } else {
            self.open.push(Open { label: label.to_string(), saved, closed: None });
        }
    }

    fn save_layout(&mut self, label: &str, layout: String, bounds: Option<[f64; 4]>) {
        match self.open.iter_mut().find(|o| o.label == label) {
            Some(o) => {
                o.saved.layout = layout;
                o.saved.bounds = o.saved.bounds.or(bounds);
            }
            None => self.open.push(Open { label: label.to_string(), saved: Saved { layout, bounds }, closed: None }),
        }
    }

    fn forget(&mut self, label: &str, now: Instant) {
        self.projects.remove(label);
        self.viewing.remove(label);
        self.shown.remove(label);
        self.unscoped_projects.remove(label);
        self.taken.retain(|_, l| l != label);
        self.focus_order.retain(|l| l != label);
        if let Some(o) = self.open.iter_mut().find(|o| o.label == label) {
            o.closed = Some(now);
        }
    }
}

/// The windows to save: open ones, and ones closed within QUIT_GRACE.
fn kept(open: &[Open], now: Instant) -> Vec<Saved> {
    open.iter().filter(|o| !o.saved.layout.is_empty() && o.closed.is_none_or(|t| now.duration_since(t) < QUIT_GRACE)).map(|o| o.saved.clone()).collect()
}

const STORE: &str = "windows.json";

impl Windows {
    /// At startup: what the last run's windows were, for restore_windows.
    pub fn load(&self, app: &AppHandle) {
        let saved = app
            .store(STORE)
            .ok()
            .and_then(|s| s.get("windows"))
            .and_then(|v| serde_json::from_value::<Vec<Saved>>(v).ok())
            .unwrap_or_default();
        self.inner.lock().unwrap().previous = Some(saved);
    }

    /// Writes what the next launch reopens. Live windows' places are read fresh.
    fn persist(&self, app: &AppHandle) {
        let list = {
            let mut inner = self.inner.lock().unwrap();
            for o in inner.open.iter_mut().filter(|o| o.closed.is_none()) {
                if let Some(w) = app.get_window(&o.label) {
                    o.saved.bounds = bounds(&w).or(o.saved.bounds);
                }
            }
            kept(&inner.open, Instant::now())
        };
        if let Ok(store) = app.store(STORE) {
            store.set("windows", serde_json::json!(list));
            let _ = store.save();
        }
    }

    /// A window closed: forget what it showed, and tell the others. Its tabs stay saved for a
    /// moment, in case this is the app quitting (QUIT_GRACE).
    pub fn forget(&self, app: &AppHandle, label: &str) {
        let ownership = {
            let mut inner = self.inner.lock().unwrap();
            inner.forget(label, Instant::now());
            inner.ownership()
        };
        let _ = app.emit("ownership", ownership);
        self.persist(app);
    }

    /// The app is ending: save once more (windows closed on purpose earlier drop out now).
    pub fn exiting(&self, app: &AppHandle) {
        self.persist(app);
    }

    /// A window moved or was resized: remember where it is (written with the next save, so a
    /// drag doesn't write the file at every step).
    pub fn moved(&self, window: &tauri::Window) {
        let b = bounds(window);
        let mut inner = self.inner.lock().unwrap();
        if let Some(o) = inner.open.iter_mut().find(|o| o.label == window.label() && o.closed.is_none()) {
            o.saved.bounds = b.or(o.saved.bounds);
        }
    }

    #[cfg(target_os = "macos")]
    pub fn open_session_link(&self, app: &AppHandle, url: tauri::Url) {
        if url.scheme() != "blimp" || url.host_str() != Some("session") || !url.path().is_empty() {
            return;
        }
        let label = {
            let mut inner = self.inner.lock().unwrap();
            inner.pending_link = Some(url.to_string());
            inner.focus_order.last().cloned()
        };
        let window = label.and_then(|l| app.get_window(&l)).or_else(|| personal_window(app));
        if let Some(w) = window {
            let _ = w.unminimize();
            let _ = w.set_focus();
            let _ = w.emit_to(w.label(), "session-link", ());
        } else {
            let _ = create(app, self, "", None);
        }
    }

    /// A window got focus.
    pub fn focused(&self, label: &str) {
        let mut inner = self.inner.lock().unwrap();
        inner.focus_order.retain(|l| l != label);
        inner.focus_order.push(label.to_string());
    }
}

#[tauri::command]
pub fn take_session_link(windows: State<'_, Windows>) -> Option<String> {
    windows.inner.lock().unwrap().pending_link.take()
}

/// Opens a new window. `init` is the state it starts in (a place, or a whole layout) as a query
/// string; it reaches the page as a JSON string, so nothing in it can run as script.
/// `at`: its top-left corner on screen (logical pixels), else where the system puts it.
pub fn create(app: &AppHandle, windows: &Windows, init: &str, at: Option<(f64, f64)>) -> Result<(), String> {
    create_sized(app, windows, init, at, None)
}

fn create_sized(app: &AppHandle, windows: &Windows, init: &str, at: Option<(f64, f64)>, size: Option<(f64, f64)>) -> Result<(), String> {
    create_with_saved(app, windows, init, at, size, None)
}

fn create_with_saved(
    app: &AppHandle,
    windows: &Windows,
    init: &str,
    at: Option<(f64, f64)>,
    size: Option<(f64, f64)>,
    saved: Option<Saved>,
) -> Result<(), String> {
    let n = windows.next.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("w-{n}");
    let init = serde_json::to_string(init).map_err(|e| e.to_string())?;
    let mut b = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("blimp")
        .inner_size(1400.0, 900.0)
        .min_inner_size(900.0, 600.0)
        .initialization_script(format!("window.__blimpInit = {init};"));
    if let Some((x, y)) = at {
        b = b.position(x, y);
    }
    if let Some((w, h)) = size {
        b = b.inner_size(w, h);
    }
    windows.inner.lock().unwrap().register_open(&label, saved.unwrap_or(Saved { layout: String::new(), bounds: None }));
    if let Err(e) = b.build() {
        windows.inner.lock().unwrap().open.retain(|o| o.label != label);
        return Err(e.to_string());
    }
    Ok(())
}

fn bounds(w: &Window) -> Option<[f64; 4]> {
    let scale = w.scale_factor().ok()?;
    let p = w.outer_position().ok()?.to_logical::<f64>(scale);
    let s = w.inner_size().ok()?.to_logical::<f64>(scale);
    Some([p.x, p.y, s.width, s.height])
}

/// Whether a saved place is still on one of the screens (a screen may have been unplugged).
fn on_screen(app: &AppHandle, b: &[f64; 4]) -> bool {
    app.available_monitors().unwrap_or_default().iter().any(|m| {
        let p = m.position().to_logical::<f64>(m.scale_factor());
        let s = m.size().to_logical::<f64>(m.scale_factor());
        b[0] >= p.x - 40.0 && b[1] >= p.y - 40.0 && b[0] < p.x + s.width - 100.0 && b[1] < p.y + s.height - 100.0
    })
}

fn percent(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// The window's tabs changed (the page's layout, as JSON): saved for the next launch.
#[tauri::command]
pub fn save_window_layout(app: AppHandle, window: Window, windows: State<'_, Windows>, layout: String) {
    {
        let mut inner = windows.inner.lock().unwrap();
        inner.save_layout(window.label(), layout, bounds(&window));
    }
    windows.persist(&app);
}

/// Once per launch, for the first window: the last run's windows. The caller becomes the first
/// of them (its tabs are returned, and it moves to where that window was); the others open where
/// they were. None: nothing to restore (or already done), so the caller starts as usual.
#[tauri::command]
pub fn restore_windows(app: AppHandle, window: Window, windows: State<'_, Windows>) -> Option<String> {
    let (first, list) = {
        let mut inner = windows.inner.lock().unwrap();
        let mut list = inner.previous.take()?;
        if list.is_empty() {
            return None;
        }
        let first = list.remove(0);
        inner.register_open(window.label(), first.clone());
        (first, list)
    };
    if let Some(b) = first.bounds.filter(|b| on_screen(&app, b)) {
        let _ = window.set_position(LogicalPosition::new(b[0], b[1]));
        let _ = window.set_size(LogicalSize::new(b[2], b[3]));
    }
    for s in list {
        let b = s.bounds.filter(|b| on_screen(&app, b));
        let _ = create_with_saved(&app, &windows, &format!("layout={}", percent(&s.layout)), b.map(|b| (b[0], b[1])), b.map(|b| (b[2], b[3])), Some(s));
    }
    Some(first.layout)
}

/// Whether the point (logical screen pixels) is on the window, and where in its page if so.
fn page_point(w: &Window, x: f64, y: f64) -> Option<(f64, f64)> {
    let scale = w.scale_factor().ok()?;
    let pos = w.outer_position().ok()?.to_logical::<f64>(scale);
    let size = w.outer_size().ok()?.to_logical::<f64>(scale);
    if x < pos.x || y < pos.y || x >= pos.x + size.width || y >= pos.y + size.height || !w.is_visible().unwrap_or(false) {
        return None;
    }
    let inner = w.inner_position().ok()?.to_logical::<f64>(scale);
    Some((x - inner.x, y - inner.y))
}

/// The window says which projects its tabs have open.
#[tauri::command]
pub fn set_window_projects(window: Window, windows: State<'_, Windows>, projects: Vec<String>) {
    let mut inner = windows.inner.lock().unwrap();
    inner.projects.insert(window.label().to_string(), projects);
}

/// Opens a new window starting from `init` (a place or a layout, as a query string).
#[tauri::command]
pub fn open_window(app: AppHandle, windows: State<'_, Windows>, init: String) -> Result<(), String> {
    create(&app, &windows, &init, None)
}

/// The blimp window other than `except` at (x, y) on screen (logical pixels), and the point in
/// its page. Where windows overlap, the most recently focused one (most likely on top).
fn window_at(app: &AppHandle, windows: &Windows, except: &str, x: f64, y: f64) -> Option<(Window, f64, f64)> {
    let order = windows.inner.lock().unwrap().focus_order.clone();
    let mut all: Vec<Window> = app.windows().into_values()
        .filter(|w| workbench(w.label()) && w.label() != except).collect();
    all.sort_by_key(|w| std::cmp::Reverse(order.iter().position(|l| l == w.label())));
    all.into_iter().find_map(|w| page_point(&w, x, y).map(|(px, py)| (w, px, py)))
}

/// A session dragged out of this window and let go at (x, y) on screen (logical pixels).
/// Over another blimp window: that window gets "drop-session" (the place, and the point in its
/// page) and comes forward; returns true. Over none: a new window opens there; returns false.
#[tauri::command]
pub fn drop_session(
    app: AppHandle,
    window: Window,
    windows: State<'_, Windows>,
    init: String,
    x: f64,
    y: f64,
) -> Result<bool, String> {
    hover(&app, &windows, None);
    if let Some((w, px, py)) = window_at(&app, &windows, window.label(), x, y) {
        let _ = w.set_focus();
        w.emit_to(w.label(), "drop-session", serde_json::json!({ "init": init, "x": px, "y": py }))
            .map_err(|e| e.to_string())?;
        return Ok(true);
    }
    create(&app, &windows, &init, Some((x - 60.0, y - 16.0)))?;
    Ok(false)
}

/// Says "drag-hover" to the window a drag is now over (`to`: its label and what it shows) and
/// "drag-hover" null to the one it was over before, if that's another.
fn hover(app: &AppHandle, windows: &Windows, to: Option<(&str, serde_json::Value)>) {
    let before = {
        let mut inner = windows.inner.lock().unwrap();
        std::mem::replace(&mut inner.hovered, to.as_ref().map(|(l, _)| l.to_string()))
    };
    if let Some(b) = before.filter(|b| to.as_ref().is_none_or(|(l, _)| l != b)) {
        let _ = app.emit_to(b.as_str(), "drag-hover", serde_json::Value::Null);
    }
    if let Some((l, v)) = to {
        let _ = app.emit_to(l, "drag-hover", v);
    }
}

/// A session dragged out of this window is at (x, y) on screen (logical pixels), not let go
/// yet: the blimp window there shows it coming ("drag-hover" with the place, the session's title
/// and the point in its page), and the one it left stops. `init` None: the drag ended or came
/// back. Returns whether a window is there.
#[tauri::command]
pub fn drag_hover(app: AppHandle, window: Window, windows: State<'_, Windows>, init: Option<String>, label: String, x: f64, y: f64) -> bool {
    let at = init.as_ref().and_then(|_| window_at(&app, &windows, window.label(), x, y));
    match (&init, &at) {
        (Some(init), Some((w, px, py))) => {
            hover(&app, &windows, Some((w.label(), serde_json::json!({ "init": init, "label": label, "x": px, "y": py }))));
            true
        }
        _ => {
            hover(&app, &windows, None);
            false
        }
    }
}

/// Focuses another window that has `project` in a tab and hands it `init` ("select-session").
/// false: no other window has it, and the caller opens it in a tab of its own.
#[tauri::command]
pub fn focus_project(
    app: AppHandle,
    window: Window,
    windows: State<'_, Windows>,
    project: String,
    init: String,
) -> Result<bool, String> {
    let label = {
        let inner = windows.inner.lock().unwrap();
        inner
            .primary_owners()
            .get(&project)
            .filter(|l| *l != window.label())
            .cloned()
            .or_else(|| inner.projects.iter().find(|(k, v)| *k != window.label() && v.contains(&project)).map(|(k, _)| k.clone()))
    };
    let Some(w) = label.and_then(|l| app.get_window(&l)) else {
        return Ok(false);
    };
    let _ = w.unminimize();
    let _ = w.set_focus();
    w.emit_to(w.label(), "select-session", init).map_err(|e| e.to_string())?;
    Ok(true)
}

/// Every session this window explicitly claims across its tabs and the unscoped projects it has
/// open. Every window gets the updated ownership map ("ownership"), and so does the caller.
#[tauri::command]
pub fn set_ownership(
    app: AppHandle,
    window: Window,
    windows: State<'_, Windows>,
    claimed: Vec<String>,
    unscoped_projects: Vec<String>,
) -> OwnershipPayload {
    let (ownership, release) = {
        let mut inner = windows.inner.lock().unwrap();
        let release = inner.set_ownership(window.label(), claimed, unscoped_projects);
        (inner.ownership(), release)
    };
    let _ = app.emit("ownership", ownership.clone());
    for (l, s) in release {
        let _ = app.emit_to(l.as_str(), "release-session", s);
    }
    ownership
}

/// A click on a session another window shows: that window comes forward and shows it
/// ("select-session" with `init`). false: no other window shows it.
#[tauri::command]
pub fn focus_session(
    app: AppHandle,
    window: Window,
    windows: State<'_, Windows>,
    session: String,
    init: String,
) -> Result<bool, String> {
    let label = {
        let inner = windows.inner.lock().unwrap();
        inner
            .taken
            .get(&session)
            .filter(|l| *l != window.label() && inner.shown.get(*l).is_some_and(|v| v.contains(&session)))
            .cloned()
            .or_else(|| inner.shown.iter().find(|(k, v)| *k != window.label() && v.contains(&session)).map(|(k, _)| k.clone()))
    };
    let Some(w) = label.and_then(|l| app.get_window(&l)) else {
        return Ok(false);
    };
    let _ = w.unminimize();
    let _ = w.set_focus();
    w.emit_to(w.label(), "select-session", init).map_err(|e| e.to_string())?;
    Ok(true)
}

/// This window shows a session on purpose (a click, a drop, ⌘K): other windows showing it stop
/// ("release-session"), so it's never on screen twice.
#[tauri::command]
pub fn take_session(app: AppHandle, window: Window, windows: State<'_, Windows>, session: String) {
    let labels = windows.inner.lock().unwrap().take(window.label(), &session);
    for l in labels {
        let _ = app.emit_to(l.as_str(), "release-session", session.clone());
    }
}

/// What this window shows while it has focus (empty when it loses focus).
#[tauri::command]
pub fn set_viewing(window: Window, windows: State<'_, Windows>, sessions: Vec<String>) {
    let mut inner = windows.inner.lock().unwrap();
    if sessions.is_empty() {
        inner.viewing.remove(window.label());
    } else {
        inner.viewing.insert(window.label().to_string(), sessions);
    }
}

/// Whether this window should announce a wait: no if a focused window shows that session,
/// or another window already announced this wait.
#[tauri::command]
pub fn claim_notice(windows: State<'_, Windows>, session: String, key: String) -> bool {
    let mut inner = windows.inner.lock().unwrap();
    if inner.viewing.values().any(|v| v.contains(&session)) {
        return false;
    }
    inner.noticed.insert(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(label: &str, closed: Option<Instant>) -> Open {
        Open { label: label.into(), saved: Saved { layout: label.into(), bounds: None }, closed }
    }

    #[test]
    fn closed_windows_drop_out_unless_the_app_is_quitting() {
        let now = Instant::now();
        let list = [open("main", None), open("w-1", Some(now - Duration::from_secs(1))), open("w-2", Some(now - Duration::from_secs(60)))];
        let names: Vec<String> = kept(&list, now).into_iter().map(|s| s.layout).collect();
        assert_eq!(names, ["main", "w-1"]);
    }

    fn shows(inner: &mut Inner, label: &str, sessions: &[&str]) -> Vec<(String, String)> {
        inner.show(label, sessions.iter().map(|s| s.to_string()).collect())
    }
    fn go(label: &str, session: &str) -> (String, String) {
        (label.into(), session.into())
    }

    #[test]
    fn a_session_another_window_has_stays_there_unless_taken() {
        let mut inner = Inner::default();
        assert!(shows(&mut inner, "main", &["s/a"]).is_empty());
        // Filled in on its own (a new window's empty terminal, a launch): this window lets it go.
        assert_eq!(shows(&mut inner, "w-1", &["s/a", "s/b"]), [go("w-1", "s/a")]);
        // Still shown in both until w-1 lets go: its other updates release nothing more.
        assert!(shows(&mut inner, "w-1", &["s/a", "s/b", "s/c"]).is_empty());
        assert!(shows(&mut inner, "w-1", &["s/b", "s/c"]).is_empty());
        // Taken on purpose: the other window lets it go, even if it's still listed there when
        // this window's update comes.
        assert_eq!(inner.take("w-1", "s/a"), ["main"]);
        assert_eq!(shows(&mut inner, "w-1", &["s/a", "s/b", "s/c"]), [go("main", "s/a")]);
        assert!(shows(&mut inner, "main", &[]).is_empty());
        // Back in main on its own while w-1 has it: main lets it go.
        assert_eq!(shows(&mut inner, "main", &["s/a"]), [go("main", "s/a")]);
    }

    #[test]
    fn a_take_lasts_until_that_window_stops_showing_it() {
        let mut inner = Inner::default();
        assert!(inner.take("main", "s/a").is_empty());
        shows(&mut inner, "main", &["s/a"]);
        shows(&mut inner, "main", &[]);
        shows(&mut inner, "w-1", &["s/a"]);
        // main shows it again on its own (a split group brought back): w-1 has it now, so w-1 keeps it.
        assert_eq!(shows(&mut inner, "main", &["s/a"]), [go("main", "s/a")]);
        // A take made before the window's update that shows it still counts.
        assert_eq!(inner.take("main", "s/a"), ["w-1"]);
        assert_eq!(shows(&mut inner, "main", &["s/a"]), Vec::<(String, String)>::new());
    }

    #[test]
    fn layouts_go_into_a_query_safely() {
        assert_eq!(percent(r#"{"a":"b c&d"}"#), "%7B%22a%22%3A%22b%20c%26d%22%7D");
    }

    #[test]
    fn two_unscoped_windows_pick_first_open_as_primary_and_promote_second_on_forget() {
        let mut inner = Inner::default();
        inner.open.push(open("main", None));
        inner.open.push(open("w-1", None));

        inner.set_ownership("main", vec![], vec!["s\n/proj".into()]);
        inner.set_ownership("w-1", vec![], vec!["s\n/proj".into()]);
        assert_eq!(inner.ownership().primary.get("s\n/proj").map(String::as_str), Some("main"));

        inner.forget("main", Instant::now());
        let o = inner.ownership();
        assert_eq!(o.primary.get("s\n/proj").map(String::as_str), Some("w-1"));
        assert!(!o.claimed.contains_key("main"));
    }

    #[test]
    fn scoped_popout_keeps_all_owned_sessions_claimed_until_closed() {
        let mut inner = Inner::default();
        inner.open.push(open("win1", None));
        inner.open.push(open("win2", None));

        inner.set_ownership("win1", vec!["s/a".into()], vec!["s\n/proj".into()]);
        // win2 is scoped and claims both s/b and s/c even when only s/b is focused in panes.
        inner.set_ownership("win2", vec!["s/b".into(), "s/c".into()], vec![]);

        let o = inner.ownership();
        assert_eq!(o.claimed.get("win1"), Some(&vec!["s/a".to_string()]));
        assert_eq!(o.claimed.get("win2"), Some(&vec!["s/b".to_string(), "s/c".to_string()]));
        assert_eq!(o.primary.get("s\n/proj").map(String::as_str), Some("win1"));

        // Closing win2 removes all its claims so s/b and s/c return to win1.
        inner.forget("win2", Instant::now());
        let after = inner.ownership();
        assert!(!after.claimed.contains_key("win2"));
    }

    #[test]
    fn take_transfers_session_from_win1_to_win2_and_releases_win1() {
        let mut inner = Inner::default();
        inner.open.push(open("win1", None));
        inner.open.push(open("win2", None));

        inner.set_ownership("win1", vec!["s/a".into(), "s/c".into()], vec!["s\n/proj".into()]);
        inner.set_ownership("win2", vec!["s/b".into()], vec![]);

        assert_eq!(inner.take("win2", "s/c"), vec!["win1".to_string()]);
        let release = inner.set_ownership("win2", vec!["s/b".into(), "s/c".into()], vec![]);
        assert_eq!(release, vec![go("win1", "s/c")]);

        // Even before win1 processes release-session, ownership.claimed assigns s/c exclusively to win2.
        let o = inner.ownership();
        assert_eq!(o.claimed.get("win1"), Some(&vec!["s/a".to_string()]));
        assert_eq!(o.claimed.get("win2"), Some(&vec!["s/b".to_string(), "s/c".to_string()]));

        // win1 processes release-session and drops s/c cleanly.
        assert!(inner.set_ownership("win1", vec!["s/a".into()], vec!["s\n/proj".into()]).is_empty());
        let o2 = inner.ownership();
        assert_eq!(o2.claimed.get("win1"), Some(&vec!["s/a".to_string()]));
        assert_eq!(o2.claimed.get("win2"), Some(&vec!["s/b".to_string(), "s/c".to_string()]));
    }

    #[test]
    fn primary_owners_respects_registered_open_order_even_when_save_layout_arrives_out_of_order() {
        let mut inner = Inner::default();
        // restore_windows registers main first, then w-1.
        inner.register_open("main", Saved { layout: "{}".into(), bounds: None });
        inner.register_open("w-1", Saved { layout: "{}".into(), bounds: None });

        // w-1's webview reports save_layout and set_ownership before main does.
        inner.save_layout("w-1", "{\"tabs\":[]}".into(), None);
        inner.save_layout("main", "{\"tabs\":[]}".into(), None);
        inner.set_ownership("w-1", vec![], vec!["s\n/proj".into()]);
        inner.set_ownership("main", vec![], vec!["s\n/proj".into()]);

        assert_eq!(inner.primary_owners().get("s\n/proj").map(String::as_str), Some("main"));
    }
}
