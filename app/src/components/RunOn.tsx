import { ModelAdvice } from "./ModelAdvice";
import { useState } from "react";
import type { Channel } from "../lib/api";
import { channelsForWorkspace, sessionChannelId, workspaceSessions } from "../lib/channels";
import { errorText, type ServerLink } from "../lib/connection";
import { workspaceDisplayName } from "../lib/home";
import { destination, folderKey, folderOf, knownChannels, preference, prepareChannel, resolveRun, saveRun, type Binding, type Folder } from "../lib/runOn";
import { tabKey, type Tab } from "../lib/tabs";
import type { Discussion } from "./ChannelSidebar";

export type Locations = {
  folders: Folder[];
  links: Map<string, ServerLink>;
  bindings: Binding[];
  discussions: Record<string, Discussion[]>;
};

function catalogFor(loc: Locations, home: Folder) {
  const link = loc.links.get(home.server);
  return link?.channels ? channelsForWorkspace(link.channels, home.dir) : knownChannels(home) ?? channelsForWorkspace(null, home.dir);
}

function channelSessions(loc: Locations, folder: Folder, id: string) {
  const link = loc.links.get(folder.server);
  return workspaceSessions(link?.sessions ?? [], folder.dir).filter(s =>
    sessionChannelId(s, link?.channels ?? null, folder.dir) === id);
}

export function privateRoute(loc: Locations, folder: Folder, id: string) {
  const binding = loc.bindings.find(b => folderKey(b.target) === folderKey(folder) && b.local.id === id);
  const home = binding?.source ?? folder;
  const catalog = catalogFor(loc, home);
  const channel = catalog.find(c => c.id === (binding?.channel.id ?? id)) ?? binding?.channel;
  const next = destination(home, channel?.id ?? id);
  const target = loc.links.get(next.server);
  const { blocked } = resolveRun(next, loc.links);
  return { home, channel, next, target, blocked, binding };
}

function label(loc: Locations, folder: Folder) {
  return loc.links.get(folder.server)?.name ?? folder.name;
}

export function RunSelect({ loc, home, value, change, workspace, title }: {
  loc: Locations; home: Folder; value?: Folder; change: (folder?: Folder) => void; workspace?: boolean; title: string;
}) {
  const choices = [home, ...loc.folders.filter(f => f.server !== home.server)];
  if (value && !choices.some(f => folderKey(f) === folderKey(value))) choices.push(value);
  const inherited = destination(home);
  const selected = value ?? inherited;
  const titleText = label(loc, selected) + " · " + selected.dir;
  const onlyChoice = workspace && choices.length === 1;
  return <label className="run-select"><span>{title}</span>
    <select title={titleText} disabled={onlyChoice} aria-label={title} value={value ? folderKey(value) : ""} onChange={e => change(choices.find(f => folderKey(f) === e.target.value))}>
      {!workspace && <option value="">{label(loc, inherited)} (default)</option>}
      {choices.map(f => {
        const offline = loc.links.get(f.server)?.status !== "connected";
        return <option key={folderKey(f)} value={folderKey(f)} disabled={offline}>
          {label(loc, f)}{choices.some(other => other !== f && label(loc, other) === label(loc, f)) && " · " + f.dir}{offline && " (offline)"}
        </option>;
      })}
    </select>
  </label>;
}

