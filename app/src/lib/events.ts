// The /events WebSocket: the session list as it changes, the ports sessions listen on, the
// server browser's tabs, whether the assistant is on, changes to watched paths, and pages sessions
// showed (lib/visuals.ts).

import type { Api, BotPost, BrowserTab, ChannelsState, Port, SchedulesSnapshot, Session, Visual } from "./api";
import { visualFrom } from "./visuals";

export type EventHandlers = {
  onSessions: (sessions: Session[]) => void;
  onPorts: (ports: Port[]) => void;
  onBrowser: (tabs: BrowserTab[]) => void;
  onNews?: (unseen: number) => void;
  onAssistant: (on: boolean) => void; // the assistant's switch (Settings)
  onChannels?: (state: ChannelsState) => void;
  onSchedules?: (snap: SchedulesSnapshot) => void;
  onBotPosts?: (posts: BotPost[]) => void;
  onFs: (paths: string[]) => void;
  onVisual: (v: Visual) => void;
  onClose: () => void; // the socket dropped or never opened; the caller decides when to retry
};

export class EventsSocket {
  private ws: WebSocket;
  private watching: string[] = [];
  private closed = false;

  constructor(api: Api, private h: EventHandlers) {
    this.ws = new WebSocket(api.eventsUrl(), api.protocols);
    // The watch set belongs to the socket on the server, so send it again on every new socket.
    this.ws.onopen = () => this.sendWatch();
    this.ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      let msg: any;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.type === "sessions" && Array.isArray(msg.sessions)) this.h.onSessions(msg.sessions);
      else if (msg.type === "ports" && Array.isArray(msg.ports)) this.h.onPorts(msg.ports);
      else if (msg.type === "browser" && Array.isArray(msg.tabs)) this.h.onBrowser(msg.tabs);
      else if (msg.type === "feed" && typeof msg.unseen === "number") this.h.onNews?.(msg.on ? msg.unseen : 0);
      else if (msg.type === "assistant" && typeof msg.on === "boolean") this.h.onAssistant(msg.on);
      else if (
        msg.type === "channels" &&
        msg.workspaces &&
        typeof msg.workspaces === "object" &&
        !Array.isArray(msg.workspaces) &&
        msg.bindings &&
        typeof msg.bindings === "object" &&
        !Array.isArray(msg.bindings)
      ) {
        const coordinators =
          msg.coordinators && typeof msg.coordinators === "object" && !Array.isArray(msg.coordinators)
            ? msg.coordinators
            : undefined;
        this.h.onChannels?.({
          workspaces: msg.workspaces,
          bindings: msg.bindings,
          ...(coordinators ? { coordinators } : {}),
        });
      } else if (msg.type === "schedules" && Array.isArray(msg.schedules)) {
        const runningIds = Array.isArray(msg.runningIds)
          ? msg.runningIds.filter((id: unknown): id is string => typeof id === "string")
          : [];
        this.h.onSchedules?.({ schedules: msg.schedules, runningIds });
      } else if (msg.type === "bot-posts" && Array.isArray(msg.posts)) {
        this.h.onBotPosts?.(msg.posts);
      } else if (msg.type === "fs" && Array.isArray(msg.paths)) this.h.onFs(msg.paths);
      else if (msg.type === "visual") {
        const v = visualFrom(msg);
        if (v) this.h.onVisual(v);
      }
    };
    this.ws.onclose = () => {
      if (!this.closed) h.onClose();
      this.closed = true;
    };
  }

  // Replaces the watch set (expanded folders plus open files).
  watch(paths: string[]) {
    this.watching = paths;
    this.sendWatch();
  }

  private sendWatch() {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "watch", paths: this.watching }));
  }

  close() {
    this.closed = true;
    this.ws.close();
  }
}
