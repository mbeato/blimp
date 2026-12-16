import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { WorkspaceRail } from "./components/WorkspaceRail";
import { WorkspaceCenter } from "./components/WorkspaceCenter";
import { ChannelSidebar } from "./components/ChannelSidebar";
import { noActions } from "./components/TerminalPane";
import type { Conn, Session } from "./lib/api";
import { ServerLink, errorText } from "./lib/connection";
import { channelsForWorkspace, sessionPinned, workspaceSessions } from "./lib/channels";
import { homeTab, type ThreadRef } from "./lib/tabs";
import { MultiplayerContext, personTag, type Multiplayer, type Person, type Room, type Thread } from "./lib/multiplayer";
import { loadDevice, saveDevice } from "../../collaboration/web/device.js";
import "./styles/multiplayer.css";

const Everyday = lazy(() => import("./App").then(({ App }) => ({ default: App })));
const origin = location.protocol === "tauri:" ? "http://127.0.0.1:17428" : location.origin;
const browser = !isTauri() && location.pathname === "/app";
type BrowserAccess = { state: "ready" | "login" | "unavailable"; code?: string; url?: string };
type Device = { origin: string; token: string };
type Space = { id: string; name: string; role: "owner" | "member" };
type Account = { user: Person; workspaces: Space[]; device: { id: string } };
type Execution = Conn & { workspace: string; owner: string; dir: string };

async function request<T>(token: string, path: string, body?: object | "DELETE"): Promise<T> {
  const res = await fetch(origin + path, {
    method: body === "DELETE" ? "DELETE" : body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    body: body && body !== "DELETE" ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || "Unable to connect");
  return json;
}

export function MultiplayerApp() {
  const [profile, setProfile] = useState<{ account: Account; token: string; execution?: Execution }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [loading, setLoading] = useState(true);
  const [invite, setInvite] = useState(false);
  async function connect(device?: Device) {
    setBusy(true);
    try {
      const saved = device ?? await loadDevice();
      if (!saved || saved.origin !== origin) return;
      const account = await request<Account>(saved.token, "/me");
      if (device) await saveDevice(device);
      const provisioned = isTauri()
        ? await invoke<string | null>("read_execution", { owner: account.user.id }).catch(() => null) : null;
      const [owner, workspace, bearer, home, port] = provisioned?.trim().split("\n") ?? [];
      const execution = owner === account.user.id && /^[a-f0-9]{64}$/.test(bearer) &&
        /^\/var\/lib\/[a-z0-9-]+\/blimp-dev$/.test(home) && /^\d+$/.test(port) && +port > 1024 && +port <= 65535 ? {
        owner, workspace, home, id: "urby-" + owner, base: "http://127.0.0.1:" + port,
        token: bearer, dir: home + "/work", privateSocket: true,
      } : undefined;
      setProfile({ account, token: saved.token, execution });
      setError("");
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); setLoading(false); }
  }
  useEffect(() => { void connect(); }, []);
  if (loading) return null;
  // Only the explicitly opened pilot window and browser enter the shared workspace.
  // Membership never changes the audience of an everyday channel.
  if (profile && isTauri() && getCurrentWindow().label !== "pilot") {
    const { account, execution } = profile;
    if (execution && account.workspaces.some(w => w.id === execution.workspace)) {
      return <Suspense fallback={null}><Everyday key={account.device.id} execution={execution} /></Suspense>;
    }
    return <div className="mp-screen"><div className="mp-card">
      <p>This account has no matching private connection. Check provisioning or workspace access.</p>
      <button onClick={() => void connect()}>Retry</button>
      {error && <p role="alert">{error}</p>}
      <button onClick={() => void invoke("open_collaboration").catch(e => setError(errorText(e)))}>Open shared workspace…</button>
    </div></div>;
  }
  if (profile) return <Workspaces key={profile.account.device.id} {...profile}
    joined={workspaces => setProfile({ ...profile, account: { ...profile.account, workspaces } })} refresh={() => void connect()} logout={() => {
    setProfile(undefined);
    void saveDevice(null).catch(e => setError(errorText(e)));
  }}/>;
  return <div className="mp-screen"><form className="mp-card" onSubmit={async e => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const code = String(data.get("code")).trim();
    setBusy(true);
    try {
      const { token } = invite
        ? await request<Device>("", "/invites/redeem", { invite: code, name: data.get("name") })
        : await request<Device>("", "/devices/redeem", { code });
      await connect({ origin, token });
    } catch (e) { setError(errorText(e)); setBusy(false); }
  }}>
    <h2>Blimp Dev</h2>
    <p>{invite ? "New here? Enter your display name and a workspace invitation from this server." :
      "Sign in on another device with a device code for your existing account. New here? Use a workspace invitation."}</p>
    {invite && <input name="name" placeholder="Display name" required/>}
    <input key={String(invite)} name="code" placeholder={invite ? "Invitation" : "Device code"} required autoComplete="off"/>
    <button disabled={busy}>{busy ? "Connecting…" : invite ? "Join workspace" : "Sign in"}</button>
    <button type="button" onClick={() => { setError(""); setInvite(!invite); }}>{invite ? "Sign in on another device" : "Use an invitation"}</button>
    {error && <><p role="alert">{error}</p><button type="button" onClick={() => void connect()}>Retry saved device</button></>}
  </form></div>;
}

