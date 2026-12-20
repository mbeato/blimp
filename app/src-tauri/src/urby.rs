// This Mac's provisioned Urby host and Keychain grants are independent of personal servers.
use std::io::{BufRead, BufReader};
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::Duration;
use tauri::{Emitter, Manager, State, WebviewWindow as Window};

#[derive(Default)]
pub struct Urby(Mutex<Option<Forward>>);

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
        self.0.lock().unwrap().take();
    }

    fn connect(&self) -> Result<[u16; 2], &'static str> {
        let mut current = self.0.lock().unwrap();
        if let Some(f) = current.as_mut() {
            if matches!(f.child.try_wait(), Ok(None)) {
                return Ok(f.ports);
            }
        }
        current.take();
        let forward = start()?;
        let ports = forward.ports;
        *current = Some(forward);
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
    tauri::async_runtime::spawn_blocking(move || {
        let state = window.state::<Urby>();
        if !enabled {
            state.close();
            return Ok(None);
        }
        state.connect().map(Some)
    })
    .await
    .map_err(|_| OFFLINE)?
}

fn connected(window: &Window, state: State<'_, Urby>) -> Result<(), ()> {
    if local(window)
        && state
            .0
            .lock()
            .unwrap()
            .as_mut()
            .is_some_and(|f| matches!(f.child.try_wait(), Ok(None)))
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

#[tauri::command]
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

#[tauri::command]
pub fn save_device(window: Window, state: State<'_, Urby>, value: String) -> Result<(), ()> {
    connected(&window, state)?;
    #[cfg(target_os = "macos")]
    security_framework::passwords::set_generic_password(DEVICE_SERVICE, "device", value.as_bytes())
        .map_err(|_| ())?;
    #[cfg(not(target_os = "macos"))]
    let _ = value;
    for (label, other) in window.webview_windows() {
        if label != window.label() {
            other
                .emit_to(other.label(), "collaboration-device-changed", ())
                .map_err(|_| ())?;
        }
    }
    Ok(())
}

// The pilot owns its grant. Never consume an import file or modify that Keychain item.
#[tauri::command]
pub fn read_execution(window: Window, state: State<'_, Urby>, owner: String) -> Option<String> {
    connected(&window, state).ok()?;
    if owner.len() != 36 || !owner.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        let name = format!("execution-{owner}");
        let mut value = read(PILOT, &name).ok()??;
        if value.lines().count() == 3 {
            let route = home()
                .ok()?
                .join("Library/Application Support/dev.blimp.pilot")
                .join(format!("{name}.route"));
            value = format!(
                "{}\n{}",
                value.trim_end(),
                std::fs::read_to_string(route).ok()?
            );
        }
        return Some(value);
    }
    #[cfg(not(target_os = "macos"))]
    None
}

#[cfg(test)]
mod tests {
    use super::*;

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
