import { useEffect, useMemo, useRef, useState } from "react";
import type { Harness, Session } from "../lib/api";
import { normalizeDir, sameDir } from "../lib/channels";
import { hasSwitch, pick as pickView, pickedKey, readPicked, viewFor, whyNoChat, type View } from "../lib/chatview";
import type { ServerLink } from "../lib/connection";
import { joinPath } from "../lib/files";
import { connectHint } from "../lib/hints";
import {
  buildHomeActivity,
  home,
  workspaceDisplayName,
  type HomeBotAlert,
  type HomeLine,
  type RecentActivityItem,
  type ServerActivity,
} from "../lib/home";
import { sessionTitle } from "../lib/sessions";
import { useSettings } from "../lib/settings";
import type { Tab } from "../lib/tabs";
import { relTime } from "../lib/time";
import { fileDropRef, freePlainUploadName, upload, type Item } from "../lib/transfers";
import { Icon } from "./ChatIcons";
import { ChatView } from "./ChatView";
import { HarnessLogo } from "./HarnessLogo";
import { HomeList } from "./HomeList";
import { StateMark } from "./StateMark";
import { TerminalView } from "./TerminalView";
import { ViewSwitch } from "./ViewSwitch";

const UPLOADS_SUBDIR = ".blimp/uploads";

function savedViews(server: string): Record<string, View> {
  try {
    if (typeof localStorage === "undefined") return {};
    return readPicked(localStorage.getItem(pickedKey(server)));
  } catch {
    return {};
  }
}

export type HomeViewProps = {
  links: ServerLink[];
  homeLink: ServerLink;
  tabs: Tab[];
  shown: boolean;
  activeAssistant?: { link: ServerLink; session: Session } | null;
  activityByServer: Record<string, ServerActivity | undefined>;
  serverFilter: string;
  onServerFilter: (key: string) => void;
  onBackToActivity: () => void;
  onRefreshActivity: () => void;
  onPickSession: (link: ServerLink, name: string) => void;
  onPickChannel: (link: ServerLink, workspace: string, channelId: string) => void;
  onPickArchived: (link: ServerLink, workspace: string, channelId: string, sessionId: string, harness: Harness) => void;
  onOpenFolder: () => void;
  onRemoveServer: (link: ServerLink) => void;
  onOpenPath: (path: string, line?: number, col?: number) => void;
  onOpenUrl: (url: string) => void;
  onNotice: (msg: string) => void;
};

export function HomeView(props: HomeViewProps) {
  if (props.activeAssistant) {
    return (
      <HomeAssistantView
        link={props.activeAssistant.link}
        session={props.activeAssistant.session}
        multiServer={props.links.length > 1}
        shown={props.shown}
        onBackToActivity={props.onBackToActivity}
        onPickSession={props.onPickSession}
        onOpenPath={props.onOpenPath}
        onOpenUrl={props.onOpenUrl}
        onNotice={props.onNotice}
      />
    );
  }
  return <HomeActivityView {...props} />;
}

