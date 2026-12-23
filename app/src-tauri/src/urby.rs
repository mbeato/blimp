// This Mac's provisioned Urby host and Keychain grants are independent of personal servers.
use std::io::{BufRead, BufReader};
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::Duration;
use tauri::{Emitter, Manager, State, WebviewWindow as Window};

#[derive(Default)]
pub struct Urby {
    windows: Mutex<std::collections::HashSet<String>>,
    forward: Mutex<Option<Forward>>,
}

struct Forward {
    child: Child,
    ports: [u16; 2],
}

impl Drop for Forward {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn ssh(home: &Path, pin: &str, ports: [u16; 2]) -> Option<Command> {
    let fields: Vec<_> = pin.split_whitespace().collect();
    if fields.len() != 3 || fields[1] != "ssh-ed25519" {
        return None;
    }
    let host = fields[0].parse::<Ipv4Addr>().ok()?;
    let mut cmd = Command::new("/usr/bin/ssh");
    cmd.args([
        "-F",
        "/dev/null",
        "-NT",
        "-o",
        "BatchMode=yes",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "ConnectTimeout=8",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=2",
        "-o",
        "GlobalKnownHostsFile=/dev/null",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "PermitLocalCommand=yes",
        "-o",
        "LocalCommand=/bin/echo ready",
        "-i",
    ])
    .arg(home.join(".ssh/id_ed25519"))
    .arg("-o")
    .arg(format!(
        "UserKnownHostsFile=\"{}/Applications/.blimp-dev-urby-host\"",
        home.display()
    ));
    for (local, remote) in ports.into_iter().zip([17428, 17429]) {
        cmd.arg("-L")
            .arg(format!("127.0.0.1:{local}:127.0.0.1:{remote}"));
    }
    cmd.arg(format!("blimp-air@{host}"));
    Some(cmd)
}

fn home() -> Result<PathBuf, &'static str> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or("Missing home folder.")
}

const OFFLINE: &str = "Urby is offline. Retrying automatically.";
const SETUP: &str = "This Mac needs the Urby connection set up first.";

fn start() -> Result<Forward, &'static str> {
    let home = home()?;
    let pin = std::fs::read_to_string(home.join("Applications/.blimp-dev-urby-host"))
        .map_err(|_| SETUP)?;
    let reserve = || TcpListener::bind("127.0.0.1:0").map_err(|_| OFFLINE);
    let listeners = [reserve()?, reserve()?];
    let ports = [
        listeners[0].local_addr().map_err(|_| OFFLINE)?.port(),
        listeners[1].local_addr().map_err(|_| OFFLINE)?.port(),
    ];
    let mut cmd = ssh(&home, &pin, ports).ok_or(SETUP)?;
    drop(listeners);
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| OFFLINE)?;
    let mut forward = Forward { child, ports };
    // OpenSSH runs LocalCommand only after authentication and both local binds.
    let stdout = forward.child.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(stdout).read_line(&mut line);
        let _ = tx.send(line);
    });
    if rx.recv_timeout(Duration::from_secs(12)).as_deref() != Ok("ready\n") {
        return Err(OFFLINE);
    }
    Ok(forward)
}

impl Urby {
    pub fn close(&self) {
        self.windows.lock().unwrap().clear();
        self.forward.lock().unwrap().take();
    }

    pub fn release(&self, label: &str) {
        let mut windows = self.windows.lock().unwrap();
        if windows.remove(label) && windows.is_empty() {
            // A launch still in progress rechecks the window set before returning.
            if let Ok(mut current) = self.forward.try_lock() {
                current.take();
            }
        }
    }

    fn connect(&self, label: &str) -> Result<[u16; 2], &'static str> {
        let mut current = self.forward.lock().unwrap();
        if !self.windows.lock().unwrap().contains(label) {
            return Err(OFFLINE);
        }
        if !current
            .as_mut()
            .is_some_and(|f| matches!(f.child.try_wait(), Ok(None)))
        {
            current.take();
            *current = Some(start()?);
        }
        let windows = self.windows.lock().unwrap();
        if windows.is_empty() {
            current.take();
        }
        if !windows.contains(label) {
            return Err(OFFLINE);
        }
        let ports = current.as_ref().unwrap().ports;
        drop(current);
        Ok(ports)
    }
}

