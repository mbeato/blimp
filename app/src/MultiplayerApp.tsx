import { lazy, Suspense, useMemo, useLayoutEffect, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CollaborationProps } from "./App";
import { AIAccounts, type AccountTarget } from "./components/AIAccounts";
import type { PendingAttachment } from "./components/ChannelComposer";
import { SettingsDialog } from "./components/SettingsDialog";
import { HostedAccount, HostedSignIn } from "./components/HostedAccount";
import { Invitations, InviteField } from "./components/HostedInvitations";
import { hostedRequest, invitationCode, takeInvitation } from "./lib/hosted";
import { Dialog } from "./components/Dialog";
import { Icon } from "./components/ChatIcons";
import { readLocal, writeLocal } from "./lib/sessionLocal";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { WorkspaceRail } from "./components/WorkspaceRail";
import { WorkspaceCenter } from "./components/WorkspaceCenter";
import { ChannelSidebar, WorkspaceSidebar } from "./components/ChannelSidebar";
import { noActions } from "./components/TerminalPane";
import { executionGrants, type Execution } from "./lib/executions";
import type { Channel, Session, SwitchModelOption } from "./lib/api";
import { ServerLink, errorText } from "./lib/connection";
import { sessionPinned, workspaceSessions } from "./lib/channels";
import { eligibleAdvice } from "./lib/modelAdvice";
import { chatModelName } from "./lib/chatdoc";
import { homeTab, type ThreadRef } from "./lib/tabs";
import { MultiplayerContext, personTag, projectDelivery, projectKind, projectModel, type Multiplayer, type Person, type Room, type Thread } from "./lib/multiplayer";
import { loadDevice, saveDevice } from "../../collaboration/web/device.js";
import "./styles/multiplayer.css";

const Everyday = lazy(() => import("./App").then(({ App }) => ({ default: App })));
const origin = location.protocol === "tauri:" ? "http://127.0.0.1:17428" : location.origin;
// Keep device identity and saved channel keys independent of temporary SSH ports.
let endpoint = origin;
let projectPort: number | undefined;
export function setUrbyPorts([service, project]: [number, number]) {
  endpoint = "http://127.0.0.1:" + service;
  projectPort = project;
}
const updateEnvironment = "Update this environment before running a project.";
const hosted = !isTauri() && document.body.hasAttribute("data-hosted");
const instance = hosted ? document.title : undefined;
const browser = hosted || (!isTauri() && location.pathname === "/app");
type BrowserAccess = { state: "ready" | "login" | "unavailable"; code?: string; url?: string };
type Device = { origin: string; token: string };
type Space = { id: string; name: string; role: "owner" | "member" };
type Account = { user: Person; workspaces: Space[]; device: { id: string } };

