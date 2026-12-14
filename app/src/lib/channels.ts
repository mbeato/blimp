import type {
  BotPost,
  Channel,
  ChannelsState,
  Conversation,
  Harness,
  JobSchedule,
  Kind,
  ScheduledJob,
  Session,
  SwitchModelGroup,
} from "./api";
import type { Row } from "./chatrows";
import { lastActivity, sessionTitle } from "./sessions";

export const GENERAL_CHANNEL_ID = "general";
export const GENERAL_CHANNEL: Channel = { id: GENERAL_CHANNEL_ID, name: "general", createdAt: 0 };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n: number) => String(n).padStart(2, "0");

/** Normalizes a workspace path by resolving `.`/`..`, collapsing repeated slashes, and stripping trailing slashes. */
export function normalizeDir(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/")) {
    const parts: string[] = [];
    for (const seg of trimmed.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") parts.pop();
      else parts.push(seg);
    }
    return "/" + parts.join("/");
  }
  return trimmed.replace(/\/+/g, "/").replace(/\/+$/, "");
}

/** Compares two workspace directory paths after normalization (and macOS `/private/var` / `/private/tmp` aliases). */
export function sameDir(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeDir(a);
  const nb = normalizeDir(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const stripPrivate = (p: string) =>
    p === "/private/tmp" || p.startsWith("/private/tmp/") || p === "/private/var" || p.startsWith("/private/var/")
      ? p.slice("/private".length)
      : p;
  return stripPrivate(na) === stripPrivate(nb);
}

export type ChannelThreadItem =
  | {
      kind: "live";
      key: string;
      channelId: string;
      pinned: boolean;
      createdAt: number;
      updatedAt: number;
      title: string;
      session: Session;
    }
  | {
      kind: "archived";
      key: string;
      channelId: string;
      pinned: boolean;
      createdAt: number;
      updatedAt: number;
      title: string;
      conversation: Conversation;
    };

export type ChannelLiveSession = {
  session: Session;
  channelId: string;
  pinned: boolean;
  title: string;
  createdAt: number;
  updatedAt: number;
};

export type ChannelBadges = {
  waiting: boolean;
  unread: boolean;
  channelWaiting: boolean;
  channelUnread: boolean;
  activeCount: number;
  pinnedCount: number;
  botAlert?: boolean;
};

export type ModelMention = {
  alias: string; // lowercase without "@"
  label: string;
  harness: Harness;
  kind: string;
  model?: string;
  available: boolean;
  note?: string;
};

export type ParsedChannelInput =
  | { matched: false; prompt: string }
  | { matched: true; available: true; alias: string; kind: string; model?: string; harness: Harness; prompt: string }
  | {
      matched: true;
      available: false;
      alias: string;
      kind: string;
      model?: string;
      harness: Harness;
      unavailableNote: string;
      prompt: string;
    };

/** Ordered channels for a workspace, always starting with `#general` and falling back cleanly when channels state is absent. */
export function channelsForWorkspace(state: ChannelsState | null, workspaceDir: string): Channel[] {
  const entry = state?.workspaces && Object.hasOwn(state.workspaces, workspaceDir) ? state.workspaces[workspaceDir] : undefined;
  if (!entry || !entry.channels.length) return [GENERAL_CHANNEL];
  const byId = new Map<string, Channel>();
  for (const ch of entry.channels) {
    if (ch.id !== GENERAL_CHANNEL_ID) byId.set(ch.id, ch);
  }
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

/** Live non-assistant, non-coordinator sessions belonging to `workspaceDir` (including linked git worktrees via `workspaceDir`). */
export function workspaceSessions(sessions: Session[], workspaceDir: string): Session[] {
  return sessions.filter((s) => !s.assistant && !s.coordinator && (s.workspaceDir ?? s.dir) === workspaceDir);
}

/** Returns the live coordinator session for `(workspaceDir, channelId)`, if running. */
export function findChannelCoordinator(sessions: Session[], workspaceDir: string, channelId: string): Session | undefined {
  return sessions.find((s) => s.coordinator?.workspace === workspaceDir && s.coordinator.channelId === channelId);
}

/** Returns the persisted coordinator model override for `(workspaceDir, channelId)`, if set. */
export function coordinatorModelFor(state: ChannelsState | null, workspaceDir: string, channelId: string): string | undefined {
  if (!state?.coordinators) return undefined;
  for (const meta of Object.values(state.coordinators)) {
    if (meta && meta.workspace === workspaceDir && meta.channelId === channelId) return meta.model;
  }
  return undefined;
}

function bindingFor(
  state: ChannelsState | null,
  workspaceDir: string,
  keys: (string | undefined)[],
): { channelId: string; pinned: boolean } | null {
  if (!state?.bindings) return null;
  const valid = new Set(channelsForWorkspace(state, workspaceDir).map((c) => c.id));
  for (const k of keys) {
    if (!k || !Object.hasOwn(state.bindings, k)) continue;
    const b = state.bindings[k];
    if (b) return { channelId: valid.has(b.channelId) ? b.channelId : GENERAL_CHANNEL_ID, pinned: !!b.pinned };
  }
  return null;
}

function resolveChannelFallback(rawChannelId: string | undefined, state: ChannelsState | null, workspaceDir: string): string {
  const fallback = rawChannelId ?? GENERAL_CHANNEL_ID;
  if (!state || fallback === GENERAL_CHANNEL_ID) return fallback;
  return channelsForWorkspace(state, workspaceDir).some((c) => c.id === fallback) ? fallback : GENERAL_CHANNEL_ID;
}

export function sessionChannelId(s: Session, state: ChannelsState | null, workspaceDir: string): string {
  const b = bindingFor(state, workspaceDir, [s.sessionId, `name:${s.name}`, ...(s.segmentIds ?? [])]);
  if (b) return b.channelId;
  return resolveChannelFallback(s.channelId, state, workspaceDir);
}

export function sessionPinned(s: Session, state: ChannelsState | null, workspaceDir: string): boolean {
  const b = bindingFor(state, workspaceDir, [s.sessionId, `name:${s.name}`, ...(s.segmentIds ?? [])]);
  if (b) return b.pinned;
  return !!s.pinned;
}

export function convChannelId(c: Conversation, state: ChannelsState | null, workspaceDir: string): string {
  const b = bindingFor(state, workspaceDir, [c.sessionId]);
  if (b) return b.channelId;
  return resolveChannelFallback(c.channelId, state, workspaceDir);
}

export function convPinned(c: Conversation, state: ChannelsState | null, workspaceDir: string): boolean {
  const b = bindingFor(state, workspaceDir, [c.sessionId]);
  if (b) return b.pinned;
  return !!c.pinned;
}

/** Groups live workspace sessions by resolved channelId: waiting oldest-first, then all others newest-created first. */
export function liveSessionsByChannel(
  sessions: Session[],
  state: ChannelsState | null,
  workspaceDir: string,
): Map<string, ChannelLiveSession[]> {
  const byChannel = new Map<string, ChannelLiveSession[]>();
  for (const s of workspaceSessions(sessions, workspaceDir)) {
    const channelId = sessionChannelId(s, state, workspaceDir);
    const entry: ChannelLiveSession = {
      session: s,
      channelId,
      pinned: sessionPinned(s, state, workspaceDir),
      title: sessionTitle(s),
      createdAt: s.created * 1000,
      updatedAt: lastActivity(s),
    };
    const list = byChannel.get(channelId);
    if (list) list.push(entry);
    else byChannel.set(channelId, [entry]);
  }
  for (const list of byChannel.values()) {
    list.sort((a, b) => {
      const aw = a.session.state === "waiting";
      const bw = b.session.state === "waiting";
      if (aw !== bw) return aw ? -1 : 1;
      if (aw) return a.updatedAt - b.updatedAt || a.session.name.localeCompare(b.session.name);
      return b.session.created - a.session.created || a.session.name.localeCompare(b.session.name);
    });
  }
  return byChannel;
}

/** Concise detail line for a session waiting on user input. */
export function waitingSummary(s: Pick<Session, "waitingFor" | "prompt" | "note">): string {
  const wf = s.waitingFor?.trim();
  if (wf) return wf;
  const ps = s.prompt?.summary?.trim();
  if (ps) return ps;
  const q = s.prompt?.questions?.[0]?.question?.trim();
  if (q) return q;
  if (s.prompt?.kind === "trust") {
    const folder = s.prompt.folder?.trim();
    if (folder) {
      const base = folder.split("/").filter(Boolean).pop() ?? folder;
      return `Trust ${base}?`;
    }
    return "Trust folder?";
  }
  const note = s.note?.text?.trim();
  if (note) return note;
  return "Waiting for answer";
}

/** Deduplicated, chronologically ascending feed items for a workspace channel. */
export function buildChannelThreads(
  channelId: string,
  sessions: Session[],
  conversations: Conversation[],
  state: ChannelsState | null,
  workspaceDir: string,
): ChannelThreadItem[] {
  const wsLive = workspaceSessions(sessions, workspaceDir);
  const liveIds = new Set<string>();
  for (const s of wsLive) {
    if (s.sessionId) liveIds.add(s.sessionId);
    for (const seg of s.segmentIds ?? []) liveIds.add(seg);
  }

  const items: ChannelThreadItem[] = [];
  for (const s of wsLive) {
    const ch = sessionChannelId(s, state, workspaceDir);
    if (ch !== channelId) continue;
    items.push({
      kind: "live",
      key: `live:${s.name}`,
      channelId: ch,
      pinned: sessionPinned(s, state, workspaceDir),
      createdAt: s.created * 1000,
      updatedAt: lastActivity(s),
      title: sessionTitle(s),
      session: s,
    });
  }

  for (const c of conversations) {
    if (liveIds.has(c.sessionId)) continue;
    const ch = convChannelId(c, state, workspaceDir);
    if (ch !== channelId) continue;
    items.push({
      kind: "archived",
      key: `archived:${c.sessionId}`,
      channelId: ch,
      pinned: convPinned(c, state, workspaceDir),
      createdAt: c.createdAt ?? c.updatedAt,
      updatedAt: c.updatedAt,
      title: c.title,
      conversation: c,
    });
  }

  return items.sort((a, b) => a.createdAt - b.createdAt || a.updatedAt - b.updatedAt || a.key.localeCompare(b.key));
}

/** Bot posts belonging to `(workspaceDir, channelId)`, sorted chronologically ascending by `startedAt`. */
export function botPostsForChannel(
  posts: BotPost[] | null | undefined,
  workspaceDir: string,
  channelId: string,
): BotPost[] {
  if (!posts?.length) return [];
  return posts
    .filter((p) => sameDir(p.workspace, workspaceDir) && p.channelId === channelId)
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
}

/** Scheduled jobs belonging to `(workspaceDir, channelId)`. */
export function schedulesForChannel(
  schedules: ScheduledJob[] | null | undefined,
  workspaceDir: string,
  channelId: string,
): ScheduledJob[] {
  if (!schedules?.length) return [];
  return schedules.filter((j) => sameDir(j.workspace, workspaceDir) && j.channelId === channelId);
}

/** Formats a concise human-readable summary of a `JobSchedule`. */
export function formatScheduleSummary(schedule: JobSchedule, now = Date.now()): string {
  switch (schedule.kind) {
    case "every": {
      const m = schedule.minutes;
      if (m >= 1440 && m % 1440 === 0) return `Every ${m / 1440}d`;
      if (m >= 60 && m % 60 === 0) return `Every ${m / 60}h`;
      return `Every ${m}m`;
    }
    case "cron": {
      const expr = schedule.expr.trim().replace(/\s+/g, " ");
      const parts = expr.split(" ");
      if (parts.length === 5) {
        const [minField, hourField, dom, mon, dow] = parts;
        const min = /^\d+$/.test(minField) ? Number(minField) : undefined;
        const hour = /^\d+$/.test(hourField) ? Number(hourField) : undefined;
        if (dom === "*" && mon === "*" && min !== undefined && min >= 0 && min <= 59) {
          if (hour !== undefined && hour >= 0 && hour <= 23) {
            const hm = `${pad2(hour)}:${pad2(min)}`;
            if (dow === "*") return `Daily ${hm}`;
            if (dow === "1-5") return `Weekdays ${hm}`;
          }
          if (hourField === "*" && dow === "*") return `Hourly :${pad2(min)}`;
        }
      }
      return `Cron: ${expr}`;
    }
    case "at": {
      const d = new Date(schedule.at);
      const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      return d.toDateString() === new Date(now).toDateString() ? `Once ${hm}` : `Once ${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`;
    }
  }
}

export type ChannelTimelineEntry =
  | { kind: "thread"; key: string; at: number; item: ChannelThreadItem }
  | { kind: "row"; key: string; at: number; row: Row }
  | { kind: "bot"; key: string; at: number; post: BotPost };

const timelineRowAt = (r: Row): number => (r.kind === "steps" ? (r.tools.find((t) => t.at > 0)?.at ?? 0) : r.m.at);
const timelineRowKey = (r: Row): string => `row:${r.kind === "steps" ? r.id : r.m.id}`;

/** Merges coordinator chat rows, channel thread cards, and bot posts chronologically ascending by `at`, suppressing unpinned archived threads owned by bot posts. */
export function buildChannelTimeline(
  coordRows: Row[],
  threads: ChannelThreadItem[],
  botPosts: BotPost[] = [],
): ChannelTimelineEntry[] {
  const botOwnedSessionIds = new Set(
    botPosts.map((p) => p.threadSessionId).filter((id): id is string => Boolean(id)),
  );
  const entries: { entry: ChannelTimelineEntry; order: number }[] = [];
  let order = 0;
  let lastRowAt = 0;
  for (const row of coordRows) {
    const rawAt = timelineRowAt(row);
    const at = rawAt > 0 ? rawAt : lastRowAt;
    if (at > 0) lastRowAt = at;
    entries.push({
      entry: { kind: "row", key: timelineRowKey(row), at, row },
      order: order++,
    });
  }
  for (const item of threads) {
    if (item.kind === "archived" && !item.pinned && botOwnedSessionIds.has(item.conversation.sessionId)) {
      continue;
    }
    entries.push({
      entry: { kind: "thread", key: item.key, at: item.createdAt, item },
      order: order++,
    });
  }
  for (const post of botPosts) {
    entries.push({
      entry: { kind: "bot", key: `bot:${post.id}`, at: post.startedAt, post },
      order: order++,
    });
  }
  entries.sort((a, b) => a.entry.at - b.entry.at || a.order - b.order);
  return entries.map((e) => e.entry);
}

/** Rollup status badges for one channel across live/archived threads, the channel's coordinator, and unread bot alerts. */
export function channelBadges(
  channelId: string,
  sessions: Session[],
  conversations: Conversation[],
  state: ChannelsState | null,
  workspaceDir: string,
  botPosts?: BotPost[] | null,
): ChannelBadges {
  const items = buildChannelThreads(channelId, sessions, conversations, state, workspaceDir);
  const channelBotPosts = botPostsForChannel(botPosts, workspaceDir, channelId);
  const botOwnedSessionIds = new Set(
    channelBotPosts.map((p) => p.threadSessionId).filter((id): id is string => Boolean(id)),
  );
  let waiting = false;
  let unread = false;
  let channelWaiting = false;
  let channelUnread = false;
  let activeCount = 0;
  let pinnedCount = 0;
  for (const item of items) {
    if (item.pinned) pinnedCount++;
    if (item.kind === "live") {
      activeCount++;
      if (item.session.state === "waiting") waiting = true;
      if (item.session.unread) unread = true;
    } else if (item.conversation.unread && (item.pinned || !botOwnedSessionIds.has(item.conversation.sessionId))) {
      unread = true;
      channelUnread = true;
    }
  }
  const coord = findChannelCoordinator(sessions, workspaceDir, channelId);
  if (coord) {
    if (coord.state === "waiting") {
      waiting = true;
      channelWaiting = true;
    }
    if (coord.unread) {
      unread = true;
      channelUnread = true;
    }
  }
  let botAlert = false;
  for (const p of channelBotPosts) {
    if (p.unread && (p.status === "attention" || p.status === "error")) {
      unread = true;
      channelUnread = true;
      botAlert = true;
    }
  }
  return {
    waiting,
    unread,
    channelWaiting,
    channelUnread,
    activeCount,
    pinnedCount,
    ...(botAlert ? { botAlert: true } : {}),
  };
}

function harnessForKindId(id: string): Harness {
  if (id === "claude") return "claude";
  if (id === "claude-glm") return "glm";
  if (id === "antigravity") return "antigravity";
  if (id === "codex") return "codex";
  if (id === "shell") return "shell";
  return "custom";
}

const TAKES_MODEL_KINDS = new Set(["claude", "antigravity", "codex"]);

const isKindAvailable = (k: Kind) => k.available && !(k.id === "codex" && k.note === "not signed in");

/** Builds lowercase `@model` / `@kind` autocomplete and parser entries from server `/models` and `/kinds`. */
export function buildModelMentions(groups: SwitchModelGroup[], kinds: Kind[]): ModelMention[] {
  const out: ModelMention[] = [];
  const seen = new Set<string>();
  const add = (m: ModelMention) => {
    const alias = m.alias.toLowerCase();
    if (!alias || seen.has(alias)) return;
    seen.add(alias);
    out.push({ ...m, alias });
  };
  const kindById = new Map(kinds.map((k) => [k.id, k]));

  for (const g of groups) {
    for (const opt of g.options) {
      const k = kindById.get(opt.kind);
      const available = k ? isKindAvailable(k) : true;
      const model = TAKES_MODEL_KINDS.has(opt.kind) ? opt.model : undefined;
      const alias = opt.label.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-|-$/g, "");
      add({
        alias,
        label: opt.label,
        harness: g.harness,
        kind: opt.kind,
        ...(model !== undefined && { model }),
        available,
        note: k?.note,
      });
      if (opt.model && opt.model.toLowerCase() !== alias) {
        add({
          alias: opt.model.toLowerCase(),
          label: opt.label,
          harness: g.harness,
          kind: opt.kind,
          ...(model !== undefined && { model }),
          available,
          note: k?.note,
        });
      }
    }
  }

  for (const k of kinds) {
    if (k.id === "codex-login" || k.id === "kinds.json") continue;
    const alias = k.id === "claude-glm" ? "glm" : k.id;
    add({
      alias,
      label: k.label,
      harness: harnessForKindId(k.id),
      kind: k.id,
      available: isKindAvailable(k),
      note: k.note,
    });
  }

  return out;
}

/** Parses a leading `@<token>` mention strictly; unknown tokens and mid-text `@` fall through unchanged. */
export function parseChannelMention(raw: string, mentions: ModelMention[]): ParsedChannelInput {
  const trimmed = raw.trim();
  const match = /^@([A-Za-z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return { matched: false, prompt: trimmed };
  const token = match[1].toLowerCase();
  const prompt = (match[2] ?? "").trim();
  const found = mentions.find((m) => m.alias === token);
  if (!found) return { matched: false, prompt: trimmed };
  if (!found.available) {
    return {
      matched: true,
      available: false,
      alias: found.alias,
      kind: found.kind,
      model: found.model,
      harness: found.harness,
      unavailableNote: found.note || `${found.label} isn't available on this server`,
      prompt,
    };
  }
  return {
    matched: true,
    available: true,
    alias: found.alias,
    kind: found.kind,
    model: found.model,
    harness: found.harness,
    prompt,
  };
}
