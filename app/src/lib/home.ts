// Home's list (docs/DESIGN.md, "Home list"): every running session on every connected server, sorted under Needs
// you, Finished and not read, Working, Stopped by a limit, and the rest as "other". Which heading, and the words, are
// the inbox's rules (lib/inbox.ts), but for a turn that stopped on a usage limit: it waits for the reset, not for you.

import {
  ApiError,
  type ActivityConversation,
  type Api,
  type BotPost,
  type ChannelsState,
  type Conversation,
  type RecentFolder,
  type Session,
} from "./api";
import {
  channelsForWorkspace,
  convChannelId,
  convPinned,
  GENERAL_CHANNEL_ID,
  normalizeDir,
  sameDir,
  workspaceSessions,
} from "./channels";
import { baseName } from "./files";
import { newestFirst, oldestFirst, sessionLine, unreadDone, waitingLine, type InboxLine } from "./inbox";
import { lastActivity, sessionTitle, tildify } from "./sessions";
import type { Tab } from "./tabs";
import { place } from "./work";

// A server as Home reads it (a ServerLink is one). sessions: null until its first list arrives.
export type HomeServer = {
  key: string;
  name: string;
  home: string;
  status: string;
  sessions: Session[] | null;
  channels?: ChannelsState | null;
  botPosts?: BotPost[] | null;
};

/** Formats a workspace directory as "~" when it matches the server's home folder, else its folder name. */
export function workspaceDisplayName(dir: string, homeDir?: string): string {
  const normWs = normalizeDir(dir) || dir;
  if (homeDir && sameDir(dir, homeDir)) return "~";
  return baseName(normWs) || normWs;
}

function workspaceChannelLabel(
  workspace: string,
  channelId: string,
  channels?: ChannelsState | null,
  homeDir?: string,
): { channelName: string; workspaceName: string; where: string } {
  let channelName = channelId === GENERAL_CHANNEL_ID ? "general" : channelId;
  if (channelId !== GENERAL_CHANNEL_ID && channels?.workspaces) {
    const direct = channelsForWorkspace(channels, workspace).find((c) => c.id === channelId)?.name;
    if (direct) {
      channelName = direct;
    } else {
      for (const [ws, entry] of Object.entries(channels.workspaces)) {
        if (!sameDir(ws, workspace)) continue;
        const found = entry?.channels?.find((c) => c.id === channelId)?.name;
        if (found) {
          channelName = found;
          break;
        }
      }
    }
  }
  const workspaceName = workspaceDisplayName(workspace, homeDir);
  return {
    channelName,
    workspaceName,
    where: `${workspaceName} · #${channelName}`,
  };
}

/** Formats a channel coordinator's workspace + `#channel` label and clean title for Home rows and notifications. */
export function coordinatorLabel(
  coordinator: NonNullable<Session["coordinator"]>,
  channels?: ChannelsState | null,
  homeDir?: string,
): { channelName: string; workspaceName: string; where: string; title: string } {
  const { channelName, workspaceName, where } = workspaceChannelLabel(
    coordinator.workspace,
    coordinator.channelId,
    channels,
    homeDir,
  );
  return {
    channelName,
    workspaceName,
    where,
    title: `#${channelName} coordinator`,
  };
}

/** Formats a scheduled-job bot post's workspace + `#channel` label and title for Home alerts and notifications. */
export function botPostLabel(
  post: BotPost,
  channels?: ChannelsState | null,
  homeDir?: string,
): { channelName: string; workspaceName: string; where: string; title: string } {
  const { channelName, workspaceName, where } = workspaceChannelLabel(
    post.workspace,
    post.channelId,
    channels,
    homeDir,
  );
  return {
    channelName,
    workspaceName,
    where,
    title: post.jobName || "Scheduled job",
  };
}

