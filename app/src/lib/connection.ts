// How the UI reaches each blimpd.
// In the Mac app the Rust shell opens an SSH tunnel (invoke "connect") and keeps the server list
// in the store plugin. In a plain browser (development, e2e tests) the page URL carries
// ?blimpd=http://127.0.0.1:PORT&token=T instead, and the server list lives in localStorage.

import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Api, type BotPost, type BrowserTab, type ChannelsState, type Conn, type Port, type ScheduledJob, type Session, type Visual } from "./api";
import { withLocalSession } from "./sessionLocal";
import { EventsSocket } from "./events";

// name: what the app calls it (Manage servers); never part of the key.
export type Server = { host: string; user?: string; port?: number; name?: string };

export type Execution = Conn & { owner: string; workspace: string };
export const managed = import.meta.env?.MODE === "multiplayer";
export const addServerLabel = "Add server…";

export const inTauri = () => isTauri() && !globalThis.document?.body?.hasAttribute("data-hosted");

// user@host:port, leaving out what the user left blank. The same as the id the Rust shell gives
// the tunnel (Target::id in src-tauri/src/tunnel.rs), so it also names the tunnel to disconnect.
export const serverKey = (s: Server) => `${s.user ? s.user + "@" : ""}${s.host}${s.port ? ":" + s.port : ""}`;

const label = (s: Server) => s.name?.trim() || s.host;

// The name a person reads: the one they gave it, else its host. Two servers in `all` that would
// read the same (box and max@box) each show their key instead, so they can be told apart.
export function serverName(s: Server, all: Server[]): string {
  const l = label(s);
  return all.some((o) => serverKey(o) !== serverKey(s) && label(o) === l) ? serverKey(s) : l;
}

const LS_KEY = "blimp.servers";

function browserTarget(): { base: string; token: string } | null {
  const q = new URLSearchParams(location.search);
  const base = q.get("blimpd");
  return base ? { base, token: q.get("token") ?? "" } : null;
}

export async function loadServers(): Promise<Server[]> {
  if (inTauri()) {
    const { load } = await import("@tauri-apps/plugin-store");
    const store = await load(managed ? "personal-servers.json" : "servers.json");
    return (await store.get<Server[]>("servers")) ?? [];
  }
  try {
    const saved = JSON.parse(localStorage.getItem(LS_KEY) ?? "null");
    if (Array.isArray(saved) && saved.length) return saved;
  } catch {}
  // A browser can only reach the blimpd in its URL, so that one is the default server.
  return browserTarget() ? [{ host: "localhost" }] : [];
}

export async function saveServers(list: Server[]) {
  if (inTauri()) {
    const { load } = await import("@tauri-apps/plugin-store");
    const store = await load(managed ? "personal-servers.json" : "servers.json");
    await store.set("servers", list);
    await store.save();
    // Every window keeps the list; each loads it again (onServersChanged).
    const { emit } = await import("@tauri-apps/api/event");
    await emit("servers-changed");
    return;
  }
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(list));
  } catch {}
}

// Another window saved the server list. Only the Mac app has other windows.
export async function onServersChanged(fn: () => void): Promise<() => void> {
  if (!inTauri()) return () => {};
  return listen("servers-changed", () => fn());
}

// Add server's suggestions: the Host names in this Mac's ~/.ssh/config (none in a browser).
export const sshHosts = async (): Promise<string[]> => (inTauri() ? invoke<string[]>("ssh_hosts").catch(() => []) : []);

// Add server tries the server before saving it, the way its link will connect: the tunnel that
// opens is the one the link then gets back from connect. Each try has a random token of its own,
// and cancel stops the connect with that token only: Rust ends it with an error before it opens
// a tunnel, also when the cancel gets there before the connect does. A tunnel that was already
// up when the cancel came stays, as the server's (it ends at quit); a cancel never stops a
// tunnel by server id, which could be the next try's or a saved server's.
export function tryConnect(s: Server): { done: Promise<Conn>; cancel: () => void } {
  const attempt = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return {
    done: connectServer(s, attempt),
    cancel: () => void (inTauri() && invoke("disconnect", { id: serverKey(s), attempt }).catch(() => {})),
  };
}

async function connectServer(s: Server, attempt?: string): Promise<Conn> {
  let conn: Conn;
  if (inTauri()) {
    const r = await invoke<{ id: string; port: number; token: string; home?: string; version?: string }>("connect", {
      host: s.host,
      user: s.user,
      port: s.port,
      ...(attempt && { attempt }),
    });
    conn = { id: r.id, ...(managed && { privateSocket: true }), base: `http://127.0.0.1:${r.port}`, token: r.token, home: r.home ?? "" };
    if (r.home && r.version) return { ...conn, home: r.home, version: r.version };
  } else {
    const t = browserTarget();
    if (!t) throw new Error("A browser can't open SSH. Open blimp with ?blimpd=http://127.0.0.1:PORT&token=TOKEN.");
    conn = { id: serverKey(s), base: t.base, token: t.token, home: "" };
  }
  // Browser mode, or a connect reply without /health's resolved home and version: ask blimpd directly.
  const { home, version } = await new Api(conn).health();
  return { ...conn, home: home || conn.home, version };
}