function HomeAssistantView(props: {
  link: ServerLink;
  session: Session;
  multiServer: boolean;
  shown: boolean;
  onBackToActivity: () => void;
  onPickSession: (link: ServerLink, name: string) => void;
  onOpenPath: (path: string, line?: number, col?: number) => void;
  onOpenUrl: (url: string) => void;
  onNotice: (msg: string) => void;
}) {
  const { link, session: s } = props;
  const settings = useSettings();
  const [views, setViews] = useState<Record<string, View>>(() => savedViews(link.key));
  const termPastes = useRef(new Map<string, (text: string) => void>()).current;
  const chatDrops = useRef(new Map<string, (items: Item[]) => void>()).current;
  const chatPastes = useRef(new Map<string, (text: string) => void>()).current;

  useEffect(() => {
    setViews(savedViews(link.key));
  }, [link.key]);

  const view: View = viewFor(s, settings.sessionView, views);
  const chatShown = view === "chat";
  const chattedRef = useRef(new Set<string>());
  const assistantKey = `${link.key}/${s.name}`;
  if (chatShown) chattedRef.current.add(assistantKey);

  const setView = (nextView: View) => {
    const next = pickView(savedViews(link.key), s.name, nextView);
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(pickedKey(link.key), JSON.stringify(next));
      }
    } catch {}
    setViews(next);
  };

  const uploadAll = async (uploadItems: Item[]): Promise<string[]> => {
    const api = link.status === "connected" ? link.api : null;
    if (!api || !uploadItems.length) return [];
    const base = link.home || s.dir;
    const blimpDir = joinPath(base, ".blimp");
    const uploadsDir = joinPath(base, UPLOADS_SUBDIR);
    await api.fsMkdir(blimpDir).catch(() => {});
    await api.fsMkdir(uploadsDir).catch(() => {});
    const listed = await api.fsList(uploadsDir).catch(() => ({ entries: [] }));
    const taken = new Set(listed.entries.map((e) => e.name));
    const paths: string[] = [];
    for (const item of uploadItems) {
      const as = freePlainUploadName(item.name, taken);
      taken.add(as);
      const uploadedPath = await upload(link, uploadsDir, item, "new", as);
      if (uploadedPath) paths.push(uploadedPath);
    }
    return paths;
  };

  const dropFiles = async (items: Item[]) => {
    if (chatShown) {
      const receive = chatDrops.get(s.name);
      if (!receive) return props.onNotice("This conversation can’t take files right now.");
      return receive(items);
    }
    const paste = termPastes.get(s.name);
    if (!paste || link.status !== "connected") return props.onNotice("The terminal isn’t connected.");
    const paths = await uploadAll(items);
    if (!paths.length) return;
    if (termPastes.get(s.name) !== paste) return props.onNotice("Files uploaded, but the terminal closed before their paths could be pasted.");
    paste(paths.join(" ") + " ");
  };

  return (
    <section className="home-view home-assistant-shell" aria-label={sessionTitle(s)} ref={fileDropRef(dropFiles)}>
      <header className="thread-head">
        <div className="thread-crumb">
          <button
            type="button"
            className="thread-back"
            title="Back to Activity (⌘[)"
            onClick={props.onBackToActivity}
          >
            <span aria-hidden>←</span>
            <span>Activity</span>
          </button>
          <span className={"srow-mark state-" + s.state} aria-hidden>
            <StateMark s={s} />
          </span>
          <span className="thread-crumb-title">{sessionTitle(s)}</span>
          {props.multiServer && <span className="ch-server-pill">{link.name}</span>}
        </div>
        <div className="thread-actions">
          {hasSwitch(s) && (
            <ViewSwitch
              view={view}
              off={whyNoChat(s)}
              onPick={(next) => setView(next)}
            />
          )}
        </div>
      </header>
      <div className="thread-body">
        <TerminalView
          key={`term:${link.key}/${s.name}`}
          link={link}
          name={s.name}
          dir={s.dir}
          visible={props.shown && !chatShown}
          focused={props.shown && !chatShown}
          onOpenPath={props.onOpenPath}
          onOpenUrl={props.onOpenUrl}
          pastes={termPastes}
          onClose={props.onBackToActivity}
        />
        {chattedRef.current.has(assistantKey) && (
          <ChatView
            key={`chat:${assistantKey}`}
            link={link}
            session={s}
            visible={props.shown && chatShown}
            focused={props.shown && chatShown}
            onTerminal={() => setView("terminal")}
            onOpenVisual={() => props.onNotice("Visuals open inside a workspace tab.")}
            onOpenPath={props.onOpenPath}
            upload={uploadAll}
            drops={chatDrops}
            pastes={chatPastes}
            sessions={link.sessions ?? []}
            onOpenSession={(name) => props.onPickSession(link, name)}
          />
        )}
      </div>
    </section>
  );
}

