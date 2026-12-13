// Workspace channels and thread-to-channel / pin bindings:
// stored in <socket dir>/channels.json (mode 0600, atomic rename).
// Every workspace virtually has `#general` (id "general") first; custom channels get immutable
// ids ("ch_<8hex>") and mutable normalized slugs so renames never rewrite bindings.

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "./files";
import { blimpDir, isSafeName, realDir } from "./sessions";

export const GENERAL_CHANNEL_ID = "general";
export const GENERAL_CHANNEL: Channel = { id: GENERAL_CHANNEL_ID, name: "general", createdAt: 0 };

export type Channel = {
  id: string;
  name: string;
  createdAt: number;
};

export type WorkspaceChannels = {
  channels: Channel[];
  order?: string[];
};

export type ThreadBinding = {
  workspace: string;
  channelId: string;
  pinned?: true;
  pinnedAt?: number;
  updatedAt: number;
};

export type CoordinatorMeta = {
  workspace: string;
  channelId: string;
  model?: string;
  updatedAt: number;
};

export type ChannelsStore = {
  workspaces: Record<string, WorkspaceChannels>;
  bindings: Record<string, ThreadBinding>;
  coordinators?: Record<string, CoordinatorMeta>;
};

export type SessionObservation = {
  workspace: string;
  name: string;
  sessionId?: string;
  segmentIds?: string[];
};

const MAX_NON_PINNED = 2000;
const UUID_RE = /^[0-9a-f-]{36}$/;
const CHANNEL_ID_RE = /^ch_[0-9a-f]{8}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const channelsFile = () => join(blimpDir(), "channels.json");

export function isValidThreadKey(key: unknown): key is string {
  if (typeof key !== "string") return false;
  if (UUID_RE.test(key)) return true;
  return key.startsWith("name:") && isSafeName(key.slice(5));
}

export function isValidCoordinatorKey(key: unknown): key is string {
  return typeof key === "string" && !FORBIDDEN_KEYS.has(key) && key.startsWith("coord-") && isSafeName(key);
}

export function normalizeChannelName(raw: unknown): string {
  if (typeof raw !== "string") throw new HttpError(400, "channel name must be text");
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/^#+/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug || !SLUG_RE.test(slug)) {
    throw new HttpError(400, "channel name must be 1 to 40 lowercase letters, digits, or hyphens");
  }
  if (slug === GENERAL_CHANNEL_ID) {
    throw new HttpError(400, '"general" is reserved');
  }
  return slug;
}

const emptyStore = (): ChannelsStore => ({ workspaces: {}, bindings: {} });

export function readChannels(file = channelsFile()): ChannelsStore {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyStore();
    const workspaces: Record<string, WorkspaceChannels> = {};
    if (raw.workspaces && typeof raw.workspaces === "object" && !Array.isArray(raw.workspaces)) {
      for (const [ws, entry] of Object.entries(raw.workspaces as Record<string, any>)) {
        if (!ws || FORBIDDEN_KEYS.has(ws)) continue;
        if (!entry || typeof entry !== "object" || Array.isArray(entry) || !Array.isArray(entry.channels)) continue;
        const channels: Channel[] = [];
        for (const c of entry.channels) {
          if (
            c &&
            typeof c === "object" &&
            !Array.isArray(c) &&
            typeof c.id === "string" &&
            CHANNEL_ID_RE.test(c.id) &&
            typeof c.name === "string" &&
            SLUG_RE.test(c.name) &&
            c.name !== GENERAL_CHANNEL_ID &&
            typeof c.createdAt === "number" &&
            Number.isFinite(c.createdAt)
          ) {
            channels.push({ id: c.id, name: c.name, createdAt: c.createdAt });
          }
        }
        const order = Array.isArray(entry.order)
          ? entry.order.filter((id: unknown): id is string => typeof id === "string" && CHANNEL_ID_RE.test(id))
          : undefined;
        workspaces[ws] = { channels, ...(order?.length ? { order } : {}) };
      }
    }
    const bindings: Record<string, ThreadBinding> = {};
    if (raw.bindings && typeof raw.bindings === "object" && !Array.isArray(raw.bindings)) {
      for (const [key, b] of Object.entries(raw.bindings as Record<string, any>)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        if (!isValidThreadKey(key) || !b || typeof b !== "object" || Array.isArray(b)) continue;
        if (typeof b.workspace !== "string" || !b.workspace) continue;
        if (typeof b.channelId !== "string" || (b.channelId !== GENERAL_CHANNEL_ID && !CHANNEL_ID_RE.test(b.channelId))) {
          continue;
        }
        if (typeof b.updatedAt !== "number" || !Number.isFinite(b.updatedAt)) continue;
        bindings[key] = {
          workspace: b.workspace,
          channelId: b.channelId,
          ...(b.pinned === true ? { pinned: true as const } : {}),
          ...(typeof b.pinnedAt === "number" && Number.isFinite(b.pinnedAt) ? { pinnedAt: b.pinnedAt } : {}),
          updatedAt: b.updatedAt,
        };
      }
    }
    const coordinators: Record<string, CoordinatorMeta> = {};
    if (raw.coordinators && typeof raw.coordinators === "object" && !Array.isArray(raw.coordinators)) {
      for (const [key, m] of Object.entries(raw.coordinators as Record<string, any>)) {
        if (FORBIDDEN_KEYS.has(key) || !isValidCoordinatorKey(key)) continue;
        if (!m || typeof m !== "object" || Array.isArray(m)) continue;
        if (typeof m.workspace !== "string" || !m.workspace) continue;
        if (typeof m.channelId !== "string" || (m.channelId !== GENERAL_CHANNEL_ID && !CHANNEL_ID_RE.test(m.channelId))) {
          continue;
        }
        if (typeof m.updatedAt !== "number" || !Number.isFinite(m.updatedAt)) continue;
        coordinators[key] = {
          workspace: m.workspace,
          channelId: m.channelId,
          ...(typeof m.model === "string" && m.model ? { model: m.model } : {}),
          updatedAt: m.updatedAt,
        };
      }
    }
    return {
      workspaces,
      bindings,
      ...(Object.keys(coordinators).length ? { coordinators } : {}),
    };
  } catch {
    return emptyStore();
  }
}