function Workspaces({ account, token, execution, joined, refresh, logout }: {
  joined: (workspaces: Space[]) => void;
  account: Account; token: string; execution?: Execution; refresh: () => void; logout: () => void;
}) {
  const [active, setActive] = useState(account.workspaces[0]?.id);
  const space = account.workspaces.find(w => w.id === active) ?? account.workspaces[0];
  const [joining, setJoining] = useState(false);
  const [pending, setPending] = useState(false);
  const [joinError, setJoinError] = useState("");
  const [settings, setSettings] = useState(false);
  const [notice, setNotice] = useState("");
  const [invite, setInvite] = useState("");
  const [code, setCode] = useState("");
  const [remove, setRemove] = useState<string>();
  const [members, setMembers] = useState<Person[]>([]);
  const [devices, setDevices] = useState<Person[]>([]);
  const me = account.user.id;
  const path = "/workspaces/" + space?.id;
  const key = (w: Space) => "dev-" + me + "-" + w.id;
  const [links] = useState(() => new Map<string, ServerLink>());
  for (const id of links.keys()) if (!account.workspaces.some(w => key(w) === id)) links.delete(id);
  for (const w of account.workspaces) {
    if (links.has(key(w))) continue;
    const link = new ServerLink({ host: key(w), name: w.name }, () => {});
    link.status = "connected";
    links.set(key(w), link);
  }
  const showSettings = () => {
    setJoining(false);
    setSettings(true);
    setMembers([]);
    setCode("");
    setRemove(undefined);
    if (space) void request<{ people: Person[] }>(token, path + "/people")
      .then(r => setMembers(r.people)).catch(e => setNotice(errorText(e)));
    void request<{ devices: Person[] }>(token, "/devices").then(r => setDevices(r.devices)).catch(e => setNotice(errorText(e)));
  };
  const panes = account.workspaces.map(w => ({ ...homeTab(key(w)), dir: "/shared/" + w.id }));
  return <div className="app app-shell mp">
    <WorkspaceRail shared links={links} linkList={[...links.values()]} tabs={[homeTab("dev"), ...panes]}
      active={account.workspaces.indexOf(space) + 1} connectedCount={links.size || 1}
      onSelect={i => { if (i) { setActive(account.workspaces[i - 1].id); setJoining(false); setSettings(false); setCode(""); } else showSettings(); }}
      onReorder={() => {}} onClose={() => {}} onAddFolder={() => {
        setSettings(false);
        setJoinError("");
        setJoining(true);
      }}
      onManageServers={showSettings} onOpenUsage={showSettings} onOpenSettings={showSettings}/>
    <div className="app-main">
      {notice && <div className="mp-audience" role="alert">{notice}<button onClick={() => setNotice("")}>Dismiss</button></div>}
      {space && <Workspace key={space.id + (execution?.base ?? "") + (execution?.home ?? "")} space={space} me={me} token={token}
        execution={execution?.workspace === space.id && execution.owner === me ? execution : undefined}
        refresh={refresh} logout={logout} notice={setNotice} settings={showSettings}/>}
      {!space && !joining && !settings && <div className="mp-empty">
        <h2>Join a workspace</h2>
        <p>Signed in as {account.user.name}. Use an invitation from this server.</p>
        <button className="ch-topbar-btn" onClick={() => setJoining(true)}>Enter invitation</button>
        <button className="ch-topbar-btn" onClick={showSettings}>Account</button>
      </div>}
      {joining && <div className="mp-screen"><form className="mp-card" role="dialog" aria-label="Join workspace"
        onSubmit={async e => {
          e.preventDefault();
          setPending(true);
          try {
            const result = await request<{ workspaceId: string; workspaces: Space[] }>(token, "/me/join", { invite: invite.trim() });
            setActive(result.workspaceId);
            setInvite("");
            setJoining(false);
            joined(result.workspaces);
          } catch (e) { setJoinError(errorText(e)); }
          finally { setPending(false); }
        }}>
        <h2>Join workspace</h2>
        <p>Join as {account.user.name} with a single-use invitation from this server. You’ll keep your current login and workspaces.</p>
        <input placeholder="Invitation" autoFocus autoComplete="off" value={invite}
          onChange={e => { setInvite(e.target.value); setJoinError(""); }}/>
        {joinError && <p role="alert">{joinError}</p>}
        <button disabled={pending || !invite.trim()}>Join workspace</button>
        <button type="button" disabled={pending} onClick={() => { setJoining(false); setInvite(""); }}>Cancel</button>
      </form></div>}
      {settings && <div className="mp-screen"><div className="mp-card" role="dialog">
        <h2>{space?.name ?? "Account"}</h2>
        <p>{account.user.name} · Blimp Dev on Urby</p>
        {members.map(p => <div className="mp-member" key={p.id}>
          <span>{personTag(p, members)}{p.id === me ? " (you)" : ""}</span>
          {p.id !== me && space?.role === "owner" && <button onClick={() => {
            if (remove !== p.id) return setRemove(p.id);
            void request(token, path + "/members/" + p.id, "DELETE").then(showSettings).catch(e => setNotice(errorText(e)));
          }}>{remove === p.id ? "Confirm removal" : "Remove"}</button>}
        </div>)}
        {space?.role === "owner" && <>
          <button onClick={() => void request<{ secret: string }>(token, path + "/invites", {})
            .then(r => setCode(r.secret)).catch(e => setNotice(errorText(e)))}>Create invitation</button>
          <p>Invitations work once for 24 hours. Members can read all public channels and their history. Ask them to choose Join workspace in the rail.</p>
          {code && <input readOnly value={code} onFocus={e => e.target.select()} aria-label="Single-use invitation"/>}
        </>}
        {devices.filter(d => d.id !== account.device.id).map(d => <button key={d.id} onClick={() =>
          void request(token, "/devices/" + d.id, "DELETE").then(showSettings).catch(e => setNotice(errorText(e)))}>
          Revoke {d.name} · {d.id.slice(0, 6)}</button>)}
        <button onClick={() => void request(token, "/devices/" + account.device.id, "DELETE").then(logout).catch(e => setNotice(errorText(e)))}>Sign out</button>
        <button onClick={() => setSettings(false)}>Done</button>
      </div></div>}
    </div>
  </div>;
}