// Retry after 1, 2, 5, 10 s, then every 10 s.
const BACKOFF = [1000, 2000, 5000, 10000];
export const backoff = (attempt: number) => BACKOFF[Math.min(attempt, BACKOFF.length - 1)];

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type LinkStatus = "connecting" | "connected" | "offline";

const links = new Set<ServerLink>();
let serial = 0;
let tunnelListener: Promise<unknown> | null = null;

// The Rust shell says when an ssh child exits; the link that used it reconnects.
function listenForTunnels() {
  if (tunnelListener || !inTauri()) return;
  tunnelListener = listen<{ id: string }>("tunnel-closed", (e) => {
    for (const l of links) if (l.conn?.id === e.payload.id) l.retry("The SSH tunnel closed.");
  });
}

// After the Mac sleeps or changes networks, ssh can run on for up to a minute on a connection
// that is gone (ServerAlive in tunnel.rs), and connect reuses it while it runs. So on wake or a
// network change, every link checks its tunnel at once (ServerLink.check).
// Timers stop during sleep, so a long gap between ticks means the Mac just woke.
const TICK_MS = 2000;
// Long enough for a tunnel that survived to answer once Wi-Fi has rejoined, still far under
// ssh's own minute.
const PROBE_MS = 8000;
let wakeWatch = false;

function watchForWake() {
  if (wakeWatch || typeof window === "undefined") return;
  wakeWatch = true;
  const checkAll = () => links.forEach((l) => void l.check());
  let last = Date.now();
  setInterval(() => {
    if (Date.now() - last > TICK_MS + 5000) checkAll();
    last = Date.now();
  }, TICK_MS);
  window.addEventListener("online", checkAll);
}

// One server: its tunnel, its events socket and its session list, kept alive with retries.
export class ServerLink {
  // A server removed and added again gets a new link with the same key; this tells them apart.
  readonly id = ++serial;
  // serverName among the saved servers; App keeps it current.
  name: string;
  status: LinkStatus = "connecting";
  error = "";
  needsProjectUpdate = false;
  projectResume = false;
  private rawSessions: Session[] | null = null;
  sessions: Session[] | null = null; // null until the first list arrives
  ports: Port[] = [];
  portsKnown = false; // the first port list has arrived
  browserTabs: BrowserTab[] = [];
  browserTabsKnown = false; // the first browser tab list has arrived
  newsUnseen = 0;
  // The assistant's switch, from the events socket's assistant message; null until it says (an older blimpd never
  // does, and Settings then shows no switch for it).
  assistantOn: boolean | null = null;
  channels: ChannelsState | null = null;
  schedules: ScheduledJob[] | null = null;
  runningScheduleIds: string[] = [];
  botPosts: BotPost[] | null = null;
  conn: Conn | Execution | null = null;
  api: Api | null = null;
  private events: EventsSocket | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private checking = false;
  private watching = new Map<number, string[]>();
  private fsListeners = new Set<(paths: string[]) => void>();
  private visualListeners = new Set<(v: Visual) => void>();

  constructor(
    public server: Server,
    private onChange: (link: ServerLink) => void,
    private execution?: Execution,
  ) {
    this.name = serverName(server, [server]);
  }

  get key() {
    return serverKey(this.server);
  }

  get home() {
    return this.conn?.home ?? "";
  }

  // blimpd's version on this server, once connected.
  get version() {
    return this.conn?.version ?? "";
  }

  refreshLocalSessions() {
    if (!this.rawSessions) return;
    this.sessions = this.rawSessions.map((s) => withLocalSession(this.key, s));
    this.onChange(this);
  }

  private localChanged = (e: StorageEvent) => {
    if (e.key?.startsWith("blimp.title.") || e.key?.startsWith("blimp.unread.")) this.refreshLocalSessions();
  };

  start() {
    links.add(this);
    if (!this.execution) listenForTunnels();
    watchForWake();
    if (typeof window !== "undefined") window.addEventListener("storage", this.localChanged);
    void this.open();
  }

