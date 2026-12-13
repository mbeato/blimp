// The push watcher (docs/superpowers/specs/2026-10-20-phone-push-design.md, section 3): every second, whether or not
// an app is connected, the session list goes through the rule (rule.ts), and what it finds goes to every phone that
// asked, at once or, while the Mac is in use, up to 2 minutes later. Without a key and a phone it runs nothing, not
// even the list; once both are there, what it finds first counts as seen. The widgets' pinger (widgets.ts) runs on the
// same tick, and likewise only with a key and a widget push token.

import { readHidden } from "../hidden";
import { assistantOn as isAssistantOn } from "../assistant";
import { GENERAL_CHANNEL_ID, readChannels, workspaceChannelsFor } from "../channels";
import { theTexter } from "../messages/texter";
import { follow, newSummary, type Summary } from "../names";
import { lastReportTyped } from "../reports";
import { type BotPost, listBotPosts } from "../schedules";
import { claudeDir, listSessionsLite, type Session, zmxListAsync } from "../sessions";
import { Apns, goneDevice, type Sent } from "./apns";
import { ascii64, botPostPushPayload, pushPayload } from "./payload";
import { dueAt, type PushEvent, pushChanges, type PushSession, type Seen, stillDue } from "./rule";
import { type Creds, type Device, readCreds, readDevices, readWidgets, removeDevice, removeWidget } from "./store";
import { PING, type WidgetDeps, WidgetPinger } from "./widgets";

export type WatchedSession = PushSession & Pick<Session, "title" | "dir" | "transcript" | "coordinator">;
export type PushDeps = {
  sessions: () => Promise<WatchedSession[]>;
  creds: () => Creds | undefined;
  devices: () => Device[];
  send: (c: Creds, d: Device, payload: object, collapseId: string) => Promise<Sent>;
  gone: (d: Device) => void;
  // Claude's last reply in a transcript.
  reply: (transcript: string) => Promise<string | undefined>;
  channelName?: (workspace: string, channelId: string) => string | undefined;
  now: () => number;
  // When the Mac app last said a blimp window was in front.
  active: () => number;
  // When a job update was last typed into the assistant (reports.ts).
  updated: () => number | undefined;
  // Whether the assistant is switched on (config.json).
  assistantOn: () => boolean;
  texting: () => boolean;
  log: (line: string) => void;
};

export type BotPushDeps = {
  posts: () => BotPost[];
  creds: () => Creds | undefined;
  devices: () => Device[];
  send: (c: Creds, d: Device, payload: object, collapseId: string) => Promise<Sent>;
  gone: (d: Device) => void;
  channelName?: (workspace: string, channelId: string) => string | undefined;
  now: () => number;
  active: () => number;
  log: (line: string) => void;
};

async function sendToDevices(
  deps: Pick<PushDeps, "send" | "gone" | "log">,
  creds: Creds,
  devices: Device[],
  payload: object,
  collapseId: string,
  label: string,
): Promise<void> {
  for (const d of devices) {
    const r = await deps.send(creds, d, payload, collapseId);
    if (goneDevice(r)) {
      deps.gone(d);
      deps.log(`push: Apple says a phone's token no longer works (${r.reason ?? r.status}), so it's removed`);
    } else if (r.status !== 200) {
      deps.log(`push: Apple said ${r.status || "nothing"}${r.reason ? ` (${r.reason})` : ""} to ${label}`);
    }
  }
}

export class PushWatcher {
  private seen?: Map<string, Seen>;
  private held: { e: PushEvent; due: number }[] = [];
  private warned = false;
  private busy = false;

  constructor(private deps: PushDeps) {}