function Participants({ scope, room, people, me, manage, target, settings, change, visibility, close }: {
  settings?: boolean;
  scope: Room | Thread; room?: Room; people: Person[]; me: string; manage: boolean; target?: string;
  visibility: (value: Room["visibility"]) => Promise<void>;
  change: (id: string, add: boolean) => Promise<void>; close: () => void;
}) {
  const thread = "inherited" in scope ? scope : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const isPublic = room?.visibility === "public";
  const canEdit = manage && (!!thread || !isPublic);
  const [confirm, setConfirm] = useState<Room["visibility"]>();
  const confirming = manage && !!room && confirm === room.visibility;
  const title = settings && room ? "Channel settings · #" + room.name : "Participants";
  const [query, setQuery] = useState("");
  const update = async (id: string, add: boolean) => {
    setBusy(true);
    setError("");
    try {
      await change(id, add);
      if (id === target) close();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  };
  const members = people.filter(p => scope.people.includes(p.id));
  const others = people.filter(p => !scope.people.includes(p.id) && (!target || target === p.id) &&
    personTag(p, people).toLowerCase().includes(query.toLowerCase()));
  return <div className="mp-screen" onKeyDown={e => { if (e.key === "Escape") close(); }}>
    <div className="mp-card mp-roster" role="dialog" aria-label={title} aria-modal="true">
      <div className="mp-member">
        <h2>{settings ? title : "Participants · " + members.length}</h2>
        <button autoFocus onClick={close}>Done</button>
      </div>
      {thread && <p>{thread.legacy ? "Restricted session. New participants see future messages only." :
        "Direct access includes this session’s full history."}</p>}
      {room && !thread && <div className="mp-visibility">
        <h3>{settings ? "Visibility" : "Channel settings · #" + room.name}</h3>
        <div className="mp-visibility-switch" role="group" aria-label="Channel visibility">
          {(["public", "private"] as const).map(value => (
            <button key={value} disabled={!manage || busy} aria-pressed={room.visibility === value}
              onClick={() => {
                setError("");
                setConfirm(value === room.visibility ? undefined : room.visibility);
              }}>{value === "public" ? "Public" : "Private"}</button>
          ))}
        </div>
        {!confirming && <p>{isPublic ? "Everyone in this workspace can read and post here and join all channel sessions." :
          "Only channel members can read this channel and join all its sessions."}</p>}
        {!manage && <p>Only the workspace owner can change visibility.</p>}
        {confirming && <p role="status">{isPublic ?
          members.filter(p => room.retained?.includes(p.id)).map(p => personTag(p, people)).join(", ") +
          " will keep channel access. Everyone else loses it. Direct session access stays in place." :
          "Everyone in this workspace, including future members, will see the entire channel history and all channel sessions."}</p>}
        {confirming && <button disabled={busy} onClick={async () => {
          setBusy(true);
          setError("");
          try { await visibility(isPublic ? "private" : "public"); setConfirm(undefined); }
          catch (e) { setError(errorText(e)); }
          finally { setBusy(false); }
        }}>Confirm {isPublic ? "private" : "public"}</button>}
        {confirming && <button disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</button>}
      </div>}
      {settings && <h3>Participants · {members.length}</h3>}
      {members.map(p => {
        const via = thread?.inherited.includes(p.id);
        const direct = thread?.direct.includes(p.id);
        return <div className="mp-member" key={p.id}>
          <div><strong>{personTag(p, people)}{p.id === me && " (you)"}</strong>
            {thread && <p>{[via && (room ? "Via #" + room.name : "Via channel"), direct && "Added directly"].filter(Boolean).join(" · ")}</p>}
          </div>
          {canEdit && p.id !== me && <button disabled={busy} onClick={() => void update(p.id, !!thread && !direct)}>
            {!thread ? "Remove" : direct ? "Remove direct" : "Add directly"}
          </button>}
        </div>;
      })}
      {thread && !!thread.inherited.length && <p>Manage inherited access in {room ? "#" + room.name : "the channel"} under Participants.</p>}
      {target && !manage && <p>Ask the {thread ? "session creator" : "workspace owner"} to add this person.</p>}
      {canEdit && people.length > members.length && <>
        <h3>{thread ? "Add to this session only" : "Add to this channel"}</h3>
        {!target && <input placeholder="Find a workspace member" value={query} onChange={e => setQuery(e.target.value)}/>}
        {others.map(p => <div key={p.id} className="mp-member">
          <span>{personTag(p, people)}</span>
          <button disabled={busy} onClick={() => void update(p.id, true)}>{thread ? "Add to session" : "Add to channel"}</button>
        </div>)}
      </>}
      {error && <p role="alert">{error}</p>}
    </div>
  </div>;
}

function Workspace({ space, me, execution, token, notice, refresh, logout, settings }: {
  space: Space; me: string; token: string; execution?: Execution; notice: (s: string) => void;
  refresh: () => void; logout: () => void; settings: () => void;
}) {
  const path = "/workspaces/" + space.id;
  const dir = execution?.dir ?? "/shared/" + space.id;
  const actions = useRef(noActions);
  const [channel, setChannel] = useState("");
  const [active, setActive] = useState<ThreadRef>();
  const [data, setData] = useState<{ people: Person[]; rooms: Room[]; threads: Thread[] }>();
  const [panel, setPanel] = useState<{ id: string; target?: string; settings?: boolean }>();
  const [, setRevision] = useState(0);
  const [link] = useState(() => new ServerLink({ host: "dev-" + me + "-" + space.id, name: space.name }, () => {}));
  const [loginState, setLoginState] = useState<"checking" | "ready" | "login" | "unavailable">("checking");
  const [challenge, setChallenge] = useState<BrowserAccess>();
  const [startingLogin, setStartingLogin] = useState(false);
  const [daemon] = useState(() => execution ? new ServerLink({ host: link.key }, source => {
    link.api = source.status === "connected" ? source.api : null;
    link.conn = link.api ? source.conn : null;
    setRevision(n => n + 1);
  }, execution) : null);
  useEffect(() => { daemon?.start(); return () => daemon?.stop(); }, [daemon]);
  const login = daemon?.sessions?.find(s => s.kind === "codex-login");
  useEffect(() => {
    const api = link.api;
    setLoginState("checking");
    if (!api && !browser) return;
    let stale = false;
    async function check() {
      try {
        if (browser) {
          const result = await request<BrowserAccess>(token, path + "/codex");
          if (!stale) {
            setLoginState(result.state);
            if (result.state === "ready") setChallenge(undefined);
          }
          return;
        }
        const kind = (await api!.kinds()).find(k => k.id === "codex");
        if (!stale) setLoginState(!kind?.available ? "unavailable" : kind.note === "not signed in" ? "login" : "ready");
      } catch { if (!stale) setLoginState("unavailable"); }
    }
    void check();
    const timer = setInterval(check, login || challenge ? 2000 : 15000);
    window.addEventListener("focus", check);
    return () => { stale = true; clearInterval(timer); window.removeEventListener("focus", check); };
  }, [link.api, login?.name, challenge]);
  const blocked = (!execution && !browser) || (browser && loginState === "unavailable") ? "Ask for a private Codex connection." :
    !browser && !link.api ? "Reconnect with Start Blimp Dev." : loginState === "login" ? "Sign in to Codex below." :
    loginState === "checking" ? "Checking Codex…" : loginState === "unavailable" ? "Check your Codex installation." : "";
  const latest = useRef(0);
  async function sync() {
    const n = ++latest.current;
    const [{ people }, { channels }, { threads }] = await Promise.all([
      request<{ people: Person[] }>(token, path + "/people"),
      request<{ channels: Room[] }>(token, path + "/channels"),
      request<{ threads: Thread[] }>(token, path + "/threads"),
    ]);
    const rooms = await Promise.all(channels.map(async r => {
      const messages: Room["messages"] = [];
      for (;;) {
        const page = await request<{ messages: Room["messages"]; more: boolean }>(token,
          path + "/channels/" + r.id + "/messages?after=" + (messages.at(-1)?.seq ?? 0));
        messages.push(...page.messages);
        if (!page.more) break;
      }
      return { ...r, messages, local: r.name === "general" ? "general" : r.id };
    }));
    if (latest.current === n) setData({ people, rooms, threads });
  }
  useEffect(() => {
    let closed = false, socket: WebSocket | undefined, retry: ReturnType<typeof setTimeout>;
    const lost = () => {
      latest.current++;
      setData(undefined);
      setPanel(undefined);
      if (!closed) retry = setTimeout(connect, 1200);
    };
    async function connect() {
      try {
        const { ticket } = await request<{ ticket: string }>(token, path + "/events", {});
        if (closed) return;
        const ws = new WebSocket(origin.replace("http:", "ws:") + path + "/events", ["blimp", "events." + ticket]);
        socket = ws;
        ws.onmessage = e => {
          if (closed || JSON.parse(e.data).type === "presence") return;
          void sync().catch(() => ws.close());
        };
        ws.onclose = () => { if (!closed) lost(); };
      } catch (e) {
        if (closed) return;
        if (errorText(e) === "unauthorized") return logout();
        if (errorText(e) === "not found") return refresh();
        lost();
      }
    }
    void connect();
    return () => { closed = true; latest.current++; clearTimeout(retry); socket?.close(); };
  }, []);
  const localRooms = data?.rooms ?? [];
  const people = data?.people ?? [];
  const threads = new Map<string, Thread>();
  // A silent project machine cannot send a disconnect event.
  useEffect(() => {
    if (!data?.threads.some(t => t.activity === "running" || t.activity === "starting")) return;
    const timer = setTimeout(() => void sync().catch(() => {}), 6000);
    return () => clearTimeout(timer);
  }, [data]);
  // A closed channel session stays in the feed. A new reply brings it back into the sidebar.
  const archived = new Set<string>();
  const archiveKey = (t: Thread) => JSON.stringify(["blimp.archived", me, space.id, t.id]);
  const lastSeq = (t: Thread) => String(t.messages.at(-1)?.seq ?? 0);
  const privateChannels = channelsForWorkspace(daemon?.channels ?? null, dir);
  const roomFor = (id: string) => localRooms.find(r => r.local === id);
  const sessions: Session[] = workspaceSessions(daemon?.sessions ?? [], dir).map(s => ({
    ...s, pinned: sessionPinned(s, daemon?.channels ?? null, dir) || undefined, channelId: "private",
  }));
  const linked = new Map(sessions.map(s => [s.project, s]));
  for (const t of data?.threads ?? []) {
    const unread = t.messages.some(m => m.seq > t.seen && m.author !== me);
    const channelId = localRooms.find(r => r.id === t.channel)?.local ?? "sessions";
    const owner = people.find(p => p.id === t.owner);
    const starter = owner ? (people.some(p => p.id !== owner.id && p.name === owner.name) ? personTag(owner, people) : owner.name) : "Former member";
    const title = (t.project ? starter + " · " : "") + (t.messages[0]?.text.slice(0, 60) || starter + " · New session");
    const project = t.project && t.owner === me && t.channel && linked.get(t.id);
    if (project) {
      project.channelId = channelId;
      project.localTitle = title;
      project.unread ||= unread;
      threads.set(project.name, t);
      continue;
    }
    const name = "shared-" + t.id;
    if (t.channel && localStorage.getItem(archiveKey(t)) === lastSeq(t)) archived.add(name);
    threads.set(name, t);
    sessions.push({ name, channelId, dir, chat: true, kind: "shared", harness: t.project ? "codex" : undefined, pid: 0, clients: 0, cmd: "",
      created: Math.floor(t.created / 1000), updatedAt: t.messages.at(-1)?.at ?? t.created,
      title: "", localTitle: title,
      status: "", state: t.activity === "running" ? "working" : "done", unread });
  }
  link.status = "connected";
  link.sessions = sessions;
  const groups = localRooms.map(r => ({ id: r.local, name: r.name, createdAt: 0 }));
  for (const id of ["sessions", "private"]) {
    if (sessions.some(s => s.channelId === id)) groups.push({ id, name: id === "sessions" ? "Sessions" : "Private", createdAt: 0 });
  }
  link.channels = { workspaces: { [dir]: { channels: groups } }, bindings: {} };
  const current = active?.kind === "live" ? threads.get(active.name) : undefined;
  const selected = current ? localRooms.find(r => r.id === current.channel) : roomFor(channel) ?? localRooms[0];
  const show = active?.kind === "live" && active.name.startsWith("shared-") && !current ? undefined : active;
  const scope = show ? current : selected;
  const panelScope = panel?.settings ? localRooms.find(r => r.id === panel.id) : scope;
  const panelThread = panelScope && "inherited" in panelScope;
  const visibleChannel = current && !selected ? "sessions" : show && !current ? "private" : selected?.local ?? "";
  useEffect(() => {
    if (data && active && !show) setActive(undefined);
  }, [data, active, show]);
  useEffect(() => setPanel(undefined), [scope?.id]);
  const seen = active ? current?.seen : selected?.readSeq;
  const seq = active ? current?.messages.at(-1)?.seq : selected?.messages.at(-1)?.seq;
  const read = current ? "/threads/" + current.id : "/channels/" + selected?.id;
  useEffect(() => {
    if (!seq || seq === seen) return;
    const mark = () => {
      if (!document.hidden) void request(token, path + read + "/read", { seq }).catch(() => {});
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [seq, seen, read]);
  const select = (id: string) => { setChannel(id); setActive(undefined); };
  if (!data) return <div className="mp-screen">Connecting to Urby…</div>;
  function checkMentions(scope: Room | Thread, ids: string[]) {
    const target = ids.find(id => !scope.people.includes(id));
    if (target) {
      setPanel({ id: scope.id, target });
      throw new Error("Message unsent. Check participants and send again.");
    }
  }
  const multi: Multiplayer = {
    me, people, blocked, account: personTag(people.find(p => p.id === me)!, people), workspace: space.name, rooms: localRooms, threads, notice, canCreate: space.role === "owner",
    channelSettings(local) {
      const room = roomFor(local);
      if (room) setPanel({ id: room.id, settings: true });
    },
    async create(name, visibility) {
      name = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      if (!name || name.length > 40) throw new Error("Use 1–40 letters, numbers or hyphens.");
      const r = await request<{ id: string }>(token, path + "/channels", { name, visibility });
      await sync();
      return r;
    },
    archived,
    archive(name) {
      const thread = threads.get(name);
      if (!thread?.channel) return;
      localStorage.setItem(archiveKey(thread), lastSeq(thread));
      setRevision(n => n + 1);
    },
    async projectTicket(channel, model, prompt) {
      const result = await request<{ticket: string}>(token, path + "/threads", { channel, model, prompt, requestId: crypto.randomUUID() });
      if (!result.ticket) throw new Error("Project delivery unavailable. Check the channel.");
      return result.ticket;
    },
    async continueProject(t, text) {
      const result = await request<{ticket: string}>(token, path + "/threads/" + t.id,
        { version: t.version, role: "project-prompt", text, requestId: crypto.randomUUID() });
      if (!result.ticket) throw new Error("Project delivery unavailable. Check the channel.");
      return result.ticket;
    },
    async executionChannel(id) {
      const r = roomFor(id);
      if (id === "private") return "general";
      if (!r) throw new Error("Channel access changed.");
      const local = privateChannels.find(c => c.name === r.name) ?? await link.api!.createChannel(dir, r.name);
      return local.id;
    },
    async start(id) {
      const room = roomFor(id);
      if (!room) return;
      try {
        const t = await request<{ id: string }>(token, path + "/threads", { channel: room.id });
        await sync();
        setChannel(id);
        setActive({ kind: "live", name: "shared-" + t.id });
      } catch (e) { notice(errorText(e)); }
    },
    async post(id, text, mentions) {
      const room = roomFor(id)!;
      checkMentions(room, mentions);
      await request(token, path + "/channels/" + room.id + "/messages", { text, mentions });
    },
    async reply(t, text, mentions) {
      checkMentions(t, mentions);
      await request(token, path + "/threads/" + t.id, { version: t.version, role: "comment", text, mentions });
    },
    async ask(t, text) {
      if (blocked) throw new Error(blocked);
      if (browser) {
        const result = await request<BrowserAccess>(token, path + "/codex");
        if (result.state !== "ready") {
          setLoginState(result.state);
          throw new Error("Check your Codex connection below.");
        }
      } else {
        const kind = (await link.api!.kinds()).find(k => k.id === "codex");
        if (!kind?.available || kind.note === "not signed in") {
          setLoginState("login");
          throw new Error("Sign in to Codex below.");
        }
      }
      const key = "dev.turn." + me + "." + t.id;
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))).join("-");
      const [previous, saved] = (sessionStorage.getItem(key) ?? "").split(":");
      const requestId = previous === digest ? saved : crypto.randomUUID();
      sessionStorage.setItem(key, digest + ":" + requestId);
      await request(token, path + "/threads/" + t.id + "/turns", { version: t.version, model: "codex", text, requestId });
      sessionStorage.removeItem(key);
    },
  };
  const unsupported = () => notice("This action isn’t available in Blimp Dev.");
  return <MultiplayerContext.Provider value={multi}>
    <div className="wb-channels">
      <ChannelSidebar mode="workspace" link={link} dir={dir} multiServer={false} activeChannelId={visibleChannel}
        activeThread={show} conversations={[]} onSelectChannel={select} onOpenThread={(ref, id) => { setChannel(id); setActive(ref); }}
        onRefreshConvs={() => {}} onNewSessionInChannel={multi.start}
        onArchiveSession={s => actions.current.archiveSession(s)} onTogglePinSession={s => actions.current.togglePinSession(s)}
        onMoveSessionToChannel={(s, id) => actions.current.moveSessionToChannel(s, id)} onNotice={notice}/>
      <div className="wb-center">
        {!show && !selected ? <div className="mp-empty">
          <h2>{threads.size ? "Choose a session" : "No channels or sessions yet"}</h2>
          <p>{threads.size ? "Open a conversation from Sessions in the sidebar." : "Channels and sessions will appear here when someone adds you."}</p>
          <button className="ch-topbar-btn" onClick={settings}>Workspace</button>
        </div> : <WorkspaceCenter link={link} dir={dir} channelId={visibleChannel} activeThread={show} front conversations={[]}
          loadingConvs={false} onRefreshConvs={() => {}} onSelectChannel={select}
          onOpenThread={(ref, id) => {
            if (ref.kind === "live" && archived.has(ref.name)) localStorage.removeItem(archiveKey(threads.get(ref.name)!));
            if (id) setChannel(id);
            setActive(ref);
          }}
          onBackToChannel={() => setActive(undefined)} onOpenPath={unsupported} onOpenPort={unsupported} onOpenUrl={unsupported}
          onModels={unsupported} onNotice={notice} actions={actions}
          workbenchControls={<>
            {scope && <button className="ch-topbar-btn" onClick={() => setPanel({ id: scope.id })}>Participants · {scope.people.length}</button>}
            <button className="ch-topbar-btn" onClick={settings}>Workspace</button>
          </>}/>}
      </div>
    </div>
    <div className="mp-status">Blimp Dev · Urby · {people.find(p => p.id === me)?.name}
      {browser ? loginState === "ready" ? " · Your Codex · Shared threads only" : " · Messages only" :
        !execution ? " · Messages only · Unconfigured · Ask your operator to connect this Mac" :
        !link.api ? daemon?.error ? " · Disconnected · Reopen Start Blimp Dev or check with your operator" : " · Connecting to private execution…" :
        " · Private execution connected · " + (loginState === "ready" ? "Ready" : loginState === "login" ? "Waiting for login" : blocked)}
      {browser && loginState === "login" && <button className="ch-topbar-btn" disabled={startingLogin} onClick={async () => {
        setStartingLogin(true);
        try {
          const result = await request<BrowserAccess>(token, path + "/codex", {});
          setLoginState(result.state);
          if (result.code && result.url) setChallenge(result);
        } catch (e) { notice(errorText(e)); }
        finally { setStartingLogin(false); }
      }}>{startingLogin ? "Connecting…" : "Sign in to Codex"}</button>}
      {link.api && loginState === "login" && <button className="ch-topbar-btn" onClick={async () => {
        try {
          const result = login ?? await link.api!.createSession({ dir, kind: "codex-login" });
          setChannel("general");
          setActive({ kind: "live", name: result.name });
        } catch (e) { notice(errorText(e)); }
      }}>Sign in to Codex</button>}
    </div>
    {browser && challenge && <div className="mp-screen"><div className="mp-card" role="dialog" aria-label="Codex sign-in">
      <h2>Sign in to your Codex</h2>
      <p>Use this code for {multi.account} on the OpenAI sign-in page. Keep it private.</p>
      <strong style={{ userSelect: "all" }}>{challenge.code}</strong>
      <a className="mp-tag" href={challenge.url} target="_blank" rel="noopener noreferrer">Open Codex sign-in</a>
      <p>Return here after signing in. Your draft stays in this thread.</p>
      <button onClick={() => setChallenge(undefined)}>Close</button>
    </div></div>}
    {panelScope && panel?.id === panelScope.id && <Participants key={panel.id} scope={panelScope}
      room={panelThread ? selected : panelScope} people={people} settings={panel.settings}
      me={me} target={panel.target} manage={panelThread ? panelScope.owner === me : multi.canCreate}
      visibility={async visibility => {
        await request(token, path + "/channels/" + panelScope.id + "/visibility", { visibility });
        await sync();
      }}
      close={() => setPanel(undefined)} change={async (id, add) => {
        await request(token, path + (panelThread ? "/threads/" : "/channels/") + panelScope.id + "/participants/" + id, add ? {} : "DELETE");
        await sync();
      }}/>}
  </MultiplayerContext.Provider>;
}