fn local(window: &Window) -> bool {
    window
        .url()
        .is_ok_and(|url| url.scheme() == "tauri" && url.host_str() == Some("localhost"))
}

#[tauri::command]
pub async fn urby_connection(
    window: Window,
    enabled: bool,
) -> Result<Option<[u16; 2]>, &'static str> {
    if !local(&window) || !cfg!(target_os = "macos") {
        return Err(SETUP);
    }
    let state = window.state::<Urby>();
    if !enabled {
        state.release(window.label());
        return Ok(None);
    }
    state
        .windows
        .lock()
        .unwrap()
        .insert(window.label().to_owned());
    tauri::async_runtime::spawn_blocking(move || {
        window.state::<Urby>().connect(window.label()).map(Some)
    })
    .await
    .map_err(|_| OFFLINE)?
}

fn connected(window: &Window, state: State<'_, Urby>) -> Result<(), ()> {
    if local(window)
        && state.windows.lock().unwrap().contains(window.label())
        && state.forward.try_lock().is_ok_and(|mut current| {
            current
                .as_mut()
                .is_some_and(|f| matches!(f.child.try_wait(), Ok(None)))
        })
    {
        return Ok(());
    }
    Err(())
}

#[cfg(target_os = "macos")]
const DEVICE_SERVICE: &str = "dev.blimp.app.urby";
#[cfg(target_os = "macos")]
const PILOT: &str = "dev.blimp.pilot";

#[cfg(target_os = "macos")]
fn read(service: &str, name: &str) -> Result<Option<String>, ()> {
    match security_framework::passwords::get_generic_password(service, name) {
        Ok(bytes) => String::from_utf8(bytes).map(Some).map_err(|_| ()),
        Err(e) if e.code() == -25300 => Ok(None),
        Err(_) => Err(()),
    }
}

#[tauri::command(async)]
pub fn read_device(window: Window, state: State<'_, Urby>) -> Result<Option<String>, ()> {
    connected(&window, state)?;
    #[cfg(target_os = "macos")]
    {
        if let Some(device) = read(DEVICE_SERVICE, "device")? {
            return Ok(Some(device));
        }
        read(PILOT, "device")
    }
    #[cfg(not(target_os = "macos"))]
    Err(())
}

#[tauri::command(async)]
pub fn save_device(window: Window, state: State<'_, Urby>, value: String) -> Result<(), ()> {
    connected(&window, state)?;
    #[cfg(target_os = "macos")]
    security_framework::passwords::set_generic_password(DEVICE_SERVICE, "device", value.as_bytes())
        .map_err(|_| ())?;
    #[cfg(not(target_os = "macos"))]
    let _ = value;
    for (label, other) in window.webview_windows() {
        if crate::windows::workbench(&label) && label != window.label() {
            other
                .emit_to(other.label(), "collaboration-device-changed", ())
                .map_err(|_| ())?;
        }
    }
    Ok(())
}

// The pilot owns its grant. Never consume an import file or modify that Keychain item.
#[tauri::command(async)]
pub fn read_execution(
    window: Window,
    state: State<'_, Urby>,
    owner: String,
) -> Result<Option<String>, ()> {
    connected(&window, state)?;
    if owner.len() != 36 || !owner.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
        return Err(());
    }
    #[cfg(target_os = "macos")]
    {
        let name = format!("execution-{owner}");
        let Some(mut value) = read(PILOT, &name)? else {
            return Ok(None);
        };
        if value.lines().count() == 3 {
            let route = home()
                .map_err(|_| ())?
                .join("Library/Application Support/dev.blimp.pilot")
                .join(format!("{name}.route"));
            value = format!(
                "{}\n{}",
                value.trim_end(),
                std::fs::read_to_string(route).map_err(|_| ())?
            );
        }
        Ok(Some(value))
    }
    #[cfg(not(target_os = "macos"))]
    Err(())
}

// A project is reached through the second Urby forward, never a personal tunnel.
// The page identifies the connected environment. Only native state supplies the
// destination and the existing execution grant used to authenticate the upload.
#[derive(serde::Deserialize)]
pub struct ProjectUpload {
    owner: String,
    workspace: String,
    base: String,
}

