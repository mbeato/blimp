// Mac notifications and the Dock badge for sessions that start waiting for you.

import { inTauri } from "./connection";
import type { BotPost, ChannelsState, Session } from "./api";
import { sameDir } from "./channels";
import { botPostLabel, coordinatorLabel } from "./home";
import { claimNotice } from "./place";
import { tildify } from "./sessions";

// session: "<server key>/<session name>". wait: that plus when the wait started, so each wait
// is announced once even when several windows see it.
export type NotifyFn = (title: string, body: string, id: { session: string; wait: string }, onClick?: () => void) => void;

// Where the user is looking right now. viewing: the sessions on screen in this window
// ("<server key>/<session name>"), one per terminal split.
export type Focus = { focused: boolean; viewing: string[] };

// Remembers each server's last states and notifies when a session becomes waiting.
// The first list from a server only records states, so opening the app doesn't announce
// every session that was already waiting. name: the server's name, given when more than one
// server is saved, so the notification says which.
export class WaitWatcher {
  private last = new Map<string, Map<string, string>>();

  constructor(
    private notify: NotifyFn,
    private focus: () => Focus,
    private onPick?: (server: string, session: string) => void,
  ) {}

  update(server: string, home: string, sessions: Session[], name?: string, channels?: ChannelsState | null) {
    const prev = this.last.get(server);
    this.last.set(server, new Map(sessions.map((s) => [s.name, s.state])));
    if (!prev) return;
    const f = this.focus();
    for (const s of sessions) {
      if (s.state !== "waiting" || prev.get(s.name) === "waiting") continue;
      const session = `${server}/${s.name}`;
      if (f.focused && f.viewing.includes(session)) continue;
      const coord = s.coordinator ? coordinatorLabel(s.coordinator, channels, home) : null;
      const where = coord ? coord.where : tildify(s.dir, home);
      const title = `${coord ? coord.title : s.title} is waiting for you`;
      const body = name ? `${name} · ${where}` : where;
      const onClick = this.onPick ? () => this.onPick!(server, s.name) : undefined;
      this.notify(title, body, { session, wait: `${session}/${s.stateSince ?? s.updatedAt ?? Date.now()}` }, onClick);
    }
  }
}

export type BotPostFocus = { focused: boolean; viewingChannels: string[] };

function isViewingChannel(focus: BotPostFocus, server: string, workspace: string, channelId: string): boolean {
  if (!focus.focused) return false;
  for (const entry of focus.viewingChannels) {
    const hash = entry.lastIndexOf("#");
    if (hash <= 0) continue;
    if (entry.slice(hash + 1) !== channelId) continue;
    const prefix = entry.slice(0, hash);
    if (!prefix.startsWith(server)) continue;
    const rest = prefix.slice(server.length);
    if (!rest.startsWith("/")) continue;
    const dirPart = workspace.startsWith("/") ? rest : rest.slice(1);
    if (sameDir(dirPart, workspace)) return true;
  }
  return false;
}

/**
 * Watches scheduled-job bot posts per server and fires clickable notifications ONLY for newly arrived
 * (or transitioned-from-running) unread `attention` / `error` posts, keeping green `ok` posts silent.
 */
export class BotPostWatcher {
  private seen = new Map<string, Set<string>>();

  constructor(
    private notify: NotifyFn,
    private focus: () => BotPostFocus,
    private onPickChannel?: (server: string, workspace: string, channelId: string) => void,
  ) {}

  update(
    server: string,
    home: string,
    posts: BotPost[] | null | undefined,
    name?: string,
    channels?: ChannelsState | null,
  ) {
    if (!posts) return;
    const prev = this.seen.get(server);
    const next = new Set(posts.map((p) => `${p.id}:${p.status}`));
    this.seen.set(server, next);
    if (!prev) return;
    const f = this.focus();
    for (const p of posts) {
      const key = `${p.id}:${p.status}`;
      if (prev.has(key)) continue;
      if (!p.unread || (p.status !== "attention" && p.status !== "error")) continue;
      if (isViewingChannel(f, server, p.workspace, p.channelId)) continue;
      const label = botPostLabel(p, channels, home);
      const where = name ? `${name} · ${label.where}` : label.where;
      const summary = p.summary.trim();
      const title = p.status === "error" ? `${label.title} failed` : `${label.title} needs a look`;
      const body = summary ? `${where} — ${summary}` : where;
      const onClick = this.onPickChannel ? () => this.onPickChannel!(server, p.workspace, p.channelId) : undefined;
      this.notify(
        title,
        body,
        { session: `${server}/bot/${p.id}`, wait: `${server}/bot/${p.id}/${p.endedAt ?? p.startedAt}` },
        onClick,
      );
    }
  }
}

// The conversations to mark read (blimpd's /seen): the unread sessions on screen in a window that has
// focus. sent: when each was last sent, so it isn't sent again before blimpd's list catches up.
export function toMarkSeen(server: string, sessions: Session[], f: Focus, sent: Map<string, number>, now = Date.now()): string[] {
  if (!f.focused) return [];
  const out: string[] = [];
  for (const s of sessions) {
    if (!s.unread || !s.sessionId || !f.viewing.includes(`${server}/${s.name}`)) continue;
    if (now - (sent.get(s.sessionId) ?? -Infinity) < 3000) continue;
    sent.set(s.sessionId, now);
    out.push(s.sessionId);
  }
  return out;
}