export function RunOverview({ loc, tabs, selected, channelId, discussion, workspaceOnly }: {
  loc: Locations; tabs: Tab[]; selected?: Tab; channelId?: string; discussion?: string; workspaceOnly?: boolean;
}) {
  const current = selected?.dir && loc.links.get(selected.server);
  const physical = current && selected?.dir ? folderOf(current, selected.dir) : undefined;
  const chosen = physical && privateRoute(loc, physical, workspaceOnly ? "general" : channelId ?? selected?.channelId ?? "general");
  const first = chosen ? folderKey(chosen.home) : "";
  const folders = chosen ? [chosen.home, ...loc.folders.filter(f => folderKey(f) !== first)] : loc.folders;
  const [inspected, inspect] = useState("");
  const home = folders.find(f => folderKey(f) === inspected) ?? folders[0];
  if (!home) return <p className="settings-note">Open a folder to choose where new sessions run.</p>;
  const workspaceName = (f: Folder) => workspaceDisplayName(f.dir, loc.links.get(f.server)?.home ?? "");
  const link = loc.links.get(home.server);
  const tab = tabs.find(t => t.server === home.server && t.dir === home.dir);
  const rows = tab ? loc.discussions[tabKey(tab)] ?? [] : [];
  const active = folderKey(home) === first;
  const channels = [...catalogFor(loc, home)];
  const focus = active && !workspaceOnly ? (discussion ? rows.find(r => r.channel === discussion)?.local : chosen?.channel?.id) : undefined;
  if (active && chosen?.channel && !channels.some(c => c.id === chosen.channel?.id)) channels.push(chosen.channel);
  const preferred = destination(home);
  const name = label(loc, home);
  const status = link?.status ?? "unavailable";
  const thread = active && !workspaceOnly && !discussion && (!channelId || channelId === selected?.channelId) ? selected?.activeThread : undefined;
  const pinned = thread && physical && resolveRun(preferred, loc.links, physical);
  const shared = (row: Discussion) => <div key={row.channel} className="run-discussion">
    <strong>Channel discussion · Urby · #{row.name ?? "connecting"}</strong>
    <div>{row.audience ?? "Checking access…"}</div>
    {row.runOn}
  </div>;
  return <div className="run-workspace" key={folderKey(home)}>
    <div className="run-heading">
      {folders.length === 1 ? <strong>{workspaceName(home)}</strong> :
        <select aria-label="Workspace" value={folderKey(home)} onChange={e => inspect(e.target.value)}>
          {folders.map(f => <option key={folderKey(f)} value={folderKey(f)}>
            {workspaceName(f)} on {label(loc, f)}
            {folders.some(other => other !== f && label(loc, other) === label(loc, f) && workspaceName(other) === workspaceName(f)) && " · " + f.dir}
          </option>)}
        </select>}
      <span className="run-connection" data-online={status === "connected"}>{status}</span>
    </div>
    <div className="run-files">Workspace files · <b>{name}</b><span>{home.dir}</span></div>
    {thread && pinned && <div className="run-current">Current session · <b>{label(loc, pinned.folder)}</b>
      {focus && <span> in #{channels.find(c => c.id === focus)?.name}</span>}
      {pinned.blocked && <div role="status">{pinned.blocked}</div>}
    </div>}
    <RunSelect loc={loc} title="Workspace default" workspace home={home} value={preferred} change={f => saveRun(home, f)} />
    {folderKey(preferred) !== folderKey(home) && <div className="run-path">{preferred.dir}</div>}
    {rows.filter(r => r.channel === discussion).map(shared)}
    <div className="run-columns"><span>Private channels on {name}</span><span>New sessions</span></div>
    {channels.sort((a,b) => Number(b.id === focus) - Number(a.id === focus)).map(c => {
      const { next, blocked, binding } = privateRoute(loc, home, c.id);
      if (binding) return <div className="run-channel" key={c.id}>#{c.name} · Private sessions for #{binding.channel.name} on {binding.source.name}</div>;
      const row = rows.find(r => r.local === c.id);
      const override = preference(home, c.id);
      const copies = loc.bindings.filter(b => folderKey(b.source) === folderKey(home) && b.channel.id === c.id);
      return <div className="run-channel" key={c.id} aria-current={c.id === focus ? "location" : undefined}>
        <RunSelect loc={loc} title={"#" + c.name} home={home} value={override} change={f => saveRun(home, f, c.id)} />
        {override && folderKey(next) !== folderKey(home) && folderKey(next) !== folderKey(preferred) && <div className="run-path">{next.dir}</div>}
        {blocked && <div role="status">{blocked}</div>}
        {copies.length > 0 && <details><summary>Session locations</summary>
          {[{ target: home, local: c }, ...copies].map(({ target, local }) =>
            channelSessions(loc, target, local.id).map(s => <div key={folderKey(target) + s.name}>
              {s.localTitle || s.title || s.name} · {label(loc, target)}
              {pinned && folderKey(pinned.folder) === folderKey(target) && thread?.kind === "live" && thread.name === s.name && " · Selected"}
            </div>))}
        </details>}
        {row && row.channel !== discussion && shared(row)}
      </div>;
    })}
    {rows.filter(r => !r.local && r.channel !== discussion).map(shared)}
    <p className="settings-note">Changes apply to new sessions. Files and existing sessions stay where they are.
      {folders.every(f => f.server === home.server) && " Open a folder on another server to add it here."}</p>
  </div>;
}

export function RunGate({ loc, folder, id, open }: {
  loc: Locations; folder: Folder; id: string; open: (f: Folder, c: Channel) => void;
}) {
  const { home, channel, next, target, blocked } = privateRoute(loc, folder, id);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function prepare() {
    if (!target || !channel || busy) return;
    setBusy(true);
    try {
      const local = await prepareChannel(home, channel, next, target);
      open(next, local);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <div className="run-gate">
    <b>New sessions run on {label(loc, next)}</b> · Only you
    <div className="run-path">{next.dir}</div>
    {blocked || !channel ? <div role="status">{blocked || "Channel unavailable. Check access."}</div> :
      <button className="primary" disabled={busy} onClick={prepare}>Open private channel on {label(loc, next)}</button>}
    {!blocked && channel && target && <ModelAdvice link={target} dir={next.dir}/>}
    <div>History and drafts stay here. A separate private channel opens in the selected folder.</div>
    {error && <div role="alert">{error}</div>}
  </div>;
}

export function RemoteHistory({ loc, home, channel, open }: {
  loc: Locations; home: Folder; channel: Channel; open: (binding: Binding, session?: string) => void;
}) {
  return <>{loc.bindings.filter(b => folderKey(b.source) === folderKey(home) && b.channel.id === channel.id).map(b => {
    const link = loc.links.get(b.target.server);
    const sessions = channelSessions(loc, b.target, b.local.id);
    return <div className="run-history" key={folderKey(b.target)}>
      <button disabled={!link} onClick={() => open(b)}>History · {label(loc, b.target)} {link?.status !== "connected" && "· offline"}</button>
      {sessions.map(s => <button key={s.name} onClick={() => open(b, s.name)}>{s.localTitle || s.title || s.name} · {link?.name}</button>)}
    </div>;
  })}</>;
}