async function request<T>(token: string, path: string, body?: object | "DELETE"): Promise<T> {
  if (hosted) return hostedRequest<T>(token, path, body);
  const res = await fetch(endpoint + path, {
    redirect: "error",
    method: body === "DELETE" ? "DELETE" : body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    body: body && body !== "DELETE" ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || "Unable to connect");
  return json;
}

export function MultiplayerApp() {
  // The browser and the standalone renderer rehearsals still use the account view.
  if (isTauri() && getCurrentWindow().label !== "pilot") {
    return <Suspense fallback={null}><Everyday Collaboration={LinkedChannel} Accounts={Accounts} /></Suspense>;
  }
  return <AccountApp />;
}

type Profile = { account: Account; token: string; executions: Execution[] };
type Binding = { user: string; workspace: string; channel: string; local?: string };

async function loadProfile(device?: Device): Promise<Profile | undefined> {
  if (hosted) {
    const account = await hostedRequest<Account>("", "/me");
    return { account, token: account.device.id, executions: [] };
  }
  const saved = device ?? await loadDevice();
  if (!saved || saved.origin !== origin) return;
  const account = await request<Account>(saved.token, "/me");
  if (device) await saveDevice(device);
  return { account, token: saved.token, executions: await readGrants(account.user.id) };
}

async function readGrants(owner: string) {
  const data = isTauri() ? await invoke<string | null>("read_execution", { owner }) : null;
  const grants = await executionGrants(data, owner);
  if (!projectPort) return grants;
  return grants.filter(g => g.base === "http://127.0.0.1:17429")
    .map(g => ({ ...g, base: "http://127.0.0.1:" + projectPort }));
}

async function accountEnvironments() {
  const profile = await loadProfile();
  if (!profile) return [];
  const { account, executions } = profile;
  return executions.flatMap(grant => {
    const space = account.workspaces.find(w => w.id === grant.workspace);
    return space ? [{ ...grant, label: space.name + " · " + grant.destination,
      ticket: async () => (await request<{ ticket: string }>(profile.token, "/account-ticket", { workspace: grant.workspace })).ticket,
    }] : [];
  });
}

export function Accounts({ target }: { target?: AccountTarget }) {
  return <AIAccounts target={target} load={accountEnvironments}/>;
}

function memberName(person: Person, people: Person[]) {
  return people.some(p => p.id !== person.id && p.name === person.name) ? personTag(person, people) : person.name;
}

function WorkspaceInvite({ space, token }: { space: Space; token: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  if (space.role !== "owner") return null;
  if (!open) return <button onClick={() => setOpen(true)}>Invite someone new</button>;
  if (hosted) return <Invitations device={token} workspace={space.id}/>;
  return <>
    <p>Anyone with this code can join {space.name} and read its public channels and their history.
      For a private channel, add them here after they join.</p>
    {code ? <>
      <input readOnly value={code} onFocus={e => e.target.select()} aria-label="Single-use invitation"/>
      <p>Send this code privately. It works once and expires in 24 hours.</p>
    </> : <button disabled={busy} onClick={async () => {
      setBusy(true);
      setError("");
      try {
        const invitation = await request<{ secret: string }>(token, "/workspaces/" + space.id + "/invites", {});
        setCode(invitation.secret);
      } catch (e) { setError(errorText(e)); }
      finally { setBusy(false); }
    }}>Create invitation</button>}
    {error && <p role="alert">{error}</p>}
  </>;
}

function executionKey(me: string, workspace: string, scope: string, id?: string) {
  return JSON.stringify(["blimp.execution", origin, me, workspace, scope, id]);
}

function grantName(grants: Execution[], id: string) {
  const saved = readLocal("blimp.environment." + id);
  return grants.find(g => g.id === id)?.destination ?? (id ? (saved || "Environment") + " unavailable" : "No environment");
}

function ProjectSelect({ grants, preferred, value, change, workspace, channel }: {
  grants: Execution[]; preferred: string; value: string; change: (id: string) => void; workspace?: boolean; channel?: boolean;
}) {
  const label = workspace ? "Workspace default" : channel ? "This channel" : "Run on";
  const selected = grants.find(g => g.id === (value || preferred));
  return <label className="run-select">{label}
    <select aria-label={label} value={value} onChange={e => change(e.target.value)}>
      {!workspace && <option value="">Use workspace default ({grantName(grants, preferred)})</option>}
      {(value || workspace) && !grants.some(g => g.id === value) &&
        <option value={value} disabled>{grantName(grants, value)}</option>}
      {grants.map(g => <option key={g.id} value={g.id}>{g.destination}</option>)}
    </select>
    {selected && <span className="run-path">{selected.destination} · {selected.dir}</span>}
  </label>;
}

function LinkPicker({ target, close, choose, notice, bindings }: {
  bindings: Binding[];
  target?: Channel; close: () => void; choose: (binding: Binding, profile: Profile) => void; notice: (text: string) => void;
}) {
  const [user, setUser] = useState<Profile>();
  const [space, setSpace] = useState<Space>();
  const [rooms, setRooms] = useState<Room[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  const [busy, setBusy] = useState(true);
  const [creating, setCreating] = useState(false);
  const [override, setOverride] = useState("");
  const [error, setError] = useState("");
  async function selectSpace(profile: Profile, workspace: Space) {
    setBusy(true);
    setError("");
    try {
      const path = "/workspaces/" + workspace.id;
      if (target) {
        const result = await request<{ people: Person[] }>(profile.token, path + "/people");
        setPeople(result.people);
      } else {
        const result = await request<{ channels: Room[] }>(profile.token, path + "/channels");
        setRooms(result.channels.filter(r => !bindings.some(b => b.channel === r.id)));
      }
      setSpace(workspace);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  async function login(code?: string) {
    setBusy(true);
    setError("");
    try {
      const device = code ? await request<Device>("", "/devices/redeem", { code }) : undefined;
      const profile = await loadProfile(device && { origin, token: device.token });
      setUser(profile);
      if (target && profile?.account.workspaces.length === 1)
        await selectSpace(profile, profile.account.workspaces[0]);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  async function startDiscussion(user: Profile, space: Space, target: Channel, member?: Person) {
    setCreating(true);
    setBusy(true);
    setError("");
    const path = "/workspaces/" + space.id + "/channels";
    const create = (name: string) => request<{ id: string }>(user.token, path, { name, visibility: "private" });
    try {
      // A name collision never authorizes attaching to an existing audience.
      const room = await create(target.name).catch(e => {
        if (errorText(e) !== "channel already exists") throw e;
        return create(target.name.slice(0, 73) + "-" + crypto.randomUUID().slice(0, 6));
      });
      if (override) writeLocal(executionKey(user.account.user.id, space.id, "channel", room.id), override);
      // Keep the identity even if the participant response is lost.
      if (member) await request(user.token, path + "/" + room.id + "/participants/" + member.id, {}).catch(() =>
        notice("Could not confirm access for " + memberName(member, people) + ". Check Participants before sending."));
      choose({ user: user.account.user.id, workspace: space.id, channel: room.id, local: target.id }, user);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); setCreating(false); }
  }
  useEffect(() => { void login(); }, []);
  const title = target ? "Channel settings · #" + target.name : "Connect collaboration";
  const grants = user?.executions.filter(e => e.workspace === space?.id) ?? [];
  const preferred = (user && space && readLocal(executionKey(user.account.user.id, space.id, "default"))) || (grants.length === 1 ? grants[0].id : "");
  const destination = grants.find(e => e.id === (override || preferred))?.destination;
  return <Dialog className={target ? "mp-card mp-roster" : "mp-card"} ariaLabel={title} onClose={() => { if (!creating) close(); }}>
    <h2>{title}</h2>
    <p>{target ? "Only you can see earlier messages, sessions and drafts. People you add can join the new discussion." :
      "Choose a channel to show in this workspace. Private work stays on your server."}</p>
    {busy ? <p>Connecting…</p> : !user ? <form onSubmit={e => {
      e.preventDefault();
      void login(String(new FormData(e.currentTarget).get("code")).trim());
    }}>
      <input required autoFocus name="code" autoComplete="off" placeholder="Device code"/>
      <button>Sign in</button>
    </form> : <>
      {target ? <>
        <h3>In this channel</h3>
        <strong>{user.account.user.name} (you)</strong>
        {!space && user.account.workspaces.length > 1 && <p>Choose a workspace to see who you can add.</p>}
      </> : <p>{user.account.user.name} · Urby{space && " · " + space.name}</p>}
      {!space && user.account.workspaces.map(w =>
        <button key={w.id} onClick={() => void selectSpace(user, w)}>{w.name}</button>)}
      {!user.account.workspaces.length && <p>No workspaces available.</p>}
      {space && !target && !rooms.length && <p>No channels available.</p>}
      {space && target && (space.role !== "owner" ? <p>Only the owner of {space.name} can add people.</p> : <>
        <p>{space.name} · Channel discussion saved on Urby · Private history stays here.</p>
        <ProjectSelect grants={grants} preferred={preferred} value={override} change={setOverride}/>
        <p>Only you can see the new discussion until you add people. {destination ?
          "Models run on " + destination + "." : grants.length ? "Choose an AI environment to run models." : "Messages only. No AI environment is connected."}</p>
        <button onClick={() => void startDiscussion(user, space, target)}>Start a private discussion</button>
        <h3>Add from {space.name}</h3>
        {people.length < 2 && <p>You’re the only workspace member.</p>}
        {people.filter(p => p.id !== user.account.user.id).map(p => (
          <div key={p.id} className="mp-member">
            <span>{memberName(p, people)}</span>
            <button aria-label={`Add ${memberName(p, people)} to #${target.name}`}
              onClick={() => void startDiscussion(user, space, target, p)}>Add to channel</button>
          </div>
        ))}
        <WorkspaceInvite space={space} token={user.token}/>
      </>)}
      {space && rooms.map(room => {
        const key = executionKey(user.account.user.id, space.id, "channel", room.id);
        return <DiscussionChoice key={room.id} room={room} grants={grants} preferred={preferred} initial={readLocal(key)}
          choose={value => {
            writeLocal(key, value);
            choose({ user: user.account.user.id, workspace: space.id, channel: room.id }, user);
          }}/>;
      })}
    </>}
    {error && <p role="alert">{error}</p>}
    <button disabled={creating} onClick={close}>Cancel</button>
  </Dialog>;
}

function DiscussionChoice({ room, grants, preferred, initial, choose }: {
  room: Room; grants: Execution[]; preferred: string; initial: string; choose: (id: string) => void;
}) {
  const [choice, setChoice] = useState(initial);
  return <div className="run-channel">
    <button onClick={() => choose(choice)}>#{room.name} · {room.visibility === "public" ? "Public" : "Private"}</button>
    <div>Urby · {room.visibility === "public" ? "Everyone in this workspace" : "Channel participants"}</div>
    <ProjectSelect grants={grants} preferred={preferred} value={choice} change={setChoice}/>
  </div>;
}

type RoomSummary = Room & { audience: string; runOn: React.ReactNode };
type Inline = CollaborationProps & {
  bindings: Binding[];
  rows: Record<string, HTMLDivElement | null>;
  updateRooms: (rooms: RoomSummary[], offline?: string[]) => void;
  revoke: (bindings: Binding[]) => void;
};

export function LinkedChannel(props: CollaborationProps) {
  const key = JSON.stringify(["blimp.collaboration", origin, props.workspaceKey]);
  const [bindings, setBindings] = useState<Binding[]>(() => {
    try {
      const saved = JSON.parse(readLocal(key) || "[]");
      // Phase 15 saved a single binding under this same server and folder key.
      return Array.isArray(saved) ? saved : saved ? [saved] : [];
    } catch { return []; }
  });
  const [user, setUser] = useState<Profile>();
  const [offline, setOffline] = useState(false);
  const [rows, setRows] = useState<Record<string, HTMLDivElement | null>>({});
  const [rooms, setRooms] = useState<Record<string, { name: string; unread: boolean; mentioned: boolean }>>({});
  function updateRooms(value: RoomSummary[], offline: string[] = []) {
    const updates = value.map(r => [r.id, {
      name: r.name, unread: !!r.unread, audience: r.audience, runOn: r.runOn,
      mentioned: r.messages.some(m => m.seq > r.readSeq && m.mentions.some(p => p.id === user?.account.user.id)),
    }]);
    setRooms(prev => {
      const next = { ...prev, ...Object.fromEntries(updates) };
      for (const id of offline) {
        if (prev[id]) next[id] = { ...prev[id], audience: "Collaboration offline", runOn: null };
      }
      return next;
    });
  }
  const [adding, setAdding] = useState(false);
  const slots = useMemo(() => bindings.map(({ channel, local }) => ({
    channel, local, rows: (node: HTMLDivElement | null) => {
      setRows(prev => ({ ...prev, [channel]: node }));
    },
  })), [bindings]);
  useLayoutEffect(() => {
    props.attach(slots.map(slot => ({ ...slot, ...rooms[slot.channel] })));
  }, [slots, rooms]);
  useEffect(() => {
    writeLocal(key, bindings.length ? JSON.stringify(bindings.length === 1 ? bindings[0] : bindings) : "");
  }, [bindings]);
  useEffect(() => {
    if (!bindings.length || location.protocol !== "tauri:") return;
    const off = getCurrentWindow().listen("collaboration-device-changed", () => setUser(undefined));
    return () => { void off.then(stop => stop()); };
  }, [bindings.length]);
  function unlink(removed: Binding[], message?: string) {
    const selected = removed.find(b => b.channel === props.active?.channel);
    if (selected?.local) props.openPrivate(selected.local);
    setBindings(prev => prev.filter(b => !removed.includes(b)));
    if (message) props.notice(message);
  }
  function revoke(removed: Binding[]) {
    unlink(removed, "Collaboration access changed.");
  }
  useEffect(() => {
    if (!bindings.length || user) return;
    let cancelled = false, retry: ReturnType<typeof setTimeout>;
    async function restore() {
      try {
        const saved = await loadProfile();
        if (cancelled) return;
        setOffline(false);
        const lost = bindings.filter(b => saved?.account.user.id !== b.user ||
          !saved.account.workspaces.some(w => w.id === b.workspace));
        if (lost.length) revoke(lost);
        setUser(saved);
      } catch (e) {
        if (cancelled) return;
        if (errorText(e) === "unauthorized") return unlink(bindings, "Sign in again to connect collaboration.");
        setOffline(true);
        retry = setTimeout(restore, 2500);
      }
    }
    void restore();
    return () => { cancelled = true; clearTimeout(retry); };
  }, [bindings, user]);
  const settings = props.target && bindings.find(b => b.local === props.target!.id);
  const current = bindings.find(b => b.channel === props.active?.channel);
  const status = offline ? "Collaboration offline" : "Connecting…";
  const close = () => { setAdding(false); props.close(); };
  return <>
    {settings && !user &&
      <Dialog className="mp-card" onClose={close}>Collaboration offline<button onClick={close}>Close</button></Dialog>}
    {props.configuring && !settings && (!props.target && bindings.length && !adding ?
      <Dialog className="mp-card" onClose={close}>
        <h2>Connected channels</h2>
        <p>Disconnecting removes the local link. Other members keep their access.</p>
        {bindings.map(b => <div className="mp-member" key={b.channel}>
          <span>#{props.channels.find(c => c.id === b.local)?.name ??
            rooms[b.channel]?.name ?? "Channel"}</span>
          <button onClick={() => { unlink([b]); close(); }}>Disconnect channel</button>
        </div>)}
        <button onClick={() => setAdding(true)}>Connect another channel</button>
        <button onClick={close}>Cancel</button>
      </Dialog> :
      <LinkPicker notice={props.notice} target={props.target} close={close} bindings={bindings} choose={(next, saved) => {
        setUser(saved);
        setBindings(prev => [...prev.filter(b => b.user === next.user), next]);
        if (next.local) props.select(next.channel);
        close();
      }}/>)}
    {user ? user.account.workspaces.map(space => {
      const linked = bindings.filter(b => b.workspace === space.id && b.user === user.account.user.id);
      if (!linked.length) return null;
      return <Workspace key={JSON.stringify([space.id, user.account.user.id, user.account.device.id])}
        space={space} token={user.token} me={user.account.user.id} executions={user.executions}
        notice={props.notice} refresh={() => revoke(linked)} logout={() => revoke(bindings)} settings={() => {}}
        inline={{ ...props, active: current?.workspace === space.id ? props.active : undefined,
          rows, bindings: linked, revoke, updateRooms }}/>;
    }) : <>
      {bindings.map(b => rows[b.channel] && createPortal(<div className="mp-group">{status}</div>, rows[b.channel]!, b.channel))}
      {current && <div className="mp-audience">{status}
        {current.local && <button onClick={() => props.openPrivate(current.local!)}>Private history</button>}
      </div>}
    </>}
  </>;
}

function AccountApp() {
  const [incoming, setIncoming] = useState(() => hosted ? takeInvitation() : "");
  useEffect(() => {
    if (!hosted) return;
    const changed = () => setIncoming(takeInvitation());
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  const [profile, setProfile] = useState<Profile>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [loading, setLoading] = useState(true);
  const [invite, setInvite] = useState(false);
  async function connect(device?: Device) {
    setBusy(true);
    try {
      setProfile(await loadProfile(device));
      setError("");
    } catch (e) {
      if (hosted) setProfile(undefined);
      setError(hosted && errorText(e) === "unauthorized" ? "" : errorText(e));
    }
    finally { setBusy(false); setLoading(false); }
  }
  useEffect(() => { void connect(); }, []);
  if (loading) return null;
  if (profile) return <Workspaces key={profile.account.device.id} {...profile} incoming={incoming} clearInvite={() => setIncoming("")}
    joined={workspaces => setProfile({ ...profile, account: { ...profile.account, workspaces } })} refresh={() => void connect()} logout={() => {
    setProfile(undefined);
    setInvite(false);
    if (!hosted) void saveDevice(null).catch(e => setError(errorText(e)));
  }}/>;
  if (hosted) return <HostedSignIn key={incoming} incoming={incoming} issue={error}
    connected={pending => { setIncoming(pending); void connect(); }}/>;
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
    <h2>{instance ?? "Blimp Dev"}</h2>
    <p>{invite ? "New here? Enter your display name and a workspace invitation from this server." :
      "Sign in on another device with a device code for your existing account. New here? Use a workspace invitation."}</p>
    {invite && <input name="name" placeholder="Display name" required/>}
    <input key={String(invite)} name="code" placeholder={invite ? "Invitation" : "Device code"} required autoComplete="off"/>
    <button disabled={busy}>{busy ? "Connecting…" : invite ? "Join workspace" : "Sign in"}</button>
    <button type="button" onClick={() => { setError(""); setInvite(!invite); }}>{invite ? "Sign in on another device" : "Use an invitation"}</button>
    {error && <><p role="alert">{error}</p><button type="button" onClick={() => void connect()}>Retry saved device</button></>}
  </form></div>;
}

function Workspaces({ account, token, executions, joined, refresh, logout, incoming, clearInvite }: {
  incoming: string; clearInvite: () => void;
  joined: (workspaces: Space[]) => void;
  account: Account; token: string; executions: Execution[]; refresh: () => void; logout: () => void;
}) {
  const activeKey = "blimp.activeWorkspace." + account.user.id;
  const [active, setActive] = useState(() => (hosted && readLocal(activeKey)) || account.workspaces[0]?.id);
  const space = account.workspaces.find(w => w.id === active) ?? account.workspaces[0];
  const [joining, setJoining] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState(false);
  const [joinError, setJoinError] = useState("");
  const [settings, setSettings] = useState(false);
  const [security, setSecurity] = useState(false);
  const [accounts, setAccounts] = useState<AccountTarget>();
  const [notice, setNotice] = useState("");
  const [invite, setInvite] = useState("");
  const invitation = hosted ? invitationCode(invite, location.origin) : invite.trim();
  const canCreate = hosted && account.workspaces.some(w => w.role === "owner");
  useEffect(() => {
    if (hosted && space) writeLocal(activeKey, space.id);
  }, [activeKey, space?.id]);
  useEffect(() => {
    if (!incoming) return;
    setSettings(false);
    setCreating(false);
    setInvite(incoming);
    setJoinError("");
    setJoining(true);
    clearInvite();
  }, [incoming]);
  const [code, setCode] = useState("");
  const [remove, setRemove] = useState<string>();
  const [members, setMembers] = useState<Person[]>([]);
  const [devices, setDevices] = useState<Person[]>([]);
  useEffect(() => { setMembers([]); setRemove(undefined); }, [space?.id]);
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
    setSecurity(false);
    setJoining(false);
    setSettings(true);
    setCode("");
    setRemove(undefined);
    if (hosted) return;
    setMembers([]);
    if (space) void request<{ people: Person[] }>(token, path + "/people")
      .then(r => setMembers(r.people)).catch(e => setNotice(errorText(e)));
    void request<{ devices: Person[] }>(token, "/devices").then(r => setDevices(r.devices)).catch(e => setNotice(errorText(e)));
  };
  const panes = account.workspaces.map(w => ({ ...homeTab(key(w)), dir: "/shared/" + w.id }));
  return <div className="app app-shell mp">
    <WorkspaceRail shared canCreateWorkspace={canCreate} links={links} linkList={[...links.values()]} tabs={[homeTab("dev"), ...panes]}
      active={account.workspaces.indexOf(space) + 1} connectedCount={links.size || 1}
      onSelect={i => { if (i) { setActive(account.workspaces[i - 1].id); setJoining(false); setSettings(false); setCode(""); } else showSettings(); }}
      onReorder={() => {}} onClose={() => {}} onAddFolder={() => {
        setSettings(false);
        setCreating(canCreate);
        setInvite("");
        setJoinError("");
        setJoining(true);
      }}
      onManageServers={showSettings} onOpenUsage={showSettings} onOpenSettings={showSettings}/>
    <div className="app-main">
      {notice && <div className="mp-audience" role="alert">{notice}<button onClick={() => setNotice("")}>Dismiss</button></div>}
      {space && <Workspace key={space.id} space={space} me={me} token={token} executions={executions}
        roster={hosted ? setMembers : undefined}
        refresh={refresh} logout={logout} notice={setNotice} settings={showSettings} openAccounts={setAccounts}/>}
      {!space && !joining && !settings && <div className="mp-empty">
        <h2>Join a workspace</h2>
        <p>Signed in as {account.user.name}. Use an invitation from this server.</p>
        <button className="ch-topbar-btn" onClick={() => setJoining(true)}>Enter invitation</button>
        <button className="ch-topbar-btn" onClick={showSettings}>Account</button>
      </div>}
      {joining && <div className="mp-screen"><form className="mp-card" role="dialog" aria-label={creating ? "Create workspace" : "Join workspace"}
        onSubmit={async e => {
          e.preventDefault();
          setPending(true);
          try {
            if (creating) {
              const name = new FormData(e.currentTarget).get("name");
              const added = await request<{ id: string; name: string }>(token, "/workspaces", { name });
              setActive(added.id);
              joined([...account.workspaces, { ...added, role: "owner" }]);
            } else {
              const result = await request<{ workspaceId: string; workspaces: Space[] }>(token, "/me/join", { invite: invitation });
              setActive(result.workspaceId);
              joined(result.workspaces);
            }
            setInvite("");
            setJoining(false);
          } catch (e) { setJoinError(errorText(e)); }
          finally { setPending(false); }
        }}>
        {creating ? <>
          <h2>Create a workspace</h2>
          <p>Only you will have access until you invite someone. Every member starts in #general.</p>
          <input placeholder="Workspace name" aria-label="Workspace name" required autoFocus name="name" maxLength={80}/>
        </> : <>
          <h2>Join workspace</h2>
          <p>Join as {account.user.name} with a single-use invitation from this server. You’ll keep your current login and workspaces.</p>
          {hosted ? <InviteField value={invite} change={v => { setInvite(v); setJoinError(""); }}/> :
            <input placeholder="Invitation" autoFocus autoComplete="off" value={invite}
              onChange={e => { setInvite(e.target.value); setJoinError(""); }}/>}
        </>}
        {joinError && <p role="alert">{joinError}</p>}
        <button className="mp-primary" disabled={pending || (!creating && !invitation)}>{creating ? "Create workspace" : "Join workspace"}</button>
        {canCreate && <button type="button" disabled={pending} onClick={() => { setCreating(!creating); setJoinError(""); }}>
          {creating ? "Use an invitation" : "Create a workspace"}</button>}
        <button type="button" disabled={pending} onClick={() => { setJoining(false); setInvite(""); }}>Cancel</button>
      </form></div>}
      {accounts && <SettingsDialog links={[]} onCodexSignIn={() => {}} at="accounts"
        accounts={<Accounts target={accounts}/>} onClose={() => setAccounts(undefined)}/>}
      {settings && security && <HostedAccount device={account.device.id} name={account.user.name}
        logout={logout} back={() => setSecurity(false)}/>}
      {settings && !security && <div className="mp-screen"><div className={hosted ? "mp-card mp-roster" : "mp-card"} role="dialog">
        <h2>{space?.name ?? "Account"}</h2>
        <p>{account.user.name} · {instance ?? "Blimp Dev on Urby"}</p>
        {hosted && <button onClick={() => setSecurity(true)}>Account &amp; devices</button>}
        {!hosted && <button onClick={() => { setSettings(false); setAccounts({environment: executions.find(e => e.workspace === space?.id)?.id ?? ""}); }}>AI Accounts</button>}
        {hosted && space && <h3>Members</h3>}
        {members.map(p => <div className="mp-member" key={p.id}>
          <span>{hosted ? memberName(p, members) : personTag(p, members)}{p.id === me ? " (you)" : ""}</span>
          {p.id !== me && space?.role === "owner" && <button onClick={() => {
            if (remove !== p.id) return setRemove(p.id);
            void request(token, path + "/members/" + p.id, "DELETE").then(showSettings).catch(e => setNotice(errorText(e)));
          }}>{remove === p.id ? "Confirm removal" : "Remove"}</button>}
        </div>)}
        {hosted && space?.role === "owner" && <Invitations key={space.id + members.map(p => p.id).join()} workspace={space.id} device={token}/>}
        {!hosted && space?.role === "owner" && <>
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

function Participants({ scope, room, people, me, manage, target, settings, change, visibility, close, invite }: {
  invite?: React.ReactNode;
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
      {invite}
      {error && <p role="alert">{error}</p>}
    </div>
  </div>;
}

function Workspace({ space, me, executions, token, notice, refresh, logout, settings, inline, openAccounts, roster }: {
  roster?: (members: Person[]) => void;
  openAccounts?: CollaborationProps["openAccounts"];
  inline?: Inline;
  space: Space; me: string; token: string; executions: Execution[]; notice: (s: string) => void;
  refresh: () => void; logout: () => void; settings: () => void;
}) {
  const path = "/workspaces/" + space.id;
  const actions = useRef(noActions);
  const [channel, setChannel] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [thread, setThread] = useState<ThreadRef>();
  const active = inline ? inline.active?.thread : thread;
  const currentInline = useRef(inline);
  currentInline.current = inline;
  function setActive(ref?: ThreadRef, id?: string) {
    if (!inline) setThread(ref);
    // A late launch or session callback belongs to the selection that initiated it.
    else if (currentInline.current?.active === inline.active) {
      // A sidebar click supplies the channel even when private work is open.
      const channel = id ?? inline.active?.channel;
      if (channel) inline.select(channel, ref);
    }
  }
  const [data, setData] = useState<{ people: Person[]; rooms: Room[]; handoffs?: boolean; canMove?: boolean; threads: Thread[] }>();
  const [panel, setPanel] = useState<{ id: string; target?: string; settings?: boolean }>();
  const [, setRevision] = useState(0);
  const attachments = useRef(new Map<string, PendingAttachment[]>()).current;
  const host = "dev-" + me + "-" + space.id;
  const [remote] = useState(() => new ServerLink({ host, name: space.name }, () => {}));
  const routes = useMemo(() => executions.filter(e => e.workspace === space.id && e.owner === me).map(grant => ({
    grant,
    daemon: new ServerLink({ host: grant.id }, () => setRevision(n => n + 1), grant),
    link: new ServerLink({ host, name: space.name }, () => {}),
  })), [executions, space.id, me]);
  useEffect(() => {
    for (const r of routes) {
      writeLocal("blimp.environment." + r.grant.id, r.grant.destination);
      r.daemon.start();
    }
    return () => { for (const r of routes) r.daemon.stop(); };
  }, [routes]);

  // Selection and drafts use collaboration IDs. Only the connected workbench
  // translates a project to its daemon-local process name.
  const current = active?.kind === "live" ? data?.threads.find(t => "shared-" + t.id === active.name) : undefined;
  const selected = inline ? data?.rooms.find(r => r.id === inline.active?.channel) :
    current ? data?.rooms.find(r => r.id === current.channel) :
      data?.rooms.find(r => r.local === channel) ?? data?.rooms[0];
  const key = (scope: string, id?: string) => executionKey(me, space.id, scope, id);
  const defaultKey = key("default");
  const overrideKey = key("channel", selected?.id);
  const [sending, setSending] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const change = (key: string, id: string) => {
    writeLocal(key, id);
    window.dispatchEvent(new Event("blimp-execution"));
  };
  useEffect(() => {
    const refresh = () => setRevision(n => n + 1);
    window.addEventListener("storage", refresh);
    window.addEventListener("blimp-execution", refresh);
    return () => {
      window.removeEventListener("storage", refresh);
      window.removeEventListener("blimp-execution", refresh);
    };
  }, [routes]);
  const only = routes.length === 1 ? routes[0] : undefined;
  const preferred = readLocal(defaultKey) || only?.grant.id || "";
  useEffect(() => {
    // Never remember an unverified daemon as the automatic default.
    if (only?.daemon.status === "connected" && !readLocal(defaultKey)) change(defaultKey, only.grant.id);
  }, [only, only?.daemon.status]);
  const override = selected ? readLocal(overrideKey) : "";
  const ownProject = current?.project && current.owner === me && current.channel;
  const pinned = ownProject && readLocal(key("project", current.id));
  const route = ownProject && !pinned ?
    routes.find(r => r.daemon.sessions?.some(s => s.project === current.id && (s.workspaceDir ?? s.dir) === r.grant.dir)) :
    routes.find(r => r.grant.id === (pinned || override || preferred));
  const execution = route?.grant;
  const daemon = route?.daemon;
  const link = route?.link ?? remote;
  const dir = execution?.dir ?? "/shared/" + space.id;
  link.api = daemon?.status === "connected" ? daemon.api : null;
  link.conn = link.api ? daemon!.conn : null;
  const [loginState, setLoginState] = useState<"checking" | "ready" | "login" | "unavailable">("checking");
  const [challenge, setChallenge] = useState<BrowserAccess>();
  const [startingLogin, setStartingLogin] = useState(false);
  useEffect(() => {
    if (hosted) return;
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
    const timer = setInterval(check, challenge ? 2000 : 15000);
    window.addEventListener("focus", check);
    return () => { stale = true; clearInterval(timer); window.removeEventListener("focus", check); };
  }, [link.api, challenge]);
  const blocked = hosted ? "Messages only. AI is unavailable on this server." : link.api && daemon?.needsProjectUpdate ? updateEnvironment :
    !execution && routes.length ? (ownProject || override || preferred ?
    "Environment unavailable. Choose another for new sessions." : "Choose your AI environment.") :
    inline && !execution ? "No environment configured for this workspace." :
    execution && link.api ? "" :
    (!execution && !browser) || (browser && loginState === "unavailable") ? "Ask for a private Codex connection." :
    !browser && !link.api ? "Environment disconnected." : loginState === "login" ? "Sign in to Codex below." :
    loginState === "checking" ? "Checking Codex…" : loginState === "unavailable" ? "Check your Codex installation." : "";
  const [offline, setOffline] = useState(false);
  const latest = useRef(0);
  const starting = useRef(new Set<string>());
  async function sync() {
    const n = ++latest.current;
    const linked = currentInline.current;
    const [{ people }, { channels }, { threads, handoffs, canMove }] = await Promise.all([
      request<{ people: Person[] }>(token, path + "/people"),
      request<{ channels: Room[] }>(token, path + "/channels"),
      request<{ threads: Thread[]; handoffs?: boolean; canMove?: boolean }>(token, path + "/threads"),
    ]);
    if (latest.current !== n) return;
    const visible = linked ? channels.filter(r => linked.bindings.some(b => b.channel === r.id)) : channels;
    if (linked) {
      const missing = linked.bindings.filter(b => !visible.some(r => r.id === b.channel));
      if (missing.length) currentInline.current?.revoke(missing);
    }
    const rooms = await Promise.all(visible.map(async r => {
      const messages: Room["messages"] = [];
      for (;;) {
        const page = await request<{ messages: Room["messages"]; more: boolean }>(token,
          path + "/channels/" + r.id + "/messages?after=" + (messages.at(-1)?.seq ?? 0));
        messages.push(...page.messages);
        if (!page.more) break;
      }
      return { ...r, messages, local: !inline && r.name === "general" ? "general" : r.id };
    }));
    if (latest.current === n) {
      for (const t of threads) {
        if (t.activity !== "starting" && t.activity !== "running") starting.current.delete("shared-" + t.id);
      }
      setData({ people, rooms, handoffs, canMove, threads: linked ? threads.filter(t => rooms.some(r => r.id === t.channel)) : threads });
      roster?.(people);
      setOffline(false);
    }
  }
  const access = useRef({ refresh, logout });
  access.current = { refresh, logout };
  useEffect(() => {
    let closed = false, socket: WebSocket | undefined, retry: ReturnType<typeof setTimeout>;
    const lost = () => {
      latest.current++;
      setOffline(true);
      setData(undefined);
      setPanel(undefined);
      if (!closed) retry = setTimeout(connect, 1200);
    };
    async function connect() {
      try {
        const { ticket } = await request<{ ticket: string }>(token, path + "/events", {});
        if (closed) return;
        const ws = new WebSocket(endpoint.replace(/^http/, "ws") + path + "/events", ["blimp", "events." + ticket]);
        socket = ws;
        ws.onmessage = e => {
          if (closed || JSON.parse(e.data).type === "presence") return;
          void sync().catch(() => ws.close());
        };
        ws.onclose = () => { if (!closed) lost(); };
      } catch (e) {
        if (closed) return;
        if (errorText(e) === "unauthorized") return access.current.logout();
        if (errorText(e) === "not found") return access.current.refresh();
        lost();
      }
    }
    void connect();
    return () => { closed = true; latest.current++; clearTimeout(retry); socket?.close(); };
  }, []);
  const channelIds = inline?.bindings.map(b => b.channel).join(",");
  // Refresh a changed set of links without reopening the workspace socket.
  const previousIds = useRef(channelIds);
  useLayoutEffect(() => {
    if (previousIds.current === channelIds) return;
    previousIds.current = channelIds;
    void sync().catch(() => setOffline(true));
  }, [channelIds]);
  const grants = routes.map(r => r.grant);
  const statusKey = routes.map(r => r.daemon.status).join();
  const roomChoices = data?.rooms.map(r => readLocal(key("channel", r.id))).join();
  useLayoutEffect(() => {
    if (!inline) return;
    if (!data) {
      if (offline) inline.updateRooms([], inline.bindings.map(b => b.channel));
      return;
    }
    inline.updateRooms(data.rooms.map(r => {
      const choiceKey = key("channel", r.id);
      const choice = readLocal(choiceKey);
      const next = routes.find(x => x.grant.id === (choice || preferred));
      return { ...r,
        audience: r.visibility === "public" ? "Everyone in " + space.name :
          r.people.length === 1 && r.people[0] === me ? "Only you" :
          data.people.filter(p => r.people.includes(p.id)).map(p => memberName(p, data.people)).join(", "),
        runOn: <>
          {ownProject && current.channel === r.id && <div>Current session · {execution?.destination ?? (pinned ? grantName(grants, pinned) : "Unavailable")}</div>}
          <div>Your new projects · {grantName(grants, choice || preferred)} · {next?.daemon.status ?? "Check access"} · {choice ? "Channel override" : "Workspace default"}</div>
          <ProjectSelect workspace grants={grants} preferred={preferred} value={preferred} change={v => change(defaultKey, v)}/>
          <ProjectSelect grants={grants} preferred={preferred} value={choice} change={v => change(choiceKey, v)}/>
        </>,
      };
    }));
  }, [data, offline, preferred, roomChoices, statusKey, routes, current, execution, pinned]);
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
  const pinKey = (t: Thread) => JSON.stringify(["blimp.pinned", me, space.id, t.id]);
  const lastSeq = (t: Thread) => String(t.messages.at(-1)?.seq ?? 0);
  const roomFor = (id: string) => localRooms.find(r => r.local === id);
  const privateSessions: Session[] = workspaceSessions(link.api ? daemon?.sessions ?? [] : [], dir).map(s => ({
    ...s, pinned: sessionPinned(s, daemon?.channels ?? null, dir) || undefined, channelId: "private",
  }));
  const linked = new Map(privateSessions.map(s => [s.project, s]));
  // The selected channel owns only sessions with an authorized project id.
  const sessions = inline ? [] : privateSessions.filter(s => !s.project);
  for (const t of data?.threads ?? []) {
    const unread = t.messages.some(m => m.seq > t.seen && m.author !== me);
    const channelId = localRooms.find(r => r.id === t.channel)?.local ?? "sessions";
    const owner = people.find(p => p.id === t.owner);
    const starter = owner ? memberName(owner, people) : "Former member";
    const title = t.messages[0]?.text.trim().split("\n", 1)[0] || starter + " · New session";
    const pill: Session["pill"] = t.project ? {
      harness: projectKind(t.project), text: chatModelName(t.project.replace(/^(claude|antigravity)\./, "")),
    } : undefined;
    const project = t.project && t.owner === me && t.channel && linked.get(t.id);
    const pin = project && readLocal(key("project", t.id));
    if (project && (!pin || pin === execution?.id)) {
      sessions.push(project);
      project.channelId = channelId;
      project.localTitle ||= title;
      if (pill && !project.model) project.pill = pill;
      project.unread ||= unread;
      threads.set(project.name, t);
      continue;
    }
    const name = "shared-" + t.id;
    if (t.channel && localStorage.getItem(archiveKey(t)) === lastSeq(t)) archived.add(name);
    threads.set(name, t);
    sessions.push({ name, channelId, dir, chat: true, kind: "shared", harness: pill?.harness, pid: 0, clients: 0, cmd: "",
      created: Math.floor(t.created / 1000), updatedAt: t.messages.at(-1)?.at ?? t.created,
      title: "", localTitle: title, pill, pinned: readLocal(pinKey(t)) === "1" || undefined,
      status: "", state: t.activity === "running" ? "working" : "done", unread });
  }
  link.status = "connected";
  link.sessions = sessions;
  const groups = localRooms.map(r => ({ id: r.local, name: r.name, createdAt: 0 }));
  for (const id of ["sessions", "private"]) {
    if (sessions.some(s => s.channelId === id)) groups.push({ id, name: id === "sessions" ? "Sessions" : "Private", createdAt: 0 });
  }
  link.channels = { workspaces: { [dir]: { channels: groups } }, bindings: {} };
  const localProject = current && sessions.find(s => s.project === current.id);
  // Acknowledgement and the daemon's session event arrive independently.
  // Don't briefly mount a comment composer in place of the project composer.
  const awaitingProject = link.api && active?.kind === "live" && starting.current.has(active.name) && !localProject;
  const show = localProject ? { kind: "live" as const, name: localProject.name } :
    active?.kind === "live" && active.name.startsWith("shared-") && !current ? undefined : active;
  function openThread(ref: ThreadRef, id?: string) {
    setBrowsing(false);
    const t = ref.kind === "live" && threads.get(ref.name);
    if (!inline && id) setChannel(id);
    setActive(t ? { kind: "live", name: "shared-" + t.id } : ref, id);
  }
  const scope = show ? current : selected;
  useEffect(() => {
    if (inline?.active && current?.channel && current.channel !== inline.active.channel)
      inline.select(current.channel, inline.active.thread);
  }, [current?.channel, inline?.active]);
  const panelScope = panel?.settings ? localRooms.find(r => r.id === panel.id) : scope;
  const panelThread = panelScope && "inherited" in panelScope;
  const visibleChannel = current && !selected ? "sessions" : show && !current ? "private" : selected?.local ?? "";
  useEffect(() => {
    if (localProject && active?.kind === "live") starting.current.delete(active.name);
    if (data && active?.kind === "live" && !show && !starting.current.has(active.name)) setActive(undefined);
  }, [data, active, show, localProject]);
  useEffect(() => setPanel(undefined), [scope?.id]);
  const front = !inline || (inline.front && !!inline.active);
  const seen = active ? current?.seen : selected?.readSeq;
  const seq = active ? current?.messages.at(-1)?.seq : selected?.messages.at(-1)?.seq;
  const read = current ? "/threads/" + current.id : "/channels/" + selected?.id;
  useEffect(() => {
    if (!front || !seq || seq === seen) return;
    const mark = () => {
      if (!document.hidden) void request(token, path + read + "/read", { seq }).catch(() => {});
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [seq, seen, read, front]);
  useEffect(() => {
    if (!inline?.target) return;
    const target = inline.bindings.find(b => b.local === inline.target!.id);
    if (!target) return;
    if (roomFor(target.channel)) setPanel({ id: target.channel, settings: true });
    else notice("Collaboration offline");
    inline.close();
  }, [inline?.target]);
  const local = inline?.bindings.find(b => b.channel === inline.active?.channel)?.local;
  const history = inline && local && <button onClick={() => inline.openPrivate(local)}>Private history</button>;
  const select = (id: string) => {
    setBrowsing(false);
    if (inline) inline.select(id);
    else { setChannel(id); setActive(undefined); }
  };
  const status = offline ? "Collaboration offline" : "Connecting…";
  if (!data && inline) return <>
    {inline.bindings.map(b => inline.rows[b.channel] && createPortal(<div className="mp-group">{status}</div>, inline.rows[b.channel]!, b.channel))}
    {inline.active && <div className="mp-empty">{status} {history}</div>}
  </>;
  if (!data) return <div className="mp-screen">Connecting to {instance ?? "Urby"}…</div>;
  function checkMentions(scope: Room | Thread, ids: string[]) {
    const target = ids.find(id => !scope.people.includes(id));
    if (target) {
      setPanel({ id: scope.id, target });
      throw new Error("Message unsent. Check participants and send again.");
    }
  }
  async function verifyExecution(textWorker = false) {
    const api = link.api;
    if (!execution || !api || !(await readGrants(me)).some(g => g.id === execution.id && g.base === execution.base))
      throw new Error("Environment unavailable. Check your access.");
    const health = await api.health();
    if (health.owner !== me || health.workspace !== space.id || health.home !== execution.home)
      throw new Error("Environment access changed.");
    if (health.projectProtocol !== 2 || typeof health.providerChanged !== "boolean") throw new Error(updateEnvironment);
    if (textWorker && health.providerChanged) throw new Error("Provider account changed. Check your Codex login.");
    return api;
  }
  async function delivery(scope: unknown[]) {
    const attempt = await projectDelivery([space.id, me, ...scope]);
    if (attempt.thread) {
      const result = await request<{ threads: Thread[] }>(token, path + "/threads");
      const existing = result.threads.find(t => t.id === attempt.thread);
      if (existing?.channel) {
        if (existing.activity === "done" || existing.activity === "unavailable") attempt.delivered();
        setActive({ kind: "live", name: "shared-" + existing.id }, existing.channel);
      }
      throw new Error("Already submitted. Check project history before sending again.");
    }
    return attempt;
  }
  const multi: Multiplayer = {
    instance, workspaceOwner: space.role === "owner",
    canMove: !!data?.canMove,
    async move(thread, local) {
      const target = localRooms.find(r => r.local === local);
      if (!target || !data?.canMove) throw new Error("Check your channel permissions.");
      await request(token, path + "/threads/" + thread.id, {
        moveTo: target.id, from: thread.channel, version: thread.version,
      });
      await sync();
    },
    sessionServer(name) {
      const thread = threads.get(name);
      if (!thread?.project || thread.owner !== me) return;
      const pin = readLocal(key("project", thread.id));
      return pin ? grantName(grants, pin) : undefined;
    },
    attachments, nextExecution: override || preferred,
    destination: ownProject ? execution?.destination : undefined,
    pinSaved(thread, pinned) {
      writeLocal(pinKey(thread), pinned ? "1" : "");
      setRevision(n => n + 1);
    },
    me, people, blocked, account: personTag(people.find(p => p.id === me)!, people), workspace: space.name, rooms: localRooms, threads, notice, canCreate: !inline && space.role === "owner",
    channelSettings(local) {
      const room = roomFor(local);
      if (room) setPanel({ id: room.id, settings: true });
    },
    runSelect: hosted ? undefined : (value, change) => <ProjectSelect grants={grants} preferred={preferred} value={value} change={change}/>,
    async create(name, visibility, choice) {
      name = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      if (!name || name.length > 40) throw new Error("Use 1–40 letters, numbers or hyphens.");
      const r = await request<{ id: string }>(token, path + "/channels", { name, visibility });
      if (choice) change(key("channel", r.id), choice);
      await sync();
      return r;
    },
    archived,
    archive(name) {
      const thread = threads.get(name);
      if (!thread?.channel) return;
      localStorage.setItem(archiveKey(thread), lastSeq(thread));
      if (current?.id === thread.id && name !== "shared-" + thread.id) setActive(undefined);
      setRevision(n => n + 1);
    },
    async projectTicket(channel, kind, selected, prompt, parent) {
      const api = await verifyExecution();
      if (!parent && (readLocal(key("channel", channel)) || readLocal(defaultKey) || only?.grant.id) !== execution?.id)
        throw new Error("Run on changed. Check your destination before sending.");
      await api.checkProject(kind, selected);
      if (api !== await verifyExecution()) throw new Error("Environment changed. Check your access.");
      const model = projectModel(kind, selected);
      const attempt = await delivery(["launch", channel, model, prompt, parent?.id]);
      const result = await request<{id: string; ticket: string}>(token, path + "/threads", {
        channel, model, prompt, requestId: attempt.requestId,
        ...(parent && { parent: parent.id, version: parent.version }),
      });
      if (!result.ticket) throw new Error("Project delivery unavailable. Check the channel.");
      attempt.reserved(result.id);
      starting.current.add("shared-" + result.id);
      writeLocal(key("project", result.id), execution!.id);
      return { ...result, delivered: attempt.delivered };
    },
    manageAccount: provider => {
      if (execution) (inline?.openAccounts ?? openAccounts)?.({ environment: execution.id, provider });
    },
    switchModel: continueWith,
    resumeProject: link.api && daemon?.projectResume && ownProject && !localProject ? async t => {
      const api = await verifyExecution();
      const { threads } = await request<{threads: Thread[]}>(token, path + "/threads");
      const original = threads.find(item => item.id === t.id);
      if (!original?.channel || original.owner !== me || original.version !== t.version ||
          original.channel !== t.channel || original.activity !== "done" || api !== await verifyExecution())
        throw new Error("Check the session and your original environment before resuming.");
      await api.resumeProject(t.id);
    } : undefined,
    async modelAdvice(job, writer, project) {
      if (blocked || offline || !selected || !execution) throw new Error(blocked || "Check channel access.");
      const api = await verifyExecution();
      const checkDestination = () => {
        const id = project ? readLocal(key("project", project)) :
          readLocal(overrideKey) || readLocal(defaultKey) || only?.grant.id;
        if (id !== execution.id) throw new Error("Run on changed. Check your destination.");
      };
      checkDestination();
      if (project) {
        if (!ownProject || current.id !== project || !data.handoffs || current.activity !== "done" ||
            current.people.some(id => !current.inherited.includes(id)))
          throw new Error("Check the original session and participants before switching.");
        const { threads } = await request<{ threads: Thread[] }>(token, path + "/threads");
        if (!threads.some(t => t.id === project && t.version === current.version && t.owner === me && t.channel === current.channel))
          throw new Error("Session access changed.");
        await multi.checkProject(current);
      } else {
        const { channels } = await request<{ channels: Room[] }>(token, path + "/channels");
        if (!channels.some(r => r.id === selected.id && r.people.includes(me))) throw new Error("Channel access changed.");
      }
      const answer = await eligibleAdvice(await api.modelAdvice(job, writer), job, (kind, model) => api.checkProject(kind, model));
      if (api !== await verifyExecution()) throw new Error("Environment access changed.");
      checkDestination();
      return answer;
    },
    async checkProject(t) {
      if (!localProject || localProject.project !== t.id) throw new Error("Reopen the original project.");
      const api = await verifyExecution();
      await api.checkProject(localProject.kind, undefined, localProject);
      if (api !== await verifyExecution()) throw new Error("Environment changed. Check your access.");
    },
    async continueProject(t, text) {
      await multi.checkProject(t);
      const attempt = await delivery(["input", t.id, text]);
      const result = await request<{ticket: string}>(token, path + "/threads/" + t.id,
        { version: t.version, role: "project-prompt", text, requestId: attempt.requestId });
      if (!result.ticket) throw new Error("Project delivery unavailable. Check the channel.");
      attempt.reserved(t.id);
      return { ticket: result.ticket, delivered: attempt.delivered };
    },
    async executionChannel(id) {
      if (id !== "private" && !roomFor(id)) throw new Error("Channel access changed.");
      // The project ticket binds the thread to its audience. No daemon
      // channel is created or matched by the collaboration channel's name.
      return "general";
    },
    async start(id) {
      const room = roomFor(id);
      if (!room) return;
      try {
        const t = await request<{ id: string }>(token, path + "/threads", { channel: room.id });
        // A newer socket refresh can supersede this sync before the thread appears.
        const name = "shared-" + t.id;
        starting.current.add(name);
        await sync();
        setBrowsing(false);
        if (!inline) setChannel(id);
        setActive({ kind: "live", name }, room.id);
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
      if (t.project && t.owner === me) throw new Error("Reopen the original project environment to continue.");
      if (routes.length > 1) throw new Error("Start a project with @astra in the channel to use this environment.");
      if (execution) await verifyExecution(true);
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
  const unsupported = () => notice("This action isn’t available in a shared discussion.");
  async function continueWith(t: Thread, choice: SwitchModelOption) {
    if (!data?.handoffs) throw new Error("Update the collaboration service to switch models.");
    if (t.activity !== "done" || t.people.some(id => !t.inherited.includes(id)))
      throw new Error("Finish the current turn and check channel participants before switching models.");
    if (!t.channel || !localProject || localProject.project !== t.id)
      throw new Error("Reopen the original session to switch models.");
    if (sending) throw new Error("A session is already starting.");
    setSending(true);
    try {
      const { kind, model, label } = choice;
      const api = await verifyExecution();
      const prompt = "Continue with " + label + " from " + t.project;
      // Deliberately use shared messages only. No local transcript, files or terminal.
      const context = t.messages.filter(m => m.role === "project-prompt" || m.role === "project-reply")
        .map(m => m.role + ": " + m.text).join("\n").slice(-12000);
      const result = await multi.projectTicket(t.channel, kind, model, prompt, t);
      await api.createSession({ dir, kind, model, ticket: result.ticket,
        prompt: prompt + ". Pick up the work using this shared history:\n" + context });
      result.delivered();
      setActive({ kind: "live", name: "shared-" + result.id });
    } finally { setSending(false); }
  }

  const Sidebar = inline ? WorkspaceSidebar : ChannelSidebar;
  const sidebar = (binding?: Binding) => <Sidebar mode="workspace" embedded={!!inline} threadsOnly={!!binding?.local}
        onlyChannel={binding?.channel} inactive={!!binding && inline?.active?.channel !== binding.channel}
        link={link} dir={dir} multiServer={false} activeChannelId={visibleChannel}
        activeThread={show} conversations={[]} onSelectChannel={select} onOpenThread={openThread}
        onRefreshConvs={() => {}} onNewSessionInChannel={multi.start}
        onArchiveSession={s => actions.current.archiveSession(s)} onTogglePinSession={s => actions.current.togglePinSession(s)}
        onMoveSessionToChannel={(s, id) => actions.current.moveSessionToChannel(s, id)} onNotice={notice}/>;
  const center = awaitingProject ? <div className="mp-empty" role="status">Starting project…</div> : !show && !selected ? <div className="mp-empty">
          <h2>{threads.size ? "Choose a session" : "No channels or sessions yet"}</h2>
          <p>{threads.size ? "Open a conversation from Sessions in the sidebar." : "Channels and sessions will appear here when someone adds you."}</p>
          <button className="ch-topbar-btn" onClick={settings}>Workspace</button>
        </div> : <WorkspaceCenter key={link.id} link={link} dir={dir} channelId={visibleChannel} activeThread={show} front={front} conversations={[]}
          loadingConvs={false} onRefreshConvs={() => {}} onSelectChannel={select}
          onOpenThread={(ref, id) => {
            if (ref.kind === "live" && archived.has(ref.name)) localStorage.removeItem(archiveKey(threads.get(ref.name)!));
            openThread(ref, id);
          }}
          onBackToChannel={() => setActive(undefined)} onOpenPath={unsupported} onOpenPort={unsupported} onOpenUrl={unsupported}
          onModels={unsupported} onNotice={notice} actions={actions}
          workbenchControls={<>
            {show && inline && local && <button className="ch-topbar-btn" aria-label="Private history"
              title="Private history" onClick={() => inline.openPrivate(local)}><Icon name="lock" /></button>}
            {current?.parent && <button className="ch-topbar-btn" title="Previous session" aria-label="Previous session"
              onClick={() => setActive({ kind: "live", name: "shared-" + current.parent })}><Icon name="clock" /></button>}
            {scope && <button className="ch-topbar-btn mp-people" aria-label={"Participants · " + scope.people.length}
              title="Participants" onClick={() => setPanel({ id: scope.id })}>
              <Icon name="person" />{scope.people.length}
            </button>}
            {inline ? inline.controls : <button className="ch-topbar-btn mp-workspace" onClick={settings}>Workspace</button>}
          </>}/>;
  const picker = selected && !show && (routes.length > 0 || !!override || !!preferred) &&
    <button className="ch-topbar-btn" onClick={() => setChoosing(true)}>My AI environment</button>;

  return <MultiplayerContext.Provider value={multi}>
    {choosing && selected && <Dialog ariaLabel="My AI environment" className="mp-card" onClose={() => setChoosing(false)}>
      <h2>My AI environment</h2>
      <p>Only your new project sessions on this device use these choices. Existing sessions and channel access stay the same.</p>
      <ProjectSelect workspace grants={grants} preferred={preferred} value={preferred} change={v => change(defaultKey, v)}/>
      <ProjectSelect channel grants={grants} preferred={preferred} value={override} change={v => change(overrideKey, v)}/>
      <button onClick={() => setChoosing(false)}>Done</button>
    </Dialog>}
    {inline ? <>
      {inline.bindings.map(b => inline.rows[b.channel] && createPortal(sidebar(b), inline.rows[b.channel]!, b.channel))}
      {inline.active && !selected && <div className="mp-empty">{status} {history}</div>}
      {inline.active && selected && <>
        {!show && <div className="mp-audience">
          <span>{selected?.visibility === "public" ? "Everyone in " + space.name :
            scope?.people.length === 1 && scope.people[0] === me ? "Only you" :
            people.filter(p => scope?.people.includes(p.id)).map(p => memberName(p, people)).join(", ")}
            {" · Posting as "}{multi.account}{" · "}
            {execution ? "Shared projects run on " + execution.destination + " · " + (blocked || "Project prompts and replies are shared") :
              "Messages only · " + (override || preferred ? grantName(grants, override || preferred) + " · " : "") + blocked}</span>
          {picker}
          {history}
        </div>}
        {center}
      </>}
    </> : <>
    <div className="wb-channels" data-browsing={browsing || undefined}>
      {sidebar()}
      <div className="wb-center">{center}</div>
    </div>
    <div className="mp-status">
      {hosted && <button className="ch-topbar-btn mp-browse" aria-expanded={browsing}
        onClick={() => setBrowsing(!browsing)}>{browsing ? "Back" : "Channels"}</button>}
      {picker}{instance ?? (projectPort ? "Blimp" : "Blimp Dev")} · {execution?.destination ?? space.name} · {people.find(p => p.id === me)?.name}
      {browser ? loginState === "ready" ? " · Your Codex · Shared threads only" : " · Messages only" :
        !execution ? " · Messages only · Unconfigured · Ask your operator to connect this Mac" :
        !link.api ? daemon?.error ? " · Disconnected · Check Multiplayer in Settings" : " · Connecting to private execution…" :
        " · Private execution connected · " + (blocked || "Ready")}
      {browser && loginState === "login" && <button className="ch-topbar-btn" disabled={startingLogin} onClick={async () => {
        setStartingLogin(true);
        try {
          const result = await request<BrowserAccess>(token, path + "/codex", {});
          setLoginState(result.state);
          if (result.code && result.url) setChallenge(result);
        } catch (e) { notice(errorText(e)); }
        finally { setStartingLogin(false); }
      }}>{startingLogin ? "Connecting…" : "Sign in to Codex"}</button>}
      {link.api && loginState === "login" && <button className="ch-topbar-btn"
        onClick={() => multi.manageAccount("codex")}>Sign in to Codex</button>}
    </div>
    {browser && challenge && <div className="mp-screen"><div className="mp-card" role="dialog" aria-label="Codex sign-in">
      <h2>Sign in to your Codex</h2>
      <p>Use this code for {multi.account} on the OpenAI sign-in page. Keep it private.</p>
      <strong style={{ userSelect: "all" }}>{challenge.code}</strong>
      <a className="mp-tag" href={challenge.url} target="_blank" rel="noopener noreferrer">Open Codex sign-in</a>
      <p>Return here after signing in. Your draft stays in this thread.</p>
      <button onClick={() => setChallenge(undefined)}>Close</button>
    </div></div>}
    </>}
    {panelScope && panel?.id === panelScope.id && <Participants key={panel.id} scope={panelScope}
      room={panelThread ? selected : panelScope} people={people} settings={panel.settings}
      invite={panel.settings && !panelThread && <WorkspaceInvite space={space} token={token}/>}
      me={me} target={panel.target} manage={panelThread ? panelScope.owner === me : space.role === "owner"}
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