  private async open() {
    this.timer = undefined;
    this.browserTabsKnown = false;
    this.set("connecting");
    try {
      const conn = this.execution ?? await connectServer(this.server);
      if (this.execution) {
        const identity = await new Api(conn).health();
        if (identity.owner !== this.execution.owner || identity.workspace !== this.execution.workspace || identity.home !== conn.home)
          throw new Error("Private connection does not match this workspace and account.");
        this.needsProjectUpdate = identity.projectProtocol !== 2 || typeof identity.providerChanged !== "boolean";
        this.projectResume = !!identity.projectResume;
        conn.version = identity.version;
      }
      // stop() may have run before the Rust side knew about this connect; close what it opened.
      if (this.stopped) return this.disconnect();
      this.conn = conn;
      this.api = new Api(conn);
      // A retry can start another open while one is still connecting; keep one socket.
      this.events?.close();
      this.events = new EventsSocket(this.api, {
        onSessions: (s) => {
          this.rawSessions = s;
          this.sessions = s.map((item) => withLocalSession(this.key, item));
          this.attempt = 0;
          this.error = "";
          this.set("connected");
        },
        onPorts: (p) => {
          this.ports = p;
          this.portsKnown = true;
          this.onChange(this);
        },
        onBrowser: (tabs) => {
          this.browserTabs = tabs;
          this.browserTabsKnown = true;
          this.onChange(this);
        },
        onNews: (unseen) => {
          this.newsUnseen = unseen;
          this.onChange(this);
        },
        onAssistant: (on) => {
          this.assistantOn = on;
          this.onChange(this);
        },
        onChannels: (state) => {
          this.channels = state;
          this.onChange(this);
        },
        onSchedules: (snap) => {
          this.schedules = snap.schedules;
          this.runningScheduleIds = snap.runningIds;
          this.onChange(this);
        },
        onBotPosts: (posts) => {
          this.botPosts = posts;
          this.onChange(this);
        },
        onFs: (paths) => this.fsListeners.forEach((f) => f(paths)),
        onVisual: (v) => this.visualListeners.forEach((f) => f(v)),
        onClose: () => this.retry("Lost the connection to blimpd."),
      });
      this.events.watch(this.watched());
    } catch (e) {
      this.retry(errorText(e));
    }
  }

  retry(error: string) {
    if (this.stopped || this.timer) return;
    this.events?.close();
    this.events = null;
    this.error = error;
    this.set("offline");
    this.timer = setTimeout(() => void this.open(), backoff(this.attempt++));
  }

  retryNow() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.attempt = 0;
    this.events?.close();
    this.events = null;
    void this.open();
  }

  // The Mac woke or its network changed. A link whose tunnel blimpd doesn't answer through in
  // time gets a new tunnel; an offline one also stops waiting out its backoff. One still
  // connecting, or already checking (a wake and an "online" can come together), is left alone.
  async check() {
    if (this.stopped || this.checking || this.status === "connecting") return;
    // Offline now: the "online" event checks again once the network is back.
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const { api, conn } = this;
    if (!api || !conn) {
      if (this.status === "offline") this.retryNow();
      return;
    }
    this.checking = true;
    try {
      const alive = await Promise.race([
        api.health().then(() => true, () => false),
        new Promise<boolean>((r) => setTimeout(() => r(false), PROBE_MS)),
      ]);
      // Something else reconnected the link meanwhile.
      const moved = () => this.stopped || this.api !== api || (this.status as LinkStatus) === "connecting";
      if (moved()) return;
      if (alive) {
        if (this.status === "offline") this.retryNow();
        return;
      }
      // Stop the dead ssh first, or connect would hand back the same tunnel. Only the one this
      // link used: another window may already have replaced it, and that one stays.
      if (!this.execution && inTauri()) await invoke("drop_tunnel", { id: conn.id, port: Number(new URL(conn.base).port) }).catch(() => {});
      if (moved()) return;
      this.retryNow();
    } finally {
      this.checking = false;
    }
  }

  // Settings' Assistant switch: PUT /assistant, shown at once (blimpd's events message says the same within a second).
  async setAssistant(on: boolean) {
    if (!this.api) throw new Error("Not connected.");
    await this.api.setAssistant(on);
    this.assistantOn = on;
    this.onChange(this);
  }

  // Also during a connect: disconnect cancels a tunnel that is still starting.
  stop() {
    if (typeof window !== "undefined") window.removeEventListener("storage", this.localChanged);
    this.stopped = true;
    clearTimeout(this.timer);
    this.events?.close();
    links.delete(this);
    this.disconnect();
  }

  private disconnect() {
    if (!this.execution && inTauri()) invoke("disconnect", { id: this.key }).catch(() => {});
  }

  // Each workbench's watch set (expanded folders + open files), by workbench; blimpd watches them
  // all, since every tab on this server shares the one events socket. Kept here so it survives
  // reconnects. An empty list removes the workbench's set.
  watch(owner: number, paths: string[]) {
    if (paths.length) this.watching.set(owner, paths);
    else this.watching.delete(owner);
    this.events?.watch(this.watched());
  }

  private watched() {
    return [...new Set([...this.watching.values()].flat())];
  }

  onFs(fn: (paths: string[]) => void) {
    this.fsListeners.add(fn);
    return () => void this.fsListeners.delete(fn);
  }

  // A page a session showed: each workbench opens it if it's its folder's (Workbench, lib/visuals.ts).
  onVisual(fn: (v: Visual) => void) {
    this.visualListeners.add(fn);
    return () => void this.visualListeners.delete(fn);
  }

  // A page opened from this window (a visual's card in the chat): its folder's workbench opens it as if shown now.
  openVisual(v: Visual) {
    this.visualListeners.forEach((f) => f(v));
  }

  private set(status: LinkStatus) {
    this.status = status;
    this.onChange(this);
  }
}