function HomeActivityView(props: HomeViewProps) {
  const [workspaceFilter, setWorkspaceFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [, tick] = useState(0);

  useEffect(() => {
    if (!props.shown) return;
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, [props.shown]);

  // Reset workspace filter when switching server filter so we don't strand on another server's workspace.
  useEffect(() => {
    setWorkspaceFilter("all");
  }, [props.serverFilter]);

  const multiServer = props.links.length > 1;
  const filteredLinks = useMemo(
    () => (props.serverFilter === "all" ? props.links : props.links.filter((l) => l.key === props.serverFilter)),
    [props.links, props.serverFilter],
  );

  const now = Date.now();
  const q = query.trim().toLowerCase();

  // Workspace filter chips derived from live sessions, bot posts, and recent activity across filtered servers.
  const workspaceChips = useMemo(() => {
    const map = new Map<string, { key: string; name: string; count: number; serverName: string }>();
    const touch = (server: string, serverName: string, dir: string, homeDir: string) => {
      if (!dir) return;
      const norm = normalizeDir(dir) || dir;
      const key = `${server}\n${norm}`;
      const existing = map.get(key);
      if (existing) existing.count += 1;
      else map.set(key, { key, name: workspaceDisplayName(dir, homeDir), count: 1, serverName });
    };
    for (const l of filteredLinks) {
      if (l.status !== "connected") continue;
      for (const s of l.sessions ?? []) {
        if (s.assistant) continue;
        const ws = s.coordinator ? s.coordinator.workspace : (s.workspaceDir ?? s.dir);
        touch(l.key, l.name, ws, l.home);
      }
      for (const p of l.botPosts ?? []) {
        touch(l.key, l.name, p.workspace, l.home);
      }
      for (const item of props.activityByServer[l.key]?.items ?? []) {
        touch(l.key, l.name, item.workspace, l.home);
      }
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, 10);
  }, [filteredLinks, props.activityByServer]);

  const effectiveWsFilter =
    workspaceFilter === "all" || workspaceChips.some((c) => c.key === workspaceFilter) ? workspaceFilter : "all";

  const matchesWsFilter = (server: string, wsDir: string | undefined): boolean => {
    if (effectiveWsFilter === "all") return true;
    if (!wsDir) return false;
    const sep = effectiveWsFilter.indexOf("\n");
    if (sep < 0) return sameDir(wsDir, effectiveWsFilter);
    return effectiveWsFilter.slice(0, sep) === server && sameDir(wsDir, effectiveWsFilter.slice(sep + 1));
  };

  const filterLine = (l: HomeLine): boolean => {
    const ws = l.session.assistant
      ? undefined
      : l.session.coordinator
        ? l.session.coordinator.workspace
        : (l.session.workspaceDir ?? l.session.dir);
    if (!matchesWsFilter(l.server, ws)) return false;
    if (!q) return true;
    return `${l.title} ${l.where} ${l.words ?? ""}`.toLowerCase().includes(q);
  };

  const filterAlert = (a: HomeBotAlert): boolean => {
    if (!matchesWsFilter(a.server, a.post.workspace)) return false;
    if (!q) return true;
    return `${a.title} ${a.where} ${a.line}`.toLowerCase().includes(q);
  };

  const liveSummary = home(filteredLinks, now);
  const hasLiveItems =
    liveSummary.alerts.some(filterAlert) ||
    liveSummary.needs.some(filterLine) ||
    liveSummary.done.some(filterLine) ||
    liveSummary.working.some(filterLine) ||
    liveSummary.limited.some(filterLine) ||
    liveSummary.other.some(filterLine);

  const recentItems = useMemo(
    () =>
      buildHomeActivity({
        servers: props.links,
        activityByServer: props.activityByServer,
        serverFilter: props.serverFilter,
        workspaceFilter: effectiveWsFilter,
        query,
      }),
    [props.links, props.activityByServer, props.serverFilter, effectiveWsFilter, query],
  );

  const anyLoading = filteredLinks.some((l) => l.status === "connected" && props.activityByServer[l.key]?.loading);
  const activityErrors = filteredLinks
    .filter((l) => l.status === "connected" && !!props.activityByServer[l.key]?.error)
    .map((l) => ({ key: l.key, name: l.name, error: props.activityByServer[l.key]!.error! }));
  const offlineLinks = filteredLinks.filter((l) => l.status === "offline");
  const connected = props.links.some((l) => l.status === "connected");

  const openActivityItem = (item: RecentActivityItem) => {
    const srv = props.links.find((l) => l.key === item.server);
    if (!srv) return;
    if (item.kind === "conversation") {
      props.onPickArchived(srv, item.workspace, item.channelId, item.conversation.sessionId, item.conversation.harness ?? "claude");
      return;
    }
    if (item.post.threadSessionId) {
      props.onPickArchived(srv, item.workspace, item.channelId, item.post.threadSessionId, item.post.threadHarness ?? "claude");
    } else {
      props.onPickChannel(srv, item.workspace, item.channelId);
    }
  };

  return (
    <section className="home-view" aria-label="Home Activity">
      <header className="home-topbar">
        <div className="home-topbar-left">
          <h1 className="home-topbar-title">Activity</h1>
          {multiServer && (
            <select
              className="home-server-select"
              aria-label="Filter by server"
              value={props.serverFilter}
              onChange={(e) => props.onServerFilter(e.target.value)}
            >
              <option value="all">All servers</option>
              {props.links.map((l) => (
                <option key={l.key} value={l.key}>
                  {l.name}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="home-topbar-right">
          <div className="home-search-wrap">
            <input
              type="search"
              className="home-search"
              placeholder="Filter activity…"
              aria-label="Filter activity"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="ch-topbar-btn"
            title="Refresh activity"
            aria-label="Refresh activity"
            disabled={!connected}
            onClick={props.onRefreshActivity}
          >
            Refresh
          </button>
          <button
            type="button"
            className="ch-topbar-btn"
            disabled={!connected}
            title="Open Folder… (⌘O)"
            onClick={props.onOpenFolder}
          >
            <Icon name="plus" />
            <span>Open Folder</span>
          </button>
        </div>
      </header>

      <div className="home-body">
        <div className="home-col">
          {offlineLinks.map((l) => {
            const hint = connectHint(l.error, l.server);
            return (
              <div key={l.key} className="server-error home-offline-card" role="status">
                <div className="home-offline-head">
                  <strong>{l.name}</strong>
                  <span className="conn conn-offline">offline</span>
                </div>
                {l.error && <p>{l.error}</p>}
                {hint && <p className="server-hint">{hint}</p>}
                <div className="server-error-actions">
                  <button type="button" onClick={() => l.retryNow()}>
                    Try again
                  </button>
                  <button type="button" onClick={() => props.onRemoveServer(l)}>
                    Remove server
                  </button>
                </div>
              </div>
            );
          })}

          {workspaceChips.length >= 2 && (
            <div className="home-ws-filters" role="group" aria-label="Filter by workspace">
              <button
                type="button"
                className={"home-ws-chip" + (effectiveWsFilter === "all" ? " active" : "")}
                aria-pressed={effectiveWsFilter === "all"}
                onClick={() => setWorkspaceFilter("all")}
              >
                All
              </button>
              {workspaceChips.map((chip) => {
                const active = effectiveWsFilter === chip.key;
                return (
                  <button
                    key={chip.key}
                    type="button"
                    className={"home-ws-chip" + (active ? " active" : "")}
                    aria-pressed={active}
                    title={multiServer ? `${chip.name} · ${chip.serverName}` : chip.name}
                    onClick={() => setWorkspaceFilter(active ? "all" : chip.key)}
                  >
                    {chip.name}
                  </button>
                );
              })}
            </div>
          )}

          <HomeList
            links={filteredLinks}
            shown={props.shown}
            filterLine={filterLine}
            filterAlert={filterAlert}
            onPick={props.onPickSession}
            onPickChannel={props.onPickChannel}
          />

          <section className="home-recent-section" aria-label="Recent activity">
            <div className="home-section-head">
              <h2>
                Recent activity
                {recentItems.length > 0 && <span className="home-count">{recentItems.length}</span>}
              </h2>
              {anyLoading && <span className="home-loading">Refreshing…</span>}
            </div>

            {activityErrors.map((err) => (
              <div key={err.key} className="server-error home-offline-card" role="alert">
                <p>
                  Couldn&apos;t load recent activity{multiServer ? ` from ${err.name}` : ""}: {err.error}
                </p>
                <div className="server-error-actions">
                  <button type="button" onClick={props.onRefreshActivity}>
                    Retry
                  </button>
                </div>
              </div>
            ))}

            {recentItems.length > 0 ? (
              <div className="home-act-list">
                {recentItems.map((item) => {
                  const age = relTime(item.at, now);
                  const isBot = item.kind === "bot";
                  const botClass = isBot
                    ? item.post.status === "error"
                      ? "error"
                      : item.post.status === "attention"
                        ? "attention"
                        : "ok"
                    : "";
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={"home-act-row" + (item.unread ? " unread" : "")}
                      title={`${item.title}\n${item.workspaceName} · #${item.channelName}${item.preview ? `\n${item.preview}` : ""}`}
                      onClick={() => openActivityItem(item)}
                    >
                      <span className="home-act-top">
                        {isBot ? (
                          <span className={`ch-bot-badge home-bot-badge ${botClass}`}>BOT</span>
                        ) : (
                          <span className="home-act-mark" aria-hidden>
                            <HarnessLogo harness={item.conversation.harness ?? "claude"} />
                          </span>
                        )}
                        {item.unread && <span className="unread-dot" aria-label="Unread" />}
                        <span className="home-act-title">{item.title}</span>
                        <span className="home-ws-pill">{item.workspaceName}</span>
                        <span className="home-ch-pill">#{item.channelName}</span>
                        {multiServer && props.serverFilter === "all" && (
                          <span className="home-srv-pill">{item.serverName}</span>
                        )}
                        {age && <span className="home-age">{age}</span>}
                      </span>
                      {item.preview && <span className="home-act-preview">{item.preview}</span>}
                    </button>
                  );
                })}
              </div>
            ) : !anyLoading && activityErrors.length === 0 && !hasLiveItems ? (
              <div className="home-empty">
                <p>
                  {q || effectiveWsFilter !== "all"
                    ? "No matching activity."
                    : connected
                      ? "No recent activity across workspaces yet."
                      : "Connecting to server…"}
                </p>
                {connected && !q && effectiveWsFilter === "all" && (
                  <button type="button" className="ch-topbar-btn" onClick={props.onOpenFolder}>
                    <Icon name="plus" />
                    <span>Open Folder…</span>
                  </button>
                )}
              </div>
            ) : !anyLoading && activityErrors.length === 0 ? (
              <p className="home-recent-empty">No past threads or job runs yet.</p>
            ) : null}
          </section>
        </div>
      </div>
    </section>
  );
}