// id: "<server key>/<session name>", so two servers' sessions never clash. where: "blimp · eng-4012", with the server's
// name after it when there is more than one server.
export type HomeLine = InboxLine & { server: string; name: string; session: Session; where: string };
export type HomeBotAlert = { id: string; server: string; post: BotPost; title: string; line: string; where: string; at: number };
export type Home = {
  needs: HomeLine[];
  done: HomeLine[];
  working: HomeLine[];
  limited: HomeLine[];
  other: HomeLine[];
  alerts: HomeBotAlert[];
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// A time on the Mac's clock: HH:MM on now's day, else with the day, "Dec 10 13:00", since a weekly limit can reset
// days away. The same as blimpd's overview (its overview.ts clock) on the server.
function clock(ms: number, now: number) {
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date(now).toDateString() ? hm : `${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`;
}

// A limit stop's reset time was read at the stop, so it can be past: the limit reset and nothing went on.
export function limitWords({ until }: { until?: number }, now: number): string {
  if (until === undefined) return "stopped by a limit";
  return until > now ? `resumes ${clock(until, now)}` : `limit reset at ${clock(until, now)}`;
}

// Only connected servers count: an offline server's last list may be long out of date (as the Dock badge reasons).
export function home(servers: HomeServer[], now: number): Home {
  const out: Home = { needs: [], done: [], working: [], limited: [], other: [], alerts: [] };
  const named = servers.length > 1;
  for (const srv of servers) {
    if (srv.status !== "connected") continue;
    for (const s of srv.sessions ?? []) {
      const coord = s.coordinator ? coordinatorLabel(s.coordinator, srv.channels, srv.home) : null;
      const line = (l: InboxLine): HomeLine => ({
        ...l,
        id: `${srv.key}/${s.name}`,
        title: coord ? coord.title : sessionTitle(s),
        server: srv.key,
        name: s.name,
        session: s,
        where: (coord ? coord.where : place(s, srv.home)) + (named ? ` · ${srv.name}` : ""),
      });
      const limited = s.state === "done" && s.limit;
      const w = limited ? undefined : waitingLine(s);
      if (w) out.needs.push(line(w));
      else if (limited) out.limited.push(line(sessionLine(s, limitWords(s.limit!, now))));
      else if (unreadDone(s)) out.done.push(line(sessionLine(s, s.note?.text)));
      else if (s.state === "working") out.working.push(line(sessionLine(s)));
      else out.other.push(line(sessionLine(s)));
    }
    for (const p of srv.botPosts ?? []) {
      if (!p.unread || (p.status !== "attention" && p.status !== "error")) continue;
      const label = botPostLabel(p, srv.channels, srv.home);
      out.alerts.push({
        id: `${srv.key}/bot/${p.id}`,
        server: srv.key,
        post: p,
        title: label.title,
        line: p.summary,
        where: label.where + (named ? ` · ${srv.name}` : ""),
        at: p.endedAt ?? p.startedAt,
      });
    }
  }
  oldestFirst(out.needs);
  newestFirst(out.done);
  oldestFirst(out.working);
  // soonest reset first, those with no time last (stable: ties keep the list's order)
  out.limited.sort((a, b) => (a.session.limit?.until ?? Infinity) - (b.session.limit?.until ?? Infinity));
  newestFirst(out.other);
  out.alerts.sort((a, b) => b.at - a.at || b.post.startedAt - a.post.startedAt || a.id.localeCompare(b.id));
  return out;
}

export type ServerActivity = {
  items: ActivityConversation[];
  folders: RecentFolder[];
  loading?: boolean;
  error?: string;
};

export type RecentActivityItem =
  | {
      kind: "conversation";
      id: string;
      server: string;
      serverName: string;
      workspace: string;
      workspaceName: string;
      channelId: string;
      channelName: string;
      title: string;
      preview: string;
      at: number;
      unread: boolean;
      conversation: Conversation;
    }
  | {
      kind: "bot";
      id: string;
      server: string;
      serverName: string;
      workspace: string;
      workspaceName: string;
      channelId: string;
      channelName: string;
      title: string;
      preview: string;
      at: number;
      unread: boolean;
      post: BotPost;
    };

export type HomeWorkspaceSummary = {
  key: string;
  server: string;
  serverName: string;
  dir: string;
  name: string;
  where: string;
  openTabIndex: number | null;
  lastUsed: number;
  waiting: boolean;
  unread: boolean;
  activeCount: number;
};

const FALLBACK_FOLDER_LIMIT = 8;

/** Loads cross-workspace recent activity via GET /activity/recent, falling back cleanly on 404 from older blimpd. */
export async function fetchServerActivity(
  api: Pick<Api, "recentActivity" | "recentFolders" | "conversations">,
  opts: { limit?: number; useFallback?: boolean } = {},
): Promise<{ items: ActivityConversation[]; folders: RecentFolder[]; usedFallback: boolean }> {
  const limit = opts.limit ?? 50;
  if (!opts.useFallback) {
    try {
      const res = await api.recentActivity(limit);
      return {
        items: Array.isArray(res.items) ? res.items : [],
        folders: Array.isArray(res.folders) ? res.folders : [],
        usedFallback: false,
      };
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
  }
  const folders = await api.recentFolders();
  const top = folders.slice(0, FALLBACK_FOLDER_LIMIT);
  const perFolder = await Promise.all(
    top.map(async (f) => {
      try {
        const list = await api.conversations(f.dir);
        return list.map((c): ActivityConversation => ({ ...c, workspace: f.dir }));
      } catch {
        return [] as ActivityConversation[];
      }
    }),
  );
  const byId = new Map<string, ActivityConversation>();
  for (const row of perFolder.flat()) {
    const prev = byId.get(row.sessionId);
    if (!prev || row.updatedAt > prev.updatedAt) byId.set(row.sessionId, row);
  }
  const items = [...byId.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
    .slice(0, limit);
  return { items, folders, usedFallback: true };
}

/** Merges cross-workspace archived conversations and non-alert bot posts newest first, deduplicated against live sessions. */
export function buildHomeActivity(opts: {
  servers: HomeServer[];
  activityByServer: Record<string, ServerActivity | undefined>;
  serverFilter?: string;
  workspaceFilter?: string;
  query?: string;
}): RecentActivityItem[] {
  const serverFilter = opts.serverFilter && opts.serverFilter !== "all" ? opts.serverFilter : null;
  const workspaceFilter = opts.workspaceFilter && opts.workspaceFilter !== "all" ? opts.workspaceFilter : null;
  const q = opts.query?.trim().toLowerCase() ?? "";

  const matchesWorkspace = (server: string, workspace: string): boolean => {
    if (!workspaceFilter) return true;
    const sep = workspaceFilter.indexOf("\n");
    if (sep < 0) return sameDir(workspace, workspaceFilter);
    return workspaceFilter.slice(0, sep) === server && sameDir(workspace, workspaceFilter.slice(sep + 1));
  };

  const out: RecentActivityItem[] = [];

  for (const srv of opts.servers) {
    if (srv.status !== "connected") continue;
    if (serverFilter && srv.key !== serverFilter) continue;

    const liveIds = new Set<string>();
    for (const s of srv.sessions ?? []) {
      if (s.sessionId) liveIds.add(s.sessionId);
      for (const seg of s.segmentIds ?? []) liveIds.add(seg);
    }

    const botPosts = srv.botPosts ?? [];
    const botThreadIds = new Set<string>();
    for (const p of botPosts) {
      if (p.threadSessionId) botThreadIds.add(p.threadSessionId);
      const isAlert = !!p.unread && (p.status === "attention" || p.status === "error");
      if (isAlert) continue;
      if (!matchesWorkspace(srv.key, p.workspace)) continue;
      const label = botPostLabel(p, srv.channels, srv.home);
      const at = p.endedAt ?? p.startedAt;
      out.push({
        kind: "bot",
        id: `${srv.key}/bot/${p.id}`,
        server: srv.key,
        serverName: srv.name,
        workspace: p.workspace,
        workspaceName: label.workspaceName,
        channelId: p.channelId,
        channelName: label.channelName,
        title: label.title,
        preview: p.summary,
        at,
        unread: !!p.unread,
        post: p,
      });
    }

    const act = opts.activityByServer[srv.key];
    for (const item of act?.items ?? []) {
      if (liveIds.has(item.sessionId)) continue;
      const pinned = convPinned(item, srv.channels ?? null, item.workspace);
      if (botThreadIds.has(item.sessionId) && !pinned) continue;
      if (!matchesWorkspace(srv.key, item.workspace)) continue;
      const channelId = convChannelId(item, srv.channels ?? null, item.workspace);
      const label = workspaceChannelLabel(item.workspace, channelId, srv.channels, srv.home);
      const preview = item.note?.text || item.openingPrompt || "";
      out.push({
        kind: "conversation",
        id: `${srv.key}/conv/${normalizeDir(item.workspace) || item.workspace}/${item.sessionId}`,
        server: srv.key,
        serverName: srv.name,
        workspace: item.workspace,
        workspaceName: label.workspaceName,
        channelId,
        channelName: label.channelName,
        title: item.title,
        preview,
        at: item.updatedAt,
        unread: !!item.unread,
        conversation: item,
      });
    }
  }

  const filtered = q
    ? out.filter((item) => {
        const hay = `${item.title} ${item.workspaceName} #${item.channelName} ${item.preview} ${item.serverName}`.toLowerCase();
        return hay.includes(q);
      })
    : out;

  return filtered.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
}

/** Builds a deduplicated, status-enriched list of workspaces across connected servers for the Home sidebar. */
export function buildHomeWorkspaces(opts: {
  servers: HomeServer[];
  tabs: Tab[];
  activityByServer: Record<string, ServerActivity | undefined>;
  serverFilter?: string;
}): HomeWorkspaceSummary[] {
  const serverFilter = opts.serverFilter && opts.serverFilter !== "all" ? opts.serverFilter : null;
  const openIndex = new Map<string, number>();
  opts.tabs.slice(1).forEach((t, i) => {
    if (!t.dir) return;
    openIndex.set(`${t.server}\n${normalizeDir(t.dir) || t.dir}`, i + 1);
  });

  const out: HomeWorkspaceSummary[] = [];

  for (const srv of opts.servers) {
    if (serverFilter && srv.key !== serverFilter) continue;
    const dirs = new Map<string, { dir: string; lastUsed: number }>();
    const add = (raw: string | null | undefined, lastUsed: number) => {
      if (!raw) return;
      const norm = normalizeDir(raw) || raw;
      const prev = dirs.get(norm);
      if (!prev) dirs.set(norm, { dir: raw, lastUsed });
      else if (lastUsed > prev.lastUsed) dirs.set(norm, { dir: prev.dir, lastUsed });
    };

    for (const t of opts.tabs.slice(1)) {
      if (t.server === srv.key && t.dir) add(t.dir, 0);
    }
    if (srv.status === "connected") {
      for (const f of opts.activityByServer[srv.key]?.folders ?? []) {
        add(f.dir, f.lastUsed);
      }
      for (const item of opts.activityByServer[srv.key]?.items ?? []) {
        add(item.workspace, item.updatedAt);
      }
      for (const [ws, entry] of Object.entries(srv.channels?.workspaces ?? {})) {
        const latest = entry?.channels?.reduce((m, c) => Math.max(m, c.createdAt ?? 0), 0) ?? 0;
        add(ws, latest);
      }
      for (const s of srv.sessions ?? []) {
        if (s.assistant) continue;
        const wsDir = s.coordinator ? s.coordinator.workspace : (s.workspaceDir ?? s.dir);
        add(wsDir, lastActivity(s));
      }
    }

    const live = srv.status === "connected" && srv.sessions ? srv.sessions : [];
    const liveBotPosts = srv.status === "connected" && srv.botPosts ? srv.botPosts : [];

    for (const [norm, entry] of dirs) {
      const wsSess = workspaceSessions(live, entry.dir);
      const coords = live.filter((s) => s.coordinator && sameDir(s.coordinator.workspace, entry.dir));
      const allSess = [...wsSess, ...coords];
      const waiting = allSess.some((s) => s.state === "waiting");
      const hasAlert = liveBotPosts.some(
        (p) => sameDir(p.workspace, entry.dir) && !!p.unread && (p.status === "attention" || p.status === "error"),
      );
      const unread = !waiting && (allSess.some((s) => s.unread) || hasAlert);
      const key = `${srv.key}\n${norm}`;
      out.push({
        key,
        server: srv.key,
        serverName: srv.name,
        dir: entry.dir,
        name: workspaceDisplayName(entry.dir, srv.home),
        where: srv.home ? tildify(entry.dir, srv.home) : entry.dir,
        openTabIndex: openIndex.get(key) ?? null,
        lastUsed: entry.lastUsed,
        waiting,
        unread,
        activeCount: wsSess.length,
      });
    }
  }

  return out.sort(
    (a, b) =>
      Number(b.waiting) - Number(a.waiting) ||
      Number(b.unread) - Number(a.unread) ||
      b.lastUsed - a.lastUsed ||
      Number(b.openTabIndex !== null) - Number(a.openTabIndex !== null) ||
      a.name.localeCompare(b.name),
  );
}