let permission: Promise<boolean> | null = null;
let actionListener: Promise<void> | null = null;

const MAX_ACTION_HANDLERS = 100;
const actionHandlers = new Map<number, () => void>();

function randomNotificationId(handlers: Map<number, () => void>): number {
  for (let i = 0; i < 16; i++) {
    let raw = 0;
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      raw = crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fff_ffff;
    } else {
      raw = Math.floor(Math.random() * 0x7fff_fffe) + 1;
    }
    const id = raw || 1;
    if (!handlers.has(id)) return id;
  }
  return (Date.now() & 0x7fff_fffe) || 1;
}

/** Registers a notification click handler under a random 31-bit positive integer id, bounding the map to 100 entries. */
export function registerNotificationClick(onClick: () => void, handlers = actionHandlers): number {
  while (handlers.size >= MAX_ACTION_HANDLERS) {
    const oldest = handlers.keys().next().value;
    if (oldest === undefined) break;
    handlers.delete(oldest);
  }
  const id = randomNotificationId(handlers);
  handlers.set(id, onClick);
  return id;
}

/** Dispatches a notification tap/action event once, focusing the window and invoking the registered callback. */
export function dispatchNotificationAction(
  notificationId: number | undefined,
  focusWindow: () => void,
  handlers = actionHandlers,
): boolean {
  if (notificationId === undefined) return false;
  const cb = handlers.get(notificationId);
  if (!cb) return false;
  handlers.delete(notificationId);
  focusWindow();
  cb();
  return true;
}

function ensureTauriActionListener(): Promise<void> {
  if (!actionListener) {
    actionListener = (async () => {
      const [{ onAction }, { getCurrentWindow }] = await Promise.all([
        import("@tauri-apps/plugin-notification"),
        import("@tauri-apps/api/window"),
      ]);
      await onAction((event) => {
        dispatchNotificationAction(event.notification?.id, () => {
          const w = getCurrentWindow();
          void w.unminimize().catch(() => {});
          void w.setFocus().catch(() => {});
        });
      });
    })().catch((e) => {
      actionListener = null;
      throw e;
    });
  }
  return actionListener;
}

/** Dispatches a desktop notification through Tauri plugin-notification or Web Notification with click handling. */
export async function dispatchDesktopNotification(
  opts: { title: string; body: string; onClick?: () => void },
  deps: {
    isTauri: boolean;
    ensureListener: () => Promise<void>;
    sendTauri: (payload: { id?: number; title: string; body: string }) => void | Promise<void>;
    createWebNotification: (title: string, body: string) => Pick<Notification, "onclick"> & { close?: () => void };
    focusWebWindow: () => void;
    handlers?: Map<number, () => void>;
  },
): Promise<void> {
  if (deps.isTauri) {
    if (opts.onClick) {
      await deps.ensureListener().catch(() => {});
      const id = registerNotificationClick(opts.onClick, deps.handlers);
      try {
        await deps.sendTauri({ id, title: opts.title, body: opts.body });
      } catch (e) {
        (deps.handlers ?? actionHandlers).delete(id);
        throw e;
      }
    } else {
      await deps.sendTauri({ title: opts.title, body: opts.body });
    }
    return;
  }
  const n = deps.createWebNotification(opts.title, opts.body);
  if (opts.onClick) {
    n.onclick = () => {
      deps.focusWebWindow();
      opts.onClick!();
      n.close?.();
    };
  }
}

async function allowed(): Promise<boolean> {
  if (inTauri()) {
    const n = await import("@tauri-apps/plugin-notification");
    return (await n.isPermissionGranted()) || (await n.requestPermission()) === "granted";
  }
  if (!("Notification" in window)) return false;
  if (Notification.permission === "default") return (await Notification.requestPermission()) === "granted";
  return Notification.permission === "granted";
}

export const notify: NotifyFn = (title, body, id, onClick) => {
  permission ??= allowed().catch(() => false);
  void permission.then(async (ok) => {
    if (!ok || !(await claimNotice(id.session, id.wait))) return;
    await dispatchDesktopNotification(
      { title, body, onClick },
      {
        isTauri: inTauri(),
        ensureListener: ensureTauriActionListener,
        sendTauri: async (payload) => {
          const { sendNotification } = await import("@tauri-apps/plugin-notification");
          sendNotification(payload);
        },
        createWebNotification: (t, b) => new Notification(t, { body: b }),
        focusWebWindow: () => {
          if (typeof window !== "undefined") window.focus();
        },
      },
    );
  });
};

// Dock badge = number of waiting sessions. Only the Mac app has a Dock.
export async function setBadge(n: number) {
  if (!inTauri()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow()
    .setBadgeCount(n || undefined)
    .catch(() => {});
}