export function saveChannels(store: ChannelsStore, file = channelsFile()): void {
  const pinned: [string, ThreadBinding][] = [];
  const regular: [string, ThreadBinding][] = [];
  for (const entry of Object.entries(store.bindings)) {
    if (entry[1].pinned) pinned.push(entry);
    else regular.push(entry);
  }
  const keptRegular = regular.sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_NON_PINNED);
  const coords =
    store.coordinators && Object.keys(store.coordinators).length > 0
      ? Object.fromEntries(Object.entries(store.coordinators).filter(([k]) => isValidCoordinatorKey(k)))
      : undefined;
  const trimmed: ChannelsStore = {
    workspaces: store.workspaces,
    bindings: Object.fromEntries([...pinned, ...keptRegular]),
    ...(coords && Object.keys(coords).length > 0 ? { coordinators: coords } : {}),
  };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(trimmed), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

function getWorkspaceEntry(store: ChannelsStore, ws: string): WorkspaceChannels | undefined {
  return Object.hasOwn(store.workspaces, ws) ? store.workspaces[ws] : undefined;
}

function getBinding(store: ChannelsStore, key: string): ThreadBinding | undefined {
  return Object.hasOwn(store.bindings, key) ? store.bindings[key] : undefined;
}

export function workspaceChannelsFor(store: ChannelsStore, workspace: string): Channel[] {
  const ws = realDir(workspace);
  const entry = getWorkspaceEntry(store, ws);
  if (!entry || !entry.channels.length) return [GENERAL_CHANNEL];
  const byId = new Map(entry.channels.map((c) => [c.id, c]));
  const ordered: Channel[] = [];
  for (const id of entry.order ?? []) {
    const ch = byId.get(id);
    if (ch) {
      ordered.push(ch);
      byId.delete(id);
    }
  }
  for (const ch of entry.channels) {
    if (byId.has(ch.id)) ordered.push(ch);
  }
  return [GENERAL_CHANNEL, ...ordered];
}

export function hasChannel(store: ChannelsStore, workspace: string, channelId: string): boolean {
  if (channelId === GENERAL_CHANNEL_ID) return true;
  const ws = realDir(workspace);
  return !!getWorkspaceEntry(store, ws)?.channels.some((c) => c.id === channelId);
}

export function createChannel(workspace: string, rawName: unknown, file = channelsFile(), now = Date.now()): Channel {
  const ws = realDir(workspace);
  const name = normalizeChannelName(rawName);
  const store = readChannels(file);
  const entry = getWorkspaceEntry(store, ws) ?? { channels: [] };
  if (entry.channels.some((c) => c.name === name)) {
    throw new HttpError(409, `channel #${name} already exists`);
  }
  let id = `ch_${randomBytes(4).toString("hex")}`;
  while (entry.channels.some((c) => c.id === id)) id = `ch_${randomBytes(4).toString("hex")}`;
  const ch: Channel = { id, name, createdAt: now };
  entry.channels.push(ch);
  if (entry.order) entry.order.push(id);
  store.workspaces[ws] = entry;
  saveChannels(store, file);
  return ch;
}

