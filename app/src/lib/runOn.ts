import type { Channel } from "./api";
import { channelsForWorkspace } from "./channels";
import type { ServerLink } from "./connection";
import { readLocal, writeLocal } from "./sessionLocal";

export type Folder = { server: string; name: string; dir: string };
export type Binding = { source: Folder; channel: Channel; target: Folder; local: Channel };

export const folderKey = (f: Folder) => JSON.stringify([f.server, f.dir]);
export const routeKey = (f: Folder, id?: string) => "blimp.runOn." + JSON.stringify([f.server, f.dir, id]);
export const folderOf = (link: ServerLink, dir: string): Folder => ({ server: link.key, name: link.name, dir });
export const chooseRun = (home: Folder, preferred?: Folder, override?: Folder) => override ?? preferred ?? home;

export function resolveRun(next: Folder, servers: ReadonlyMap<string, { status: string }>, current?: Folder) {
  const folder = current ?? next;
  const status = servers.get(folder.server)?.status;
  const blocked = status === "connected" ? "" : folder.name + " · " + (status || "access missing") + ". Reconnect or check access.";
  return { folder, blocked };
}

export function preference(home: Folder, id?: string): Folder | undefined {
  const raw = readLocal(routeKey(home, id));
  if (!raw) return;
  return JSON.parse(raw);
}

export function saveRun(home: Folder, folder?: Folder, id?: string) {
  writeLocal(routeKey(home, id), folder ? JSON.stringify(folder) : "");
  window.dispatchEvent(new Event("blimp-run-on"));
}

const bindingPrefix = "blimp.privateChannel.";
export function privateChannels(): Binding[] {
  return Object.keys(localStorage).filter(k => k.startsWith(bindingPrefix)).map(k => JSON.parse(readLocal(k)));
}

export function destination(home: Folder, id?: string) {
  return chooseRun(home, preference(home), id ? preference(home, id) : undefined);
}

// Cache names for Settings during a cold offline start. Only the live catalog
// can authorize navigation or a launch.
export function knownChannels(home: Folder, channels?: Channel[]) {
  const key = "blimp.channelNames." + folderKey(home);
  if (channels) writeLocal(key, JSON.stringify(channels));
  const saved = readLocal(key);
  return saved ? JSON.parse(saved) as Channel[] : undefined;
}

export async function checkFolder(link: ServerLink | undefined, target: Folder) {
  const api = link?.api;
  if (!api || link.status !== "connected" || link.key !== target.server) throw new Error(target.name + " is offline.");
  const health = await api.health();
  if (health.owner || health.workspace) throw new Error("Choose a personal connection instead of a project grant.");
  const listing = await api.fsList(target.dir);
  if ((listing.real ?? listing.path) !== target.dir || link.api !== api) throw new Error("Folder changed. Open it again.");
  return api;
}

// Allocate a separate private channel on first use. Never adopt a matching name,
// even after a timeout. Serialize preparation across windows of this profile.
export async function prepareChannel(source: Folder, channel: Channel, target: Folder, link: ServerLink) {
  const key = bindingPrefix + JSON.stringify([folderKey(source), channel.id, folderKey(target)]);
  const prepare = async () => {
    const api = await checkFolder(link, target);
    if (folderKey(destination(source, channel.id)) !== folderKey(target)) throw new Error("Run on changed. Check the destination.");
    const existing = readLocal(key);
    if (existing || folderKey(source) === folderKey(target)) {
      const expected = existing ? (JSON.parse(existing) as Binding).local : channel;
      const channels = channelsForWorkspace(await api.channels(target.dir), target.dir);
      const local = channels.find(c => c.id === expected.id && c.createdAt === expected.createdAt);
      if (!local) throw new Error("Channel missing on " + target.name + ". Check the folder and channel settings.");
      return local;
    }
    const local = await api.createChannel(target.dir, channel.name.slice(0, 31) + "-" + crypto.randomUUID().slice(0, 8));
    writeLocal(key, JSON.stringify({ source, channel, target, local }));
    window.dispatchEvent(new Event("blimp-run-on"));
    return local;
  };
  return navigator.locks ? navigator.locks.request(key, prepare) : prepare();
}
