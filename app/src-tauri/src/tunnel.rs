// SSH tunnels from the app to blimpd (see "Connection" in docs/DESIGN.md).
//
// Each server gets one `ssh -T -L 127.0.0.1:<port>:<home>/.blimp/blimpd.sock` child. The UI
// talks HTTP and WebSocket to that local port with the token; this file only starts, reuses
// and stops the tunnels, and tells the UI when one dies so it can reconnect.

use std::collections::{HashMap, VecDeque};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::process::{Child, ChildStderr, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

// Apps opened from Finder get a bare PATH, so use the system ssh by its full path on macOS.
#[cfg(target_os = "macos")]
const SSH: &str = "/usr/bin/ssh";
#[cfg(not(target_os = "macos"))]
const SSH: &str = "ssh";

// Prints the home folder (for the socket path), then the token.
const INFO_CMD: &str = r#"printf "%s\n" "$HOME"; cat "$HOME/.blimp/token""#;

// Updates blimpd on the server to the latest release (the release's own install.sh; it
// restarts blimpd, and sessions keep running: zmx holds them).
const UPDATE_CMD: &str = "curl -fsSL https://github.com/mbeato/blimp/releases/latest/download/install.sh | sh";

// The tunnel's command on the server, in place of -N: it runs until the app's end of ssh's stdin
// closes. The app holds that pipe, so however the app ends (quit, kill, crash) the kernel closes
// it, cat sees EOF and exits, and ssh ends with its session. With -N, ssh outlived the app.
const TUNNEL_CMD: &str = "cat >/dev/null";

/// Debug builds only: BLIMP_REMOTE_DIR (an absolute path on the server, plain characters
/// only) replaces ~/.blimp there, so app/e2e-native can reach a test blimpd on its own socket
/// without touching the real one. Release builds never read the variable.
fn remote_dir() -> Option<String> {
    #[cfg(debug_assertions)]
    if let Ok(d) = std::env::var("BLIMP_REMOTE_DIR") {
        if d.starts_with('/')
            && d.chars()
                .all(|c| c.is_ascii_alphanumeric() || "._/-".contains(c))
        {
            return Some(d);
        }
    }
    None
}

const HEALTH_TIMEOUT: Duration = Duration::from_secs(10);
const STDERR_WAIT: Duration = Duration::from_secs(1);

/// A server as the user entered it in "Add server".
#[derive(Debug, Clone)]
struct Target {
    host: String,
    user: Option<String>,
    port: Option<u16>,
}

impl Target {
    fn new(host: String, user: Option<String>, port: Option<u16>) -> Result<Target, String> {
        let host = host.trim().to_string();
        // A blank user field means "whatever ssh picks" (~/.ssh/config, else the local name).
        let user = user.map(|u| u.trim().to_string()).filter(|u| !u.is_empty());
        if host.is_empty() {
            return Err("Enter a host to connect to.".into());
        }
        // ssh would read a leading "-" as an option (say -oProxyCommand=...), so refuse it,
        // even though `--` comes before the destination too. Whitespace and control
        // characters are never part of a real name and could split or hide text in a command.
        for s in std::iter::once(&host).chain(user.as_ref()) {
            if s.starts_with('-') || s.chars().any(|c| c.is_whitespace() || c.is_control()) {
                return Err(format!("\"{s}\" isn't a valid host or user name."));
            }
        }
        Ok(Target { host, user, port })
    }

    /// `user@host:port`, leaving out what the user left out (ssh fills those in from
    /// ~/.ssh/config, which the app can't see), so one server entry always has one id.
    fn id(&self) -> String {
        let mut id = self.destination();
        if let Some(p) = self.port {
            id.push_str(&format!(":{p}"));
        }
        id
    }

    fn destination(&self) -> String {
        match &self.user {
            Some(u) => format!("{u}@{}", self.host),
            None => self.host.clone(),
        }
    }

    /// `[-p PORT] -- [USER@]HOST`, the end of both ssh command lines. `--` makes ssh read
    /// the destination as a name, never as an option.
    fn dest_args(&self) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(p) = self.port {
            args.extend(["-p".into(), p.to_string()]);
        }
        args.push("--".into());
        args.push(self.destination());
        args
    }

    fn info_args(&self) -> Vec<String> {
        let mut args = strings(&["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]);
        args.extend(self.dest_args());
        args.push(match remote_dir() {
            Some(d) => format!(r#"printf "%s\n" "$HOME"; cat "{d}/token""#),
            None => INFO_CMD.into(),
        });
        args
    }

    fn tunnel_args(&self, port: u16, home: &str) -> Vec<String> {
        let mut args = strings(&[
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            // With ControlMaster/ControlPersist in ~/.ssh/config, ssh would hand the forward
            // to a shared master and exit at once, leaving a tunnel the app can't stop.
            "-o",
            "ControlMaster=no",
            "-o",
            "ControlPath=none",
            "-L",
        ]);
        let dir = remote_dir().unwrap_or_else(|| format!("{home}/.blimp"));
        args.push(format!("127.0.0.1:{port}:{dir}/blimpd.sock"));
        args.extend(self.dest_args());
        args.push(TUNNEL_CMD.into());
        args
    }
}

impl Target {
    fn update_args(&self) -> Vec<String> {
        // ServerAlive: a server that stops answering mid-install ends the ssh within about a
        // minute, so Update server and Install blimpd never wait forever.
        let mut args = strings(&[
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
        ]);
        args.extend(self.dest_args());
        args.push(UPDATE_CMD.into());
        args
    }

    /// A port forward (Open in Browser on the server's localhost): local `port` to `host:remote` on the server (host is
    /// 127.0.0.1 or ::1). Tied to the app's lifetime the same way as the tunnel (TUNNEL_CMD).
    fn forward_args(&self, port: u16, host: &str, remote: u16) -> Vec<String> {
        let mut args = strings(&[
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "-o",
            "ControlMaster=no",
            "-o",
            "ControlPath=none",
            "-L",
        ]);
        let host = if host == "::1" { "[::1]" } else { "127.0.0.1" };
        args.push(format!("127.0.0.1:{port}:{host}:{remote}"));
        args.extend(self.dest_args());
        args.push(TUNNEL_CMD.into());
        args
    }
}

fn strings(s: &[&str]) -> Vec<String> {
    s.iter().map(|s| s.to_string()).collect()
}

fn ssh() -> Command {
    let mut cmd = Command::new(SSH);
    cmd.env("PATH", ssh_path(&std::env::var("PATH").unwrap_or_default()));
    cmd
}

/// ssh runs ProxyCommand and `Match exec` helpers with our PATH, which is launchd's bare
/// one when the app is opened from Finder. Add Homebrew's folders so helpers such as
/// cloudflared are found the way they are in Terminal.
fn ssh_path(inherited: &str) -> String {
    let mut dirs: Vec<&str> = inherited.split(':').filter(|d| !d.is_empty()).collect();
    for d in ["/opt/homebrew/bin", "/usr/local/bin"] {
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    dirs.join(":")
}

/// Reads the info call's output. Shell startup files on the server can print text of
/// their own first, so the answer is the last two lines.
fn parse_info(out: &str) -> Option<(String, String)> {
    let mut lines = out.lines().map(str::trim).filter(|l| !l.is_empty()).rev();
    let token = lines.next()?;
    let home = lines.next()?;
    if !home.starts_with('/') || !token.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some((home.to_string(), token.to_string()))
}

/// ssh's last stderr line says what went wrong; earlier ones are banners and warnings.
fn last_line(stderr: &str) -> &str {
    stderr
        .lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty())
        .unwrap_or("")
}

/// ssh reached the server, but reading blimpd's token there failed. The UI knows this error by
/// these words and offers Install blimpd (isNotSetUp in app/src/lib/hints.ts).
fn not_set_up(host: &str) -> String {
    format!("blimpd isn't set up on {host}")
}

/// The `Host` names in an ssh config, for Add server's suggestions: patterns (`*`, `?`, `!`)
/// left out, as are names ssh would read as an option; each name once, at most 200.
fn config_hosts(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in text.lines().map(str::trim) {
        // "Host a b", "host a", "Host=a" and "Host = a" all name hosts (keywords ignore case).
        let Some(i) = line.find(|c: char| c.is_whitespace() || c == '=') else {
            continue;
        };
        if !line[..i].eq_ignore_ascii_case("host") {
            continue;
        }
        let rest = line[i..].trim_start();
        let rest = rest.strip_prefix('=').unwrap_or(rest);
        for name in rest.split_whitespace() {
            if name.starts_with('#') {
                break;
            }
            let pattern = name.contains(['*', '?', '!', '"']);
            if pattern || name.starts_with('-') || name.chars().any(char::is_control) || out.iter().any(|n| n == name) {
                continue;
            }
            if out.len() == 200 {
                return out;
            }
            out.push(name.to_string());
        }
    }
    out
}

fn with_detail(msg: String, detail: &str) -> String {
    if detail.is_empty() {
        format!("{msg}.")
    } else {
        format!("{msg}: {detail}")
    }
}

/// What `connect` returns to the UI.
#[derive(Clone, Serialize)]
pub struct Conn {
    id: String,
    port: u16,
    token: String,
    home: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
}

#[derive(Clone, Serialize)]
struct Closed {
    id: String,
}

struct Forward {
    local: u16,
    child: Child,
    users: u32,
}

struct Tunnel {
    serial: u64,
    child: Child,
    conn: Conn,
    /// For more ssh children to the same server (port forwards).
    target: Target,
}

#[derive(Default)]
pub struct Tunnels {
    inner: Mutex<Inner>,
    // Tells a stale watcher apart from the current tunnel after a reconnect.
    next_serial: AtomicU64,
}

#[derive(Default)]
struct Inner {
    /// The live tunnels, by id.
    map: HashMap<String, Tunnel>,
    /// ssh children still waiting for /health, by serial, with their id. Kept here so
    /// disconnect and close_all can stop them too.
    starting: HashMap<u64, (String, Child)>,
    /// Cached `(home, token)` per server id from the last `info_args()` call, so reconnects
    /// skip the first SSH handshake. Invalidated if a cached connect fails.
    info_cache: HashMap<String, (String, String)>,
    /// Set once the app is exiting; no tunnel may start after that.
    closing: bool,
    /// Port forwards: (server id, host, port on the server) -> the forward. Two
    /// tabs on one port share it; it closes when the last one does.
    forwards: HashMap<(String, String, u16), Forward>,
    tries: Tries,
}

/// Cancels kept for tries whose connect hasn't started (or has already ended): enough for any
/// real page, few enough that a page can't grow the list.
const MAX_EARLY_CANCELS: usize = 32;
/// The page's try tokens are short random strings; anything longer isn't one.
const MAX_TRY_TOKEN: usize = 64;

/// Add server's tries (tryConnect in app/src/lib/connection.ts): connects that carry a token
/// the page made for that one try, so its Stop ends exactly that try. A cancel only ever stops
/// its own connect before it opens a tunnel; it never touches a tunnel by server id, so it
/// can't take another try's or a saved server's.
#[derive(Default)]
struct Tries {
    /// Tries whose connect is under way, by token: true once cancelled.
    running: HashMap<String, bool>,
    /// Cancels for tokens no connect is running with, oldest first. A cancel can reach Rust
    /// before its connect does, which then finds it here and stops at once.
    early: VecDeque<String>,
}

impl Tries {
    /// A connect with this token starts. false: it was cancelled already (or the token is bad).
    fn begin(&mut self, token: &str) -> bool {
        if token.len() > MAX_TRY_TOKEN {
            return false;
        }
        if let Some(i) = self.early.iter().position(|t| t == token) {
            self.early.remove(i);
            return false;
        }
        self.running.insert(token.to_string(), false);
        true
    }

    /// Whether a connect may go on; one without a token always may.
    fn may_go_on(&self, token: Option<&str>) -> bool {
        token.is_none_or(|t| self.running.get(t) == Some(&false))
    }

    fn cancel(&mut self, token: &str) {
        if let Some(cancelled) = self.running.get_mut(token) {
            *cancelled = true;
        } else if token.len() <= MAX_TRY_TOKEN && !self.early.iter().any(|t| t == token) {
            if self.early.len() == MAX_EARLY_CANCELS {
                self.early.pop_front();
            }
            self.early.push_back(token.to_string());
        }
    }

    /// The connect ended, whichever way.
    fn end(&mut self, token: &str) {
        self.running.remove(token);
    }
}

impl Tunnels {
    /// The local port and token of a live tunnel, for transfers done here (transfer.rs).
    pub fn endpoint(&self, id: &str) -> Option<(u16, String)> {
        let inner = self.inner.lock().unwrap();
        inner.map.get(id).map(|t| (t.conn.port, t.conn.token.clone()))
    }

    /// Stops every ssh, starting ones included. Their watchers then find nothing to report.
    pub fn close_all(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.closing = true;
        inner.info_cache.clear();
        for (_, t) in inner.map.drain() {
            stop(t.child);
        }
        for (_, (_, child)) in inner.starting.drain() {
            stop(child);
        }
        for (_, f) in inner.forwards.drain() {
            stop(f.child);
        }
    }

    /// Takes a just-spawned ssh in as starting. Gives it back if the app is exiting.
    fn start(&self, serial: u64, id: &str, child: Child) -> Result<(), Child> {
        let mut inner = self.inner.lock().unwrap();
        if inner.closing {
            return Err(child);
        }
        inner.starting.insert(serial, (id.to_string(), child));
        Ok(())
    }

    /// Whether a starting ssh still runs (and nobody stopped it).
    fn starting_alive(&self, serial: u64) -> bool {
        let mut inner = self.inner.lock().unwrap();
        inner
            .starting
            .get_mut(&serial)
            .is_some_and(|(_, c)| matches!(c.try_wait(), Ok(None)))
    }

    /// Stops the tunnel for `id` if it still listens on `port`, and nothing else.
    fn drop_if(&self, id: &str, port: u16) {
        let mut inner = self.inner.lock().unwrap();
        if !inner.map.get(id).is_some_and(|t| t.conn.port == port) {
            return;
        }
        // Removed first, so its watcher stays quiet: the UI that asked reconnects by itself.
        let t = inner.map.remove(id).unwrap();
        drop(inner);
        stop(t.child);
    }

    /// Stops the tunnel for `id` and any connect still starting one.
    fn remove(&self, id: &str) {
        let mut inner = self.inner.lock().unwrap();
        // Removed first, so its watcher stays quiet and the UI doesn't reconnect.
        let mut children: Vec<Child> = inner.map.remove(id).map(|t| t.child).into_iter().collect();
        let serials: Vec<u64> = inner
            .starting
            .iter()
            .filter(|(_, (i, _))| i == id)
            .map(|(s, _)| *s)
            .collect();
        for s in serials {
            children.extend(inner.starting.remove(&s).map(|(_, c)| c));
        }
        let fwd: Vec<_> = inner.forwards.keys().filter(|(i, _, _)| i == id).cloned().collect();
        for k in fwd {
            children.extend(inner.forwards.remove(&k).map(|f| f.child));
        }
        drop(inner);
        children.into_iter().for_each(stop);
    }

    /// Stops the try with this token, whether its connect has started yet or not (see Tries).
    fn cancel_try(&self, token: &str) {
        self.inner.lock().unwrap().tries.cancel(token);
    }

    /// Whether the connect with this token (if any) still may open its tunnel.
    fn wanted(&self, token: Option<&str>) -> bool {
        self.inner.lock().unwrap().tries.may_go_on(token)
    }

    fn cached_info(&self, id: &str) -> Option<(String, String)> {
        self.inner.lock().unwrap().info_cache.get(id).cloned()
    }

    fn cache_info(&self, id: &str, home: String, token: String) {
        self.inner
            .lock()
            .unwrap()
            .info_cache
            .insert(id.to_string(), (home, token));
    }

    fn invalidate_info(&self, id: &str) {
        self.inner.lock().unwrap().info_cache.remove(id);
    }

    fn is_closing(&self) -> bool {
        self.inner.lock().unwrap().closing
    }
}

fn stop(mut child: Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn live(map: &mut HashMap<String, Tunnel>, id: &str) -> Option<Conn> {
    let t = map.get_mut(id)?;
    // SSH can outlive a blimpd restart. Omit the old version so the app asks /health again.
    matches!(t.child.try_wait(), Ok(None)).then(|| Conn {
        version: None,
        ..t.conn.clone()
    })
}

/// `attempt`: Add server's token for one try (see Tries); a server's link passes none.
#[tauri::command]
pub async fn connect(
    app: AppHandle,
    host: String,
    user: Option<String>,
    port: Option<u16>,
    attempt: Option<String>,
) -> Result<Conn, String> {
    let target = Target::new(host, user, port)?;
    // ssh and the health wait take seconds; keep them off the UI thread.
    tauri::async_runtime::spawn_blocking(move || {
        let tunnels = app.state::<Tunnels>();
        let Some(token) = attempt else {
            return open(&app, &target, None);
        };
        if !tunnels.inner.lock().unwrap().tries.begin(&token) {
            return Err(cancelled(&target));
        }
        let conn = open(&app, &target, Some(&token));
        tunnels.inner.lock().unwrap().tries.end(&token);
        conn
    })
    .await
    .map_err(|e| e.to_string())?
}

/// With `attempt`, stops only that try of Add server's (even one whose connect hasn't reached
/// Rust yet) and leaves `id`'s tunnel alone; without, stops `id`'s tunnel and its connects.
#[tauri::command]
pub fn disconnect(tunnels: State<'_, Tunnels>, id: String, attempt: Option<String>) {
    match attempt {
        Some(token) => tunnels.cancel_try(&token),
        None => tunnels.remove(&id),
    }
}

fn cancelled(t: &Target) -> String {
    format!("Connecting to {} was cancelled.", t.host)
}

/// The UI found the tunnel on `port` dead (no /health answer after the Mac woke or changed
/// networks), while ssh would run on for up to a minute and `connect` would keep handing it
/// back. Stops just that tunnel: if another window already replaced it, the new one stays, and
/// port forwards (their own ssh children) are left alone.
#[tauri::command]
pub fn drop_tunnel(tunnels: State<'_, Tunnels>, id: String, port: u16) {
    tunnels.drop_if(&id, port);
}

/// Open in Browser on a server's port (a browser tab at its localhost): forwards a free local port to `host:port` on the server
/// (host is 127.0.0.1 or ::1, nothing else) with one more ssh, or reuses the forward already
/// open. Resolves to the local port once it accepts connections.
#[tauri::command]
pub async fn forward_port(app: AppHandle, server: String, host: String, port: u16) -> Result<u16, String> {
    if host != "127.0.0.1" && host != "::1" {
        return Err("Only the server's own ports (127.0.0.1 or ::1) can be opened.".into());
    }
    if port == 0 {
        return Err("No port.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let tunnels = app.state::<Tunnels>();
        let key = (server.clone(), host.clone(), port);
        let target = {
            let mut inner = tunnels.inner.lock().unwrap();
            if let Some(f) = inner.forwards.get_mut(&key) {
                if matches!(f.child.try_wait(), Ok(None)) {
                    f.users += 1;
                    return Ok(f.local);
                }
            }
            if let Some(f) = inner.forwards.remove(&key) {
                stop(f.child);
            }
            inner.map.get(&server).map(|t| t.target.clone()).ok_or("Not connected.")?
        };
        let local = free_port().map_err(|e| format!("Couldn't find a free local port: {e}"))?;
        let mut child = ssh()
            .args(target.forward_args(local, &host, port))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Couldn't run ssh: {e}"))?;
        let deadline = Instant::now() + HEALTH_TIMEOUT;
        let addr = SocketAddr::from(([127, 0, 0, 1], local));
        loop {
            if !matches!(child.try_wait(), Ok(None)) {
                return Err(format!("Couldn't open port {port} on {}.", target.host));
            }
            if TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok() {
                break;
            }
            if Instant::now() > deadline {
                stop(child);
                return Err(format!("Opening port {port} on {} took too long.", target.host));
            }
            thread::sleep(Duration::from_millis(100));
        }
        let mut inner = tunnels.inner.lock().unwrap();
        if inner.closing {
            drop(inner);
            stop(child);
            return Err("blimp is quitting.".into());
        }
        // Another tab opened the same port meanwhile: use that forward, drop this one.
        if let Some(f) = inner.forwards.get_mut(&key) {
            f.users += 1;
            let theirs = f.local;
            drop(inner);
            stop(child);
            return Ok(theirs);
        }
        inner.forwards.insert(key, Forward { local, child, users: 1 });
        Ok(local)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Update server: runs the latest release's install.sh on the server over ssh. Resolves to the
/// last lines it printed. The app's events socket then sees blimpd restart and reconnects.
#[tauri::command]
pub async fn update_server(app: AppHandle, server: String) -> Result<String, String> {
    // A debug build pointed at a test blimpd (BLIMP_REMOTE_DIR) must not reinstall the real one.
    if remote_dir().is_some() {
        return Err("Not in a test build.".into());
    }
    let target = app.state::<Tunnels>().inner.lock().unwrap().map.get(&server).map(|t| t.target.clone()).ok_or("Not connected.")?;
    tauri::async_runtime::spawn_blocking(move || run_install(&target, "Updating"))
        .await
        .map_err(|e| e.to_string())?
}

/// Install blimpd: the same install.sh as Update server, on a server with no tunnel yet (one
/// where blimpd isn't set up, from Add server or Manage servers). It takes nothing but the
/// server, checked the way connect checks it. That can be any host ssh reaches, so it asks
/// first in a native dialog, which script in the page can't click; "Cancelled." if not.
#[tauri::command]
pub async fn install_server(app: AppHandle, host: String, user: Option<String>, port: Option<u16>) -> Result<String, String> {
    // A debug build pointed at a test blimpd (BLIMP_REMOTE_DIR) must not install the real one.
    if remote_dir().is_some() {
        return Err("Not in a test build.".into());
    }
    let target = Target::new(host, user, port)?;
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogResult};
        // Install goes first. The plugin hands back the second label for every answer that isn't a
        // click on the first button: Esc, a close box, and also a dialog that couldn't show or was
        // aborted (rfd's Cancel). So only a real click on Install, or Return, installs.
        let buttons = MessageDialogButtons::OkCancelCustom("Install".into(), "Cancel".into());
        // Blocks this thread until answered; the dialog itself runs on the main thread.
        let answer = app
            .dialog()
            .message(install_question(&target))
            .title("Install blimpd")
            .buttons(buttons)
            .blocking_show_with_result();
        if answer != MessageDialogResult::Custom("Install".into()) {
            return Err("Cancelled.".into());
        }
        run_install(&target, "Installing")
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The install dialog's text. It names the server as ssh will reach it (user, host and port,
/// those given), since that's the machine the script runs on.
fn install_question(target: &Target) -> String {
    format!("Install blimpd on {}? This runs the latest blimp release's install script there over SSH.", target.id())
}

/// Runs the release's install.sh on the server over ssh; resolves to the last lines it printed.
fn run_install(target: &Target, doing: &str) -> Result<String, String> {
    let out = ssh()
        .args(target.update_args())
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Couldn't run ssh: {e}"))?;
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let tail: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let tail = tail[tail.len().saturating_sub(4)..].join("\n");
    if out.status.success() {
        Ok(tail)
    } else {
        Err(with_detail(format!("{doing} blimpd on {} failed", target.host), &tail))
    }
}

/// Add server's suggestions: the host names in this Mac's ~/.ssh/config. Reads that one file
/// and hands back only names; no file, or one that can't be read, is no names.
#[tauri::command]
pub fn ssh_hosts() -> Vec<String> {
    let Some(home) = std::env::var_os("HOME") else {
        return Vec::new();
    };
    std::fs::read_to_string(std::path::Path::new(&home).join(".ssh").join("config"))
        .map(|text| config_hosts(&text))
        .unwrap_or_default()
}

/// A browser tab that opened it closed: the forward goes with the last one.
#[tauri::command]
pub fn unforward_port(tunnels: State<'_, Tunnels>, server: String, host: String, port: u16) {
    let mut inner = tunnels.inner.lock().unwrap();
    let key = (server, host, port);
    let last = inner.forwards.get_mut(&key).is_some_and(|f| {
        f.users = f.users.saturating_sub(1);
        f.users == 0
    });
    if last {
        let f = inner.forwards.remove(&key).unwrap();
        drop(inner);
        stop(f.child);
    }
}

enum OpenErr {
    /// Cancelled or app quitting: do not fall back or invalidate the cache.
    Stop(String),
    /// Tunnel failed or `/health` failed: a cached attempt may invalidate and fall back once.
    Retryable(String),
}

impl OpenErr {
    fn into_message(self) -> String {
        match self {
            OpenErr::Stop(m) | OpenErr::Retryable(m) => m,
        }
    }
}

fn fetch_info(t: &Target) -> Result<(String, String), String> {
    let out = ssh()
        .args(t.info_args())
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Couldn't run ssh: {e}"))?;
    let stderr = String::from_utf8_lossy(&out.stderr);
    match out.status.code() {
        Some(0) => {}
        // 255 is ssh's own failure; any other code came from the command on the server.
        Some(255) | None => {
            return Err(with_detail(
                format!("SSH to {} failed", t.host),
                last_line(&stderr),
            ))
        }
        _ => {
            return Err(with_detail(
                not_set_up(&t.host),
                last_line(&stderr),
            ))
        }
    }
    parse_info(&String::from_utf8_lossy(&out.stdout)).ok_or_else(|| {
        format!(
            "{} didn't send back its home folder and blimp token.",
            t.host
        )
    })
}

/// Tries the cached `(home, token)` first to skip the info SSH handshake; if that attempt
/// fails for a retryable reason (not cancelled/quitting), invalidates the cache and falls
/// back once to fetching fresh info.
fn open_with_cache<T>(
    tunnels: &Tunnels,
    id: &str,
    mut try_open: impl FnMut(String, String) -> Result<T, OpenErr>,
    mut fetch: impl FnMut() -> Result<(String, String), String>,
    mut can_fallback: impl FnMut() -> Result<Option<T>, String>,
) -> Result<T, String> {
    if let Some((home, token)) = tunnels.cached_info(id) {
        match try_open(home, token) {
            Ok(conn) => return Ok(conn),
            Err(OpenErr::Stop(e)) => return Err(e),
            Err(OpenErr::Retryable(_)) => {
                tunnels.invalidate_info(id);
                if let Some(conn) = can_fallback()? {
                    return Ok(conn);
                }
            }
        }
    }
    let (home, token) = fetch()?;
    if let Some(conn) = can_fallback()? {
        return Ok(conn);
    }
    tunnels.cache_info(id, home.clone(), token.clone());
    try_open(home, token).map_err(OpenErr::into_message)
}

/// `attempt`: the try's token, checked before the tunnel is spawned, while it waits for /health
/// and before it goes into the map, so a cancelled try leaves no tunnel and no ssh behind.
fn open(app: &AppHandle, t: &Target, attempt: Option<&str>) -> Result<Conn, String> {
    let tunnels = app.state::<Tunnels>();
    let id = t.id();
    if let Some(conn) = live(&mut tunnels.inner.lock().unwrap().map, &id) {
        return Ok(conn);
    }
    open_with_cache(
        &tunnels,
        &id,
        |home, token| open_with_info(app, t, &id, home, token, attempt),
        || fetch_info(t),
        || {
            if tunnels.is_closing() {
                return Err("blimp is quitting.".into());
            }
            if !tunnels.wanted(attempt) {
                return Err(cancelled(t));
            }
            Ok(live(&mut tunnels.inner.lock().unwrap().map, &id))
        },
    )
}

fn open_with_info(
    app: &AppHandle,
    t: &Target,
    id: &str,
    home: String,
    token: String,
    attempt: Option<&str>,
) -> Result<Conn, OpenErr> {
    let tunnels = app.state::<Tunnels>();
    // The info step isn't registered anywhere, so a cancel during it is only seen here.
    if !tunnels.wanted(attempt) {
        return Err(OpenErr::Stop(cancelled(t)));
    }
    let port = free_port()
        .map_err(|e| OpenErr::Stop(format!("Couldn't find a free local port: {e}")))?;
    // ssh's stdin stays in `child` (never written) until the tunnel is stopped: see TUNNEL_CMD.
    let mut child = ssh()
        .args(t.tunnel_args(port, &home))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| OpenErr::Stop(format!("Couldn't run ssh: {e}")))?;
    let stderr = child.stderr.take().unwrap();
    let serial = tunnels.next_serial.fetch_add(1, Ordering::Relaxed);
    if let Err(child) = tunnels.start(serial, id, child) {
        stop(child);
        return Err(OpenErr::Stop("blimp is quitting.".into()));
    }
    let ended = Arc::new(AtomicBool::new(false));
    let last = Arc::new(Mutex::new(String::new()));
    let watcher = watch(
        app.clone(),
        id.to_string(),
        serial,
        stderr,
        ended.clone(),
        last.clone(),
    );

    // A cancelled try stops waiting at the next poll.
    let healthy = wait_healthy(
        || tunnels.starting_alive(serial) && tunnels.wanted(attempt),
        port,
        &token,
        &t.host,
    );

    let mut inner = tunnels.inner.lock().unwrap();
    // disconnect or close_all already stopped it: nobody wants this tunnel any more.
    let Some((_, child)) = inner.starting.remove(&serial) else {
        return Err(OpenErr::Stop(cancelled(t)));
    };
    if inner.closing {
        drop(inner);
        stop(child);
        return Err(OpenErr::Stop("blimp is quitting.".into()));
    }
    // Under the same lock as the insert below, so a cancel either lands before this (and the
    // tunnel goes) or after the connect is over.
    if !inner.tries.may_go_on(attempt) {
        drop(inner);
        stop(child);
        return Err(OpenErr::Stop(cancelled(t)));
    }
    let health_info = match healthy {
        Ok(info) => info,
        Err(msg) => {
            drop(inner);
            stop(child);
            return Err(OpenErr::Retryable(with_detail(
                msg,
                &stderr_after_stop(&watcher, &last),
            )));
        }
    };
    // The watcher sets `ended` under this lock, so it either saw nothing to report yet
    // (and we notice here) or will find this tunnel in the map and report it.
    if ended.load(Ordering::SeqCst) {
        drop(inner);
        stop(child);
        return Err(OpenErr::Retryable(with_detail(
            format!("SSH tunnel to {} closed right away", t.host),
            &stderr_after_stop(&watcher, &last),
        )));
    }
    // Two connects for the same server can race; keep the one that finished first.
    if let Some(theirs) = live(&mut inner.map, id) {
        drop(inner);
        stop(child);
        return Ok(theirs);
    }
    let conn = Conn {
        id: id.to_string(),
        port,
        token,
        home: health_info.home.unwrap_or(home),
        version: health_info.version,
    };
    inner.map.insert(
        id.to_string(),
        Tunnel {
            serial,
            child,
            conn: conn.clone(),
            target: t.clone(),
        },
    );
    Ok(conn)
}

/// Drains ssh's stderr (so a full pipe never stalls it) and, when ssh exits, tells the UI
/// with `tunnel-closed`, unless the tunnel was already removed on purpose. Keeps the last
/// stderr line in `last`, for error messages.
fn watch(
    app: AppHandle,
    id: String,
    serial: u64,
    stderr: ChildStderr,
    ended: Arc<AtomicBool>,
    last: Arc<Mutex<String>>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        drain(stderr, &last);
        let tunnels = app.state::<Tunnels>();
        let mut inner = tunnels.inner.lock().unwrap();
        ended.store(true, Ordering::SeqCst);
        if inner.map.get(&id).is_some_and(|t| t.serial == serial) {
            let t = inner.map.remove(&id).unwrap();
            drop(inner);
            stop(t.child);
            let _ = app.emit("tunnel-closed", Closed { id });
        }
    })
}

/// Reads stderr to its end, keeping the last non-empty line.
fn drain(stderr: impl Read, last: &Mutex<String>) {
    for line in BufReader::new(stderr).split(b'\n').map_while(Result::ok) {
        let line = String::from_utf8_lossy(&line).trim().to_string();
        if !line.is_empty() {
            *last.lock().unwrap() = line;
        }
    }
}

/// ssh's last stderr line, once ssh has been stopped. Its stderr normally closes right
/// then, but a ProxyCommand helper that inherited it and outlives ssh keeps it open, so
/// wait at most a second for the reader and then take what it has.
fn stderr_after_stop<T>(reader: &JoinHandle<T>, last: &Mutex<String>) -> String {
    let deadline = Instant::now() + STDERR_WAIT;
    while !reader.is_finished() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    last.lock().unwrap().clone()
}

/// Asks the OS for a free port. If something takes it before ssh binds it,
/// ExitOnForwardFailure makes ssh fail instead of running without the tunnel.
fn free_port() -> io::Result<u16> {
    Ok(TcpListener::bind("127.0.0.1:0")?.local_addr()?.port())
}

const HEALTH_POLL_DELAYS_MS: &[u64] = &[25, 50, 100, 200];
const MAX_HEALTH_BYTES: usize = 16 * 1024;

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct HealthInfo {
    home: Option<String>,
    version: Option<String>,
}

fn health_poll_delay(attempt: usize) -> Duration {
    let ms = HEALTH_POLL_DELAYS_MS[attempt.min(HEALTH_POLL_DELAYS_MS.len() - 1)];
    Duration::from_millis(ms)
}

/// Polls GET /health through the tunnel until blimpd answers, ssh exits, or 10 s pass.
fn wait_healthy(
    mut ssh_alive: impl FnMut() -> bool,
    port: u16,
    token: &str,
    host: &str,
) -> Result<HealthInfo, String> {
    let deadline = Instant::now() + HEALTH_TIMEOUT;
    let mut attempt = 0usize;
    loop {
        if !ssh_alive() {
            return Err(format!("SSH tunnel to {host} failed"));
        }
        match health(port, token) {
            Ok((200, info)) => return Ok(info),
            Ok((401, _)) => return Err(format!("blimpd on {host} didn't accept the token")),
            Ok((code, _)) => {
                return Err(format!(
                    "blimpd on {host} answered /health with HTTP {code}"
                ))
            }
            // Not listening yet, or ssh couldn't reach the socket (blimpd not running).
            Err(_) => {
                let now = Instant::now();
                if now >= deadline {
                    return Err(format!("blimpd on {host} didn't answer within 10 seconds"));
                }
                let delay = health_poll_delay(attempt).min(deadline - now);
                attempt = attempt.saturating_add(1);
                thread::sleep(delay);
            }
        }
    }
}

fn parse_content_length(headers: &[u8]) -> Option<usize> {
    let text = std::str::from_utf8(headers).ok()?;
    for line in text.lines().skip(1) {
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                return val.trim().parse().ok();
            }
        }
    }
    None
}

fn is_chunked(headers: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(headers) else {
        return false;
    };
    text.lines().skip(1).any(|line| {
        line.split_once(':').is_some_and(|(name, val)| {
            name.trim().eq_ignore_ascii_case("transfer-encoding")
                && val.to_ascii_lowercase().contains("chunked")
        })
    })
}

fn decode_chunked(mut data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let crlf = data.windows(2).position(|w| w == b"\r\n")?;
        let size_str = std::str::from_utf8(&data[..crlf])
            .ok()?
            .split(';')
            .next()?
            .trim();
        let size = usize::from_str_radix(size_str, 16).ok()?;
        data = &data[crlf + 2..];
        if size == 0 {
            return Some(out);
        }
        if data.len() < size + 2 {
            return None;
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size + 2..];
    }
}

fn parse_health_body(body: &[u8]) -> HealthInfo {
    #[derive(Deserialize)]
    struct Raw {
        home: Option<String>,
        version: Option<String>,
    }
    let Ok(raw) = serde_json::from_slice::<Raw>(body) else {
        return HealthInfo::default();
    };
    HealthInfo {
        home: raw.home.filter(|s| !s.is_empty()),
        version: raw.version.filter(|s| !s.is_empty()),
    }
}

fn parse_health_response(buf: &[u8]) -> io::Result<(u16, HealthInfo)> {
    let (head_bytes, body_bytes) = match buf.windows(4).position(|w| w == b"\r\n\r\n") {
        Some(pos) => (&buf[..pos], &buf[pos + 4..]),
        None => (buf, &[][..]),
    };
    let code: u16 = String::from_utf8_lossy(head_bytes)
        .split_whitespace()
        .nth(1)
        .and_then(|c| c.parse().ok())
        .ok_or_else(|| io::Error::other("no HTTP status line"))?;
    if code != 200 {
        return Ok((code, HealthInfo::default()));
    }
    let info = if is_chunked(head_bytes) {
        decode_chunked(body_bytes)
            .as_deref()
            .map(parse_health_body)
            .unwrap_or_default()
    } else if let Some(len) = parse_content_length(head_bytes) {
        parse_health_body(&body_bytes[..body_bytes.len().min(len)])
    } else {
        parse_health_body(body_bytes)
    };
    Ok((code, info))
}

/// One plain HTTP request; returns the status code and parsed `/health` fields (when 200).
fn health(port: u16, token: &str) -> io::Result<(u16, HealthInfo)> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(1))?;
    s.set_read_timeout(Some(Duration::from_secs(1)))?;
    write!(
        s,
        "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    )?;
    let mut buf = Vec::new();
    let mut tmp = [0u8; 1024];
    let mut header_end = None;
    let mut content_len = None;
    let mut chunked = false;
    loop {
        let n = match s.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) if header_end.is_some() => break,
            Err(e) => return Err(e),
        };
        let space = MAX_HEALTH_BYTES.saturating_sub(buf.len());
        buf.extend_from_slice(&tmp[..n.min(space)]);
        if header_end.is_none() {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                header_end = Some(pos + 4);
                content_len = parse_content_length(&buf[..pos]);
                chunked = is_chunked(&buf[..pos]);
            }
        }
        if let Some(end) = header_end {
            if let Some(len) = content_len {
                if buf.len() >= end.saturating_add(len) {
                    break;
                }
            } else if chunked && decode_chunked(&buf[end..]).is_some() {
                break;
            }
        }
        if buf.len() >= MAX_HEALTH_BYTES {
            break;
        }
    }
    parse_health_response(&buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(host: &str, user: Option<&str>, port: Option<u16>) -> Target {
        Target::new(host.into(), user.map(String::from), port).unwrap()
    }

    #[test]
    fn id_leaves_out_what_was_not_given() {
        assert_eq!(target("claude1", None, None).id(), "claude1");
        assert_eq!(target("claude1", Some("max"), None).id(), "max@claude1");
        assert_eq!(target("claude1", None, Some(2222)).id(), "claude1:2222");
        assert_eq!(
            target("claude1", Some("max"), Some(2222)).id(),
            "max@claude1:2222"
        );
        // A blank user field is the same server as no user.
        assert_eq!(target(" claude1 ", Some("  "), None).id(), "claude1");
    }

    #[test]
    fn install_question_names_user_host_and_port() {
        assert!(install_question(&target("box", Some("max"), Some(2222)))
            .starts_with("Install blimpd on max@box:2222? "));
        assert!(install_question(&target("box", None, None)).starts_with("Install blimpd on box? "));
    }

    #[test]
    fn refuses_hosts_ssh_would_read_as_options() {
        assert!(Target::new("-oProxyCommand=touch /tmp/x".into(), None, None).is_err());
        assert!(Target::new("claude1".into(), Some("-lroot".into()), None).is_err());
        assert!(Target::new("clau de1".into(), None, None).is_err());
        assert!(Target::new("claude1".into(), Some("m ax".into()), None).is_err());
        assert!(Target::new("claude1\tx".into(), None, None).is_err());
        assert!(Target::new("claude1".into(), Some("max\u{7}".into()), None).is_err());
        assert!(Target::new("claude1\u{1b}[2J".into(), None, None).is_err());
        assert!(Target::new("".into(), None, None).is_err());
        assert!(Target::new("  ".into(), None, None).is_err());
        // Ordinary names, addresses and ~/.ssh/config aliases still work.
        assert!(Target::new("claude1.example.com".into(), Some("max-b".into()), None).is_ok());
        assert!(Target::new("::1".into(), None, Some(22)).is_ok());
        assert!(Target::new("100.64.0.1".into(), None, None).is_ok());
    }

    #[test]
    fn update_args() {
        let a = target("claude1", None, Some(2222)).update_args();
        assert_eq!(a[a.len() - 5..], ["-p", "2222", "--", "claude1", UPDATE_CMD]);
        assert_eq!(
            a[..8],
            ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]
        );
    }

    #[test]
    fn install_args_reach_only_the_server_given() {
        // install_server builds its target from host, user and port alone, as connect does.
        assert_eq!(
            target("claude1", Some("max"), Some(2222)).update_args(),
            [
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "ServerAliveCountMax=3",
                "-p",
                "2222",
                "--",
                "max@claude1",
                UPDATE_CMD
            ]
        );
        assert_eq!(
            target("claude1", None, None).update_args(),
            [
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "ServerAliveCountMax=3",
                "--",
                "claude1",
                UPDATE_CMD
            ]
        );
        assert!(Target::new("-oProxyCommand=sh".into(), None, None).is_err());
    }

    #[test]
    fn not_set_up_keeps_the_words_the_ui_knows() {
        // app/src/lib/hints.ts (isNotSetUp) looks for exactly this start.
        assert_eq!(not_set_up("claude1"), "blimpd isn't set up on claude1");
        assert_eq!(
            with_detail(not_set_up("claude1"), "cat: /home/max/.blimp/token: No such file or directory"),
            "blimpd isn't set up on claude1: cat: /home/max/.blimp/token: No such file or directory"
        );
    }

    #[test]
    fn config_hosts_are_plain_names_once() {
        let config = "\
# my servers
Host claude1 claude1.lan
  HostName 100.64.0.1
  User max
host lab
Host=box
Host = gpu # the big one
Host *.example.com !bastion lab test?
Host claude1
Match host other
  User x
HostName notahost
Hosts nothost
Host -oProxyCommand=sh \"quoted name\"
";
        assert_eq!(config_hosts(config), ["claude1", "claude1.lan", "lab", "box", "gpu"]);
        assert!(config_hosts("").is_empty());
        let many: String = (0..300).map(|i| format!("Host h{i}\n")).collect();
        let hosts = config_hosts(&many);
        assert_eq!(hosts.len(), 200);
        assert_eq!(hosts[199], "h199");
    }

    #[test]
    fn forward_args() {
        let a = target("claude1", Some("max"), Some(2222)).forward_args(5000, "::1", 3000);
        assert!(a.windows(2).any(|w| w == ["-L", "127.0.0.1:5000:[::1]:3000"]));
        assert_eq!(a[a.len() - 5..], ["-p", "2222", "--", "max@claude1", TUNNEL_CMD]);
        // Anything but ::1 is 127.0.0.1: never another host on the server's network.
        let b = target("claude1", None, None).forward_args(5000, "10.0.0.5", 3000);
        assert!(b.contains(&"127.0.0.1:5000:127.0.0.1:3000".to_string()));
    }

    #[test]
    fn info_args() {
        assert_eq!(
            target("claude1", None, None).info_args(),
            [
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "--",
                "claude1",
                INFO_CMD
            ]
        );
        assert_eq!(
            target("claude1", Some("max"), Some(2222)).info_args(),
            [
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-p",
                "2222",
                "--",
                "max@claude1",
                INFO_CMD
            ]
        );
        assert_eq!(
            INFO_CMD,
            r#"printf "%s\n" "$HOME"; cat "$HOME/.blimp/token""#
        );
    }

    #[test]
    fn tunnel_args() {
        let opts = [
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "-o",
            "ControlMaster=no",
            "-o",
            "ControlPath=none",
            "-L",
            "127.0.0.1:50123:/home/max/.blimp/blimpd.sock",
        ];
        let mut want = opts.to_vec();
        want.extend(["--", "claude1", "cat >/dev/null"]);
        assert_eq!(
            target("claude1", None, None).tunnel_args(50123, "/home/max"),
            want
        );

        let mut want = opts.to_vec();
        want.extend(["--", "max@claude1", "cat >/dev/null"]);
        assert_eq!(
            target("claude1", Some("max"), None).tunnel_args(50123, "/home/max"),
            want
        );

        let mut want = opts.to_vec();
        want.extend(["-p", "2222", "--", "claude1", "cat >/dev/null"]);
        assert_eq!(
            target("claude1", None, Some(2222)).tunnel_args(50123, "/home/max"),
            want
        );
    }

    #[test]
    fn ssh_path_adds_homebrew() {
        assert_eq!(
            ssh_path("/usr/bin:/bin:/usr/sbin:/sbin"),
            "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin"
        );
        // A Terminal PATH keeps its order; nothing is added twice.
        assert_eq!(
            ssh_path("/opt/homebrew/bin:/usr/bin:/usr/local/bin"),
            "/opt/homebrew/bin:/usr/bin:/usr/local/bin"
        );
        // An empty entry would mean the current folder.
        assert_eq!(ssh_path(""), "/opt/homebrew/bin:/usr/local/bin");
    }

    // Stand-ins for ssh children: long sleeps we can check on and kill.
    fn sleeper() -> (Child, u32) {
        let child = Command::new("sleep").arg("30").spawn().unwrap();
        let pid = child.id();
        (child, pid)
    }

    fn running(pid: u32) -> bool {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success()
    }

    #[test]
    fn close_all_stops_starting_tunnels_and_refuses_new_ones() {
        let tunnels = Tunnels::default();
        let (child, pid) = sleeper();
        assert!(tunnels.start(1, "claude1", child).is_ok());
        assert!(tunnels.starting_alive(1));

        tunnels.close_all();
        assert!(!running(pid));
        assert!(!tunnels.starting_alive(1));

        // A connect that spawns its ssh after exit began gets it back to stop.
        let (child, pid) = sleeper();
        let child = tunnels.start(2, "claude2", child).unwrap_err();
        stop(child);
        assert!(!running(pid));
    }

    #[test]
    fn disconnect_stops_a_starting_tunnel() {
        let tunnels = Tunnels::default();
        let (mine, mine_pid) = sleeper();
        let (other, other_pid) = sleeper();
        tunnels.start(1, "claude1", mine).unwrap();
        tunnels.start(2, "claude2", other).unwrap();

        tunnels.remove("claude1");
        assert!(!running(mine_pid));
        assert!(!tunnels.starting_alive(1));
        assert!(running(other_pid));

        tunnels.close_all();
        assert!(!running(other_pid));
    }

    fn live_tunnel(tunnels: &Tunnels, id: &str, port: u16) -> u32 {
        let (child, pid) = sleeper();
        let conn = Conn {
            id: id.into(),
            port,
            token: "t".into(),
            home: "/h".into(),
            version: None,
        };
        let target = Target::new(id.into(), None, None).unwrap();
        let tunnel = Tunnel {
            serial: 0,
            child,
            conn,
            target,
        };
        tunnels.inner.lock().unwrap().map.insert(id.into(), tunnel);
        pid
    }

    #[test]
    fn reusing_a_tunnel_leaves_the_server_version_to_a_fresh_health_check() {
        let tunnels = Tunnels::default();
        let pid = live_tunnel(&tunnels, "claude1", 4000);
        let reused = {
            let mut inner = tunnels.inner.lock().unwrap();
            inner.map.get_mut("claude1").unwrap().conn.version = Some("0.3.41".into());
            live(&mut inner.map, "claude1").unwrap()
        };
        assert!(running(pid));
        tunnels.close_all();
        assert_eq!(reused.port, 4000);
        assert_eq!(reused.version, None);
    }

    #[test]
    fn drop_tunnel_stops_only_the_tunnel_on_that_port() {
        let tunnels = Tunnels::default();
        let pid = live_tunnel(&tunnels, "claude1", 4000);
        let (fwd, fwd_pid) = sleeper();
        tunnels.inner.lock().unwrap().forwards.insert(
            ("claude1".into(), "127.0.0.1".into(), 3000),
            Forward {
                local: 5000,
                child: fwd,
                users: 1,
            },
        );

        // Another window already replaced the dead tunnel: the new one (another port) stays.
        tunnels.drop_if("claude1", 3999);
        assert!(running(pid));
        assert!(tunnels.endpoint("claude1").is_some());

        tunnels.drop_if("claude1", 4000);
        assert!(!running(pid));
        assert!(tunnels.endpoint("claude1").is_none());
        // Port forwards are separate ssh children; they keep running.
        assert!(running(fwd_pid));

        tunnels.close_all();
        assert!(!running(fwd_pid));
    }

    #[test]
    fn a_try_cancelled_before_its_connect_never_starts() {
        let mut tries = Tries::default();
        tries.cancel("a");
        assert!(!tries.begin("a"));
        assert!(!tries.may_go_on(Some("a")));
        // The cancel was used up by its connect.
        assert!(tries.early.is_empty());
    }

    #[test]
    fn a_try_cancelled_during_its_info_step_stops_before_the_tunnel() {
        let mut tries = Tries::default();
        assert!(tries.begin("a"));
        assert!(tries.may_go_on(Some("a")));
        tries.cancel("a");
        // Checked before the tunnel is spawned, while it waits for /health and before the map.
        assert!(!tries.may_go_on(Some("a")));
        tries.end("a");
        assert!(tries.running.is_empty() && tries.early.is_empty());
    }

    #[test]
    fn a_second_try_after_a_stop_is_its_own() {
        let mut tries = Tries::default();
        assert!(tries.begin("a"));
        tries.cancel("a");
        assert!(tries.begin("b"));
        assert!(!tries.may_go_on(Some("a")));
        assert!(tries.may_go_on(Some("b")));
        // The first try ending (with its error) changes nothing for the second.
        tries.end("a");
        assert!(tries.may_go_on(Some("b")));
    }

    #[test]
    fn a_connect_without_a_token_is_never_cancelled() {
        let mut tries = Tries::default();
        tries.cancel("a");
        assert!(tries.may_go_on(None));
    }

    #[test]
    fn early_cancels_are_capped() {
        let mut tries = Tries::default();
        for i in 0..100 {
            tries.cancel(&format!("t{i}"));
        }
        assert_eq!(tries.early.len(), MAX_EARLY_CANCELS);
        // The newest are kept; the oldest were forgotten.
        assert!(!tries.begin("t99"));
        assert!(tries.begin("t0"));
        // A token too long to be ours is refused, and its cancel is not kept.
        let long = "x".repeat(MAX_TRY_TOKEN + 1);
        assert!(!tries.begin(&long));
        tries.cancel(&long);
        assert!(!tries.early.contains(&long));
    }

    #[test]
    fn a_cancel_with_a_token_leaves_every_tunnel_alone() {
        let tunnels = Tunnels::default();
        // A server's tunnel (its link's, or a try's that is over), and one still starting.
        let pid = live_tunnel(&tunnels, "claude1", 4000);
        let (child, starting_pid) = sleeper();
        tunnels.start(1, "claude1", child).unwrap();
        tunnels.inner.lock().unwrap().tries.begin("b");

        // The try's tunnel was already up and its connect over: the cancel comes too late to stop it.
        tunnels.cancel_try("a");
        assert!(running(pid) && running(starting_pid));
        assert!(tunnels.endpoint("claude1").is_some());
        assert!(tunnels.wanted(Some("b")) && tunnels.wanted(None));
        assert!(!tunnels.wanted(Some("a")));

        tunnels.close_all();
    }

    #[test]
    fn error_detail_does_not_wait_for_a_helper_holding_stderr() {
        // Stands in for ssh whose ProxyCommand helper inherited its stderr: the helper
        // (a background sleep) keeps the pipe open after the shell, our "ssh", is stopped.
        let mut child = Command::new("sh")
            .args([
                "-c",
                "sleep 30 & echo $!; echo 'ssh: connect to host x: Connection refused' >&2; wait",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut helper = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut helper)
            .unwrap();
        let stderr = child.stderr.take().unwrap();
        let last = Arc::new(Mutex::new(String::new()));
        let reader = {
            let last = last.clone();
            thread::spawn(move || drain(stderr, &last))
        };
        // Let the reader see the line before ssh goes away, as it would in the app.
        let seen = Instant::now() + Duration::from_secs(5);
        while last.lock().unwrap().is_empty() && Instant::now() < seen {
            thread::sleep(Duration::from_millis(10));
        }

        stop(child);
        let started = Instant::now();
        let detail = stderr_after_stop(&reader, &last);
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(detail, "ssh: connect to host x: Connection refused");
        assert!(!reader.is_finished()); // the helper still holds stderr

        let helper: u32 = helper.trim().parse().unwrap();
        assert!(running(helper));
        Command::new("kill")
            .arg(helper.to_string())
            .status()
            .unwrap();
        reader.join().unwrap();
    }

    #[test]
    fn error_detail_after_ssh_closes_stderr() {
        let mut child = Command::new("sh")
            .args([
                "-c",
                "echo 'Banner' >&2; echo 'Permission denied (publickey).' >&2",
            ])
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stderr = child.stderr.take().unwrap();
        let last = Arc::new(Mutex::new(String::new()));
        let reader = {
            let last = last.clone();
            thread::spawn(move || drain(stderr, &last))
        };
        child.wait().unwrap();
        assert_eq!(
            stderr_after_stop(&reader, &last),
            "Permission denied (publickey)."
        );
    }

    #[test]
    fn parses_home_and_token() {
        let token = "0123456789abcdef".repeat(4);
        let want = Some(("/home/max".to_string(), token.clone()));
        assert_eq!(parse_info(&format!("/home/max\n{token}\n")), want);
        // cat prints no final newline if the file has none.
        assert_eq!(parse_info(&format!("/home/max\n{token}")), want);
        assert_eq!(parse_info(&format!("/home/max\r\n{token}\r\n")), want);
        // Text from shell startup files comes first.
        assert_eq!(
            parse_info(&format!("Welcome to claude1\n\n/home/max\n{token}\n")),
            want
        );
    }

    #[test]
    fn rejects_bad_info() {
        assert_eq!(parse_info(""), None);
        assert_eq!(parse_info("/home/max\n"), None); // token file empty
        assert_eq!(parse_info("/home/max\nnot-a-token\n"), None);
        assert_eq!(parse_info("home\nabcdef\n"), None);
    }

    #[test]
    fn error_detail_is_the_last_stderr_line() {
        let stderr = "Banner text\n\nmax@claude1: Permission denied (publickey).\n";
        assert_eq!(
            with_detail("SSH to claude1 failed".into(), last_line(stderr)),
            "SSH to claude1 failed: max@claude1: Permission denied (publickey)."
        );
        assert_eq!(
            with_detail("SSH to claude1 failed".into(), last_line("")),
            "SSH to claude1 failed."
        );
    }

    #[test]
    fn parses_health_json_and_handles_minimal_or_chunked_responses() {
        let full_body = r#"{"ok":true,"home":"/real/max","version":"0.3.35"}"#;
        let full = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            full_body.len(),
            full_body
        );
        assert_eq!(
            parse_health_response(full.as_bytes()).unwrap(),
            (
                200,
                HealthInfo {
                    home: Some("/real/max".into()),
                    version: Some("0.3.35".into()),
                }
            )
        );

        // Older/mock server returning only {"ok":true} stays compatible.
        let minimal = b"HTTP/1.1 200 OK\r\n\r\n{\"ok\":true}";
        assert_eq!(
            parse_health_response(minimal).unwrap(),
            (200, HealthInfo::default())
        );

        // Empty strings are treated as absent so Conn falls back to SSH $HOME.
        let empty_fields = b"HTTP/1.1 200 OK\r\n\r\n{\"home\":\"\",\"version\":\"\"}";
        assert_eq!(
            parse_health_response(empty_fields).unwrap(),
            (200, HealthInfo::default())
        );

        // Chunked Transfer-Encoding decodes cleanly.
        let chunk1 = b"{\"home\":\"/home/max\",";
        let chunk2 = b"\"version\":\"0.3.35\"}";
        let chunked_exact = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            chunk1.len(),
            std::str::from_utf8(chunk1).unwrap(),
            chunk2.len(),
            std::str::from_utf8(chunk2).unwrap()
        );
        assert_eq!(
            parse_health_response(chunked_exact.as_bytes()).unwrap(),
            (
                200,
                HealthInfo {
                    home: Some("/home/max".into()),
                    version: Some("0.3.35".into()),
                }
            )
        );

        assert_eq!(
            parse_health_response(b"HTTP/1.1 401 Unauthorized\r\n\r\n{\"error\":\"nope\"}").unwrap(),
            (401, HealthInfo::default())
        );
        assert!(parse_health_response(b"").is_err());
    }

    #[test]
    fn health_poll_delay_ramps_smoothly_and_caps_at_200ms() {
        assert_eq!(health_poll_delay(0), Duration::from_millis(25));
        assert_eq!(health_poll_delay(1), Duration::from_millis(50));
        assert_eq!(health_poll_delay(2), Duration::from_millis(100));
        assert_eq!(health_poll_delay(3), Duration::from_millis(200));
        assert_eq!(health_poll_delay(10), Duration::from_millis(200));
    }

    #[test]
    fn wait_healthy_returns_parsed_info_and_retries_fast() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            // First connection closes immediately (simulating ssh -L before socket is ready).
            let (first, _) = listener.accept().unwrap();
            drop(first);
            // Second connection answers with resolved home and version.
            let (mut second, _) = listener.accept().unwrap();
            let mut req = Vec::new();
            let mut chunk = [0u8; 256];
            while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = second.read(&mut chunk).unwrap();
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&chunk[..n]);
            }
            let req_str = String::from_utf8_lossy(&req);
            assert!(req_str.contains("Authorization: Bearer tok123"));
            let body = r#"{"home":"/real/home","version":"0.3.35"}"#;
            write!(
                second,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });

        let started = Instant::now();
        let info = wait_healthy(|| true, port, "tok123", "box").unwrap();
        assert_eq!(
            info,
            HealthInfo {
                home: Some("/real/home".into()),
                version: Some("0.3.35".into()),
            }
        );
        // First retry delay is 25ms, well under the old fixed 200ms sleep.
        assert!(started.elapsed() < Duration::from_millis(150));
        server.join().unwrap();
    }

    #[test]
    fn info_cache_skips_fetch_on_reconnect_and_falls_back_once_on_failure() {
        let tunnels = Tunnels::default();
        let mut fetches = 0;

        // First connect: cache miss -> fetches info and caches it.
        let got = open_with_cache(
            &tunnels,
            "claude1",
            |home, token| Ok((home, token)),
            || {
                fetches += 1;
                Ok(("/home/max".into(), "tok1".into()))
            },
            || Ok(None),
        )
        .unwrap();
        assert_eq!(got, ("/home/max".into(), "tok1".into()));
        assert_eq!(fetches, 1);
        assert_eq!(
            tunnels.cached_info("claude1"),
            Some(("/home/max".into(), "tok1".into()))
        );

        // Reconnect: cache hit -> skips fetch completely.
        let got = open_with_cache(
            &tunnels,
            "claude1",
            |home, token| Ok((home, token)),
            || {
                fetches += 1;
                Ok(("/home/max".into(), "unused".into()))
            },
            || Ok(None),
        )
        .unwrap();
        assert_eq!(got, ("/home/max".into(), "tok1".into()));
        assert_eq!(fetches, 1);

        // Cached token rotated: first attempt fails retryably -> invalidates cache and falls back once.
        let mut attempts = Vec::new();
        let got = open_with_cache(
            &tunnels,
            "claude1",
            |home, token| {
                attempts.push((home.clone(), token.clone()));
                if token == "tok1" {
                    Err(OpenErr::Retryable("401".into()))
                } else {
                    Ok((home, token))
                }
            },
            || {
                fetches += 1;
                Ok(("/home/max".into(), "tok2".into()))
            },
            || Ok(None),
        )
        .unwrap();
        assert_eq!(got, ("/home/max".into(), "tok2".into()));
        assert_eq!(fetches, 2);
        assert_eq!(
            attempts,
            vec![
                ("/home/max".into(), "tok1".into()),
                ("/home/max".into(), "tok2".into()),
            ]
        );
        assert_eq!(
            tunnels.cached_info("claude1"),
            Some(("/home/max".into(), "tok2".into()))
        );

        // Cancelled / quitting stop never falls back and keeps cache intact.
        let err = open_with_cache::<(String, String)>(
            &tunnels,
            "claude1",
            |_, _| Err(OpenErr::Stop("cancelled".into())),
            || {
                fetches += 1;
                Ok(("/home/max".into(), "tok3".into()))
            },
            || Ok(None),
        )
        .unwrap_err();
        assert_eq!(err, "cancelled");
        assert_eq!(fetches, 2);
        assert_eq!(
            tunnels.cached_info("claude1"),
            Some(("/home/max".into(), "tok2".into()))
        );

        // Retryable failure when fallback is cancelled invalidates cache and does not fetch.
        let err = open_with_cache::<(String, String)>(
            &tunnels,
            "claude1",
            |_, _| Err(OpenErr::Retryable("dead".into())),
            || {
                fetches += 1;
                Ok(("/home/max".into(), "tok3".into()))
            },
            || Err("blimp is quitting.".into()),
        )
        .unwrap_err();
        assert_eq!(err, "blimp is quitting.");
        assert_eq!(fetches, 2);
        assert_eq!(tunnels.cached_info("claude1"), None);
    }

    #[test]
    fn conn_serializes_version_only_when_present() {
        let with_v = serde_json::to_value(Conn {
            id: "box".into(),
            port: 1234,
            token: "t".into(),
            home: "/h".into(),
            version: Some("0.3.35".into()),
        })
        .unwrap();
        assert_eq!(with_v["version"], "0.3.35");

        let without_v = serde_json::to_value(Conn {
            id: "box".into(),
            port: 1234,
            token: "t".into(),
            home: "/h".into(),
            version: None,
        })
        .unwrap();
        assert!(without_v.get("version").is_none());
    }
}