export function renameChannel(workspace: string, id: string, rawName: unknown, file = channelsFile()): Channel {
  if (id === GENERAL_CHANNEL_ID) throw new HttpError(400, "#general cannot be renamed");
  const ws = realDir(workspace);
  const name = normalizeChannelName(rawName);
  const store = readChannels(file);
  const entry = getWorkspaceEntry(store, ws);
  const target = entry?.channels.find((c) => c.id === id);
  if (!target) throw new HttpError(404, "no such channel");
  if (entry!.channels.some((c) => c.id !== id && c.name === name)) {
    throw new HttpError(409, `channel #${name} already exists`);
  }
  target.name = name;
  saveChannels(store, file);
  return target;
}

export function reorderChannels(workspace: string, order: unknown, file = channelsFile()): Channel[] {
  if (!Array.isArray(order) || !order.every((id) => typeof id === "string")) {
    throw new HttpError(400, "order must be a list of channel ids");
  }
  const ws = realDir(workspace);
  const store = readChannels(file);
  const entry = getWorkspaceEntry(store, ws);
  if (!entry) return [GENERAL_CHANNEL];
  const valid = new Set(entry.channels.map((c) => c.id));
  const seen = new Set<string>();
  const next: string[] = [];
  for (const id of order) {
    if (valid.has(id) && !seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  for (const c of entry.channels) {
    if (!seen.has(c.id)) next.push(c.id);
  }
  entry.order = next;
  saveChannels(store, file);
  return workspaceChannelsFor(store, ws);
}

export function deleteChannel(workspace: string, id: string, file = channelsFile()): void {
  if (id === GENERAL_CHANNEL_ID) throw new HttpError(400, "#general cannot be deleted");
  const ws = realDir(workspace);
  const store = readChannels(file);
  const entry = getWorkspaceEntry(store, ws);
  if (!entry || !entry.channels.some((c) => c.id === id)) throw new HttpError(404, "no such channel");
  entry.channels = entry.channels.filter((c) => c.id !== id);
  if (entry.order) entry.order = entry.order.filter((x) => x !== id);
  for (const b of Object.values(store.bindings)) {
    if (b.workspace === ws && b.channelId === id) {
      b.channelId = GENERAL_CHANNEL_ID;
    }
  }
  if (store.coordinators) {
    for (const [k, m] of Object.entries(store.coordinators)) {
      if (realDir(m.workspace) === ws && m.channelId === id) {
        delete store.coordinators[k];
      }
    }
    if (!Object.keys(store.coordinators).length) delete store.coordinators;
  }
  saveChannels(store, file);
}

export function setCoordinatorMeta(coordName: string, meta: CoordinatorMeta, file = channelsFile()): CoordinatorMeta {
  if (!isValidCoordinatorKey(coordName)) throw new HttpError(400, "invalid coordinator name");
  if (!meta || typeof meta.workspace !== "string" || !meta.workspace) throw new HttpError(400, "workspace is required");
  if (typeof meta.channelId !== "string" || (meta.channelId !== GENERAL_CHANNEL_ID && !CHANNEL_ID_RE.test(meta.channelId))) {
    throw new HttpError(400, "invalid channelId");
  }
  const ws = realDir(meta.workspace);
  const store = readChannels(file);
  const next: CoordinatorMeta = {
    workspace: ws,
    channelId: meta.channelId,
    ...(typeof meta.model === "string" && meta.model ? { model: meta.model } : {}),
    updatedAt: typeof meta.updatedAt === "number" && Number.isFinite(meta.updatedAt) ? meta.updatedAt : Date.now(),
  };
  store.coordinators = { ...(store.coordinators ?? {}), [coordName]: next };
  saveChannels(store, file);
  return next;
}

export function removeCoordinatorMeta(coordName: string, file = channelsFile()): boolean {
  if (!isValidCoordinatorKey(coordName)) return false;
  const store = readChannels(file);
  if (!store.coordinators || !Object.hasOwn(store.coordinators, coordName)) return false;
  delete store.coordinators[coordName];
  if (!Object.keys(store.coordinators).length) delete store.coordinators;
  saveChannels(store, file);
  return true;
}

export function bindThreadChannel(
  workspace: string,
  key: string,
  channelId: string,
  opts: { sessionName?: string } = {},
  file = channelsFile(),
  now = Date.now(),
): ThreadBinding {
  if (!isValidThreadKey(key)) throw new HttpError(400, "invalid thread key");
  const ws = realDir(workspace);
  const store = readChannels(file);
  if (!hasChannel(store, ws, channelId)) throw new HttpError(404, "no such channel");
  const existing = getBinding(store, key) ?? (opts.sessionName ? getBinding(store, `name:${opts.sessionName}`) : undefined);
  const next: ThreadBinding = {
    workspace: ws,
    channelId,
    ...(existing?.pinned ? { pinned: true as const, ...(existing.pinnedAt !== undefined && { pinnedAt: existing.pinnedAt }) } : {}),
    updatedAt: now,
  };
  store.bindings[key] = next;
  if (opts.sessionName && isSafeName(opts.sessionName)) {
    store.bindings[`name:${opts.sessionName}`] = { ...next };
  }
  saveChannels(store, file);
  return next;
}

export function setThreadPin(
  workspace: string,
  key: string,
  pinned: boolean,
  opts: { channelId?: string; sessionName?: string } = {},
  file = channelsFile(),
  now = Date.now(),
): ThreadBinding {
  if (!isValidThreadKey(key)) throw new HttpError(400, "invalid thread key");
  const ws = realDir(workspace);
  const store = readChannels(file);
  const existing = getBinding(store, key) ?? (opts.sessionName ? getBinding(store, `name:${opts.sessionName}`) : undefined);
  const channelId = opts.channelId ?? existing?.channelId ?? GENERAL_CHANNEL_ID;
  if (!hasChannel(store, ws, channelId)) throw new HttpError(404, "no such channel");
  const next: ThreadBinding = {
    workspace: ws,
    channelId,
    ...(pinned ? { pinned: true as const, pinnedAt: existing?.pinnedAt ?? now } : {}),
    updatedAt: now,
  };
  store.bindings[key] = next;
  if (opts.sessionName && isSafeName(opts.sessionName)) {
    store.bindings[`name:${opts.sessionName}`] = { ...next };
  }
  saveChannels(store, file);
  return next;
}

export function resolveBinding(
  store: ChannelsStore,
  workspace: string,
  keys: (string | undefined)[],
): { channelId: string; pinned?: true } {
  const ws = realDir(workspace);
  for (const k of keys) {
    if (!k) continue;
    const b = getBinding(store, k);
    if (!b) continue;
    const channelId = hasChannel(store, ws, b.channelId) ? b.channelId : GENERAL_CHANNEL_ID;
    return { channelId, ...(b.pinned ? { pinned: true as const } : {}) };
  }
  return { channelId: GENERAL_CHANNEL_ID };
}

// Copies a live session's name:<zmx> or prior segment binding onto its current sessionId so
// channel assignment and pin state survive startup races, model switches, and archival.
export function promoteBindings(observations: SessionObservation[], file = channelsFile(), now = Date.now()): boolean {
  if (!observations.length) return false;
  const store = readChannels(file);
  let dirty = false;
  for (const obs of observations) {
    if (!obs.sessionId || !UUID_RE.test(obs.sessionId)) continue;
    const ws = realDir(obs.workspace);
    const nameKey = isSafeName(obs.name) ? `name:${obs.name}` : undefined;
    const candidateKeys = [obs.sessionId, ...(nameKey ? [nameKey] : []), ...(obs.segmentIds ?? [])];
    let source: ThreadBinding | undefined;
    for (const k of candidateKeys) {
      const candidate = getBinding(store, k);
      if (candidate) {
        source = candidate;
        break;
      }
    }
    if (!source) continue;
    const channelId = hasChannel(store, ws, source.channelId) ? source.channelId : GENERAL_CHANNEL_ID;
    const cur = getBinding(store, obs.sessionId);
    if (!cur || cur.channelId !== channelId || !!cur.pinned !== !!source.pinned || cur.workspace !== ws) {
      store.bindings[obs.sessionId] = {
        workspace: ws,
        channelId,
        ...(source.pinned ? { pinned: true as const, ...(source.pinnedAt !== undefined && { pinnedAt: source.pinnedAt }) } : {}),
        updatedAt: now,
      };
      dirty = true;
    }
    if (nameKey) {
      const nc = getBinding(store, nameKey);
      if (!nc || nc.channelId !== channelId || !!nc.pinned !== !!source.pinned || nc.workspace !== ws) {
        store.bindings[nameKey] = { ...store.bindings[obs.sessionId] };
        dirty = true;
      }
    }
  }
  if (dirty) saveChannels(store, file);
  return dirty;
}