impl ProjectUpload {
    fn token(&self, records: &str, port: u16, dir: &str) -> Option<String> {
        if self.base != format!("http://127.0.0.1:{port}") {
            return None;
        }
        let mut routes = records
            .trim()
            .split("\n\n")
            .filter(|r| r.lines().nth(4) == Some("17429"));
        let fields: Vec<_> = routes.next()?.lines().collect();
        if routes.next().is_some()
            || !(5..=6).contains(&fields.len())
            || fields[0] != self.owner
            || fields[1] != self.workspace
            || fields[2].len() != 64
            || !fields[2].bytes().all(|c| c.is_ascii_hexdigit())
            || dir != format!("{}/.blimp/uploads", fields[3])
        {
            return None;
        }
        Some(fields[2].to_owned())
    }

    pub fn endpoint(
        &self,
        window: &tauri::Window,
        dir: &str,
    ) -> Result<(u16, String), &'static str> {
        let view = window.get_webview_window(window.label()).ok_or(OFFLINE)?;
        let state = window.state::<Urby>();
        let records = read_execution(view, state.clone(), self.owner.clone())
            .map_err(|_| OFFLINE)?
            .ok_or(SETUP)?;
        let current = state.forward.try_lock().map_err(|_| OFFLINE)?;
        let port = current.as_ref().ok_or(OFFLINE)?.ports[1];
        let token = self
            .token(&records, port, dir)
            .ok_or("Check the project connection and try again.")?;
        Ok((port, token))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_upload_matches_only_the_active_environment_and_its_upload_folder() {
        let mut project = ProjectUpload {
            owner: "owner".into(),
            workspace: "workspace".into(),
            base: "http://127.0.0.1:50124".into(),
        };
        let records = format!("owner\nworkspace\n{}\n/home/test\n17429", "a".repeat(64));
        let dir = "/home/test/.blimp/uploads";
        assert_eq!(project.token(&records, 50124, dir), Some("a".repeat(64)));
        assert!(project.token(&records, 50123, dir).is_none());
        assert!(project.token(&records, 50124, "/home/test").is_none());
        assert!(project
            .token(&records.replace("17429", "17430"), 50124, dir)
            .is_none());
        assert!(project
            .token(&format!("{records}\n\n{records}"), 50124, dir)
            .is_none());
        assert!(project
            .token(
                &records.replace(&"a".repeat(64), &"z".repeat(64)),
                50124,
                dir
            )
            .is_none());
        project.workspace = "other".into();
        assert!(project.token(&records, 50124, dir).is_none());
    }

    #[test]
    fn closing_one_window_keeps_the_other_subscription() {
        let urby = Urby::default();
        urby.windows
            .lock()
            .unwrap()
            .extend(["main".into(), "second".into()]);
        urby.release("main");
        assert!(urby.windows.lock().unwrap().contains("second"));
        assert!(urby.connect("main").is_err());
        urby.release("second");
        assert!(urby.windows.lock().unwrap().is_empty());
        assert!(urby.connect("second").is_err());
    }

    #[test]
    fn only_the_provisioned_host_and_two_loopback_routes() {
        let home = Path::new("/Users/test");
        for pin in [
            "",
            "-oProxyCommand=oops ssh-ed25519 key",
            "example.com ssh-ed25519 key",
            "192.0.2.1 ssh-ed25519 key\n192.0.2.2 ssh-ed25519 key",
        ] {
            assert!(ssh(home, pin, [50123, 50124]).is_none());
        }
        let cmd = ssh(home, "192.0.2.1 ssh-ed25519 key", [50123, 50124]).unwrap();
        let args: Vec<_> = cmd.get_args().map(|v| v.to_str().unwrap()).collect();
        assert!(args.contains(&"StrictHostKeyChecking=yes"));
        assert!(args.contains(&"ExitOnForwardFailure=yes"));
        assert!(args.contains(&"127.0.0.1:50123:127.0.0.1:17428"));
        assert!(args.contains(&"127.0.0.1:50124:127.0.0.1:17429"));
        assert_eq!(args.last(), Some(&"blimp-air@192.0.2.1"));
    }
}