  async tick(): Promise<void> {
    if (this.busy) return; // a slow zmx shouldn't pile up checks
    this.busy = true;
    try {
      const devices = this.deps.devices();
      const creds = devices.length ? this.deps.creds() : undefined;
      if (devices.length && !creds && !this.warned) {
        this.warned = true;
        this.deps.log("push: a phone asked for notifications, but there's no push key yet (blimpd push-key)");
      }
      if (!creds) {
        this.seen = undefined;
        this.held = [];
        return;
      }
      // The clock first: building the list can take seconds, and a wait read late would look longer than it was.
      const now = this.deps.now();
      const list = await this.deps.sessions();
      // An empty list after sessions is more likely a zmx list that failed than every session gone, and forgetting
      // them would tell their waits again.
      if (!list.length && this.seen?.size) return;
      const { seen, events } = pushChanges(this.seen, list, now, this.deps.updated(), this.deps.assistantOn(), this.deps.texting());
      this.seen = seen;
      const due = dueAt(now, this.deps.active());
      this.held.push(...events.map((e) => ({ e, due })));
      const ready = this.held.filter((h) => h.due <= now);
      this.held = this.held.filter((h) => h.due > now);
      for (const { e } of ready) {
        const s = list.find((x) => x.name === e.session);
        if (s && stillDue(e, list)) await this.notify(creds, devices, s, e);
      }
    } catch (e) {
      this.deps.log(`push: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  private async notify(creds: Creds, devices: Device[], s: WatchedSession, e: PushEvent) {
    // A transcript that can't be read still gets its finish told, with the folder's name instead of the reply.
    let reply: string | undefined;
    if (e.kind === "finish" && s.transcript)
      try {
        reply = await this.deps.reply(s.transcript);
      } catch (err) {
        this.deps.log(`push: couldn't read ${s.name}'s last reply (${(err as Error).message}), so the notification says the folder`);
      }
    const chName = s.coordinator ? this.deps.channelName?.(s.coordinator.workspace, s.coordinator.channelId) : undefined;
    const payload = pushPayload(s, e, reply, chName);
    // A newer notification for a session replaces the older one (Apple allows 64 bytes; ASCII only).
    await sendToDevices(this.deps, creds, devices, payload, ascii64(s.name), `${s.name}'s ${e.kind}`);
  }
}

type HeldBotPost = { postId: string; status: BotPost["status"]; due: number };

/** Watches quiet-when-green bot posts and sends APNs alerts only for unread attention/error posts. */
export class BotPushWatcher {
  private seen?: Map<string, BotPost["status"]>;
  private held: HeldBotPost[] = [];
  private busy = false;

  constructor(private deps: BotPushDeps) {}

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const devices = this.deps.devices();
      const creds = devices.length ? this.deps.creds() : undefined;
      if (!creds) {
        this.seen = undefined;
        this.held = [];
        return;
      }
      const now = this.deps.now();
      const posts = this.deps.posts();
      if (!this.seen) {
        this.seen = new Map(posts.map((p) => [p.id, p.status]));
        return;
      }
      const due = dueAt(now, this.deps.active());
      for (const post of posts) {
        if (
          post.unread === true &&
          (post.status === "attention" || post.status === "error") &&
          this.seen.get(post.id) !== post.status &&
          !this.held.some((h) => h.postId === post.id && h.status === post.status)
        ) {
          this.held.push({ postId: post.id, status: post.status, due });
        }
      }
      this.seen = new Map(posts.map((p) => [p.id, p.status]));
      const ready = this.held.filter((h) => h.due <= now);
      this.held = this.held.filter((h) => h.due > now);
      for (const h of ready) {
        const cur = posts.find((p) => p.id === h.postId);
        if (cur && cur.unread === true && (cur.status === "attention" || cur.status === "error") && cur.status === h.status) {
          const chName = this.deps.channelName?.(cur.workspace, cur.channelId);
          const payload = botPostPushPayload(cur, chName);
          await sendToDevices(this.deps, creds, devices, payload, ascii64(`bot-${cur.id}`), `bot post ${cur.id}`);
        }
      }
    } catch (e) {
      this.deps.log(`push: bot: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }
}

// When the Mac app last said a blimp window was in front ({ "type": "active" } on /events, events.ts).
let lastActive = 0;
export const markActive = (now = Date.now()) => void (lastActive = now);
export const lastActiveAt = () => lastActive;

const summaries = new Map<string, Summary>(); // by transcript: each finish reads on from where the last one stopped
let client: { id: string; apns: Apns } | undefined;

// One client while the key stays the same; push-key with a new one gets a new client. Notifications and the widgets'
// pings share it, so one connection to Apple.
export function apnsFor(c: Creds): Apns {
  const id = `${c.keyId}\0${c.teamId}\0${c.key}`;
  if (client?.id !== id) {
    client?.apns.close();
    client = { id, apns: new Apns(c) };
  }
  return client.apns;
}

function resolveChannelName(workspace: string, channelId: string): string | undefined {
  if (channelId === GENERAL_CHANNEL_ID) return GENERAL_CHANNEL_ID;
  return workspaceChannelsFor(readChannels(), workspace).find((c) => c.id === channelId)?.name;
}

const live: PushDeps = {
  sessions: async () => listSessionsLite(claudeDir(), await zmxListAsync({ maxAgeMs: 400 })),
  creds: () => readCreds(),
  devices: () => readDevices(),
  send: (c, d, payload, collapseId) => apnsFor(c).send(d, payload, { collapseId }),
  gone: (d) => void removeDevice(d.token),
  reply: async (file) => {
    if (summaries.size > 200) summaries.clear();
    let sum = summaries.get(file);
    if (!sum) summaries.set(file, (sum = newSummary()));
    await follow(file, sum);
    return sum.reply;
  },
  channelName: resolveChannelName,
  now: Date.now,
  active: lastActiveAt,
  updated: lastReportTyped,
  assistantOn: () => isAssistantOn(),
  texting: () => theTexter().live(),
  log: (line) => console.log(line),
};

const widgetsLive: WidgetDeps = {
  sessions: async () => listSessionsLite(claudeDir(), await zmxListAsync({ maxAgeMs: 400 })),
  hidden: () => new Set(readHidden()),
  creds: () => readCreds(),
  widgets: () => readWidgets(),
  send: (c, d) => apnsFor(c).send(d, PING, { type: "widgets" }),
  gone: (d) => void removeWidget(d.token),
  now: Date.now,
  log: (line) => console.log(line),
};

const botLive: BotPushDeps = {
  posts: () => listBotPosts(),
  creds: () => readCreds(),
  devices: () => readDevices(),
  send: (c, d, payload, collapseId) => apnsFor(c).send(d, payload, { collapseId }),
  gone: (d) => void removeDevice(d.token),
  channelName: resolveChannelName,
  now: Date.now,
  active: lastActiveAt,
  log: (line) => console.log(line),
};

export function startPush(every = 1000) {
  const w = new PushWatcher(live);
  const p = new WidgetPinger(widgetsLive);
  const b = new BotPushWatcher(botLive);
  setInterval(() => {
    void w.tick();
    void p.tick();
    void b.tick();
  }, every);
}
