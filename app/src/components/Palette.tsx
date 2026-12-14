import { useEffect, useMemo, useRef, useState } from "react";
import type { Conversation, Harness, Session } from "../lib/api";
import { channelsForWorkspace, convChannelId, sessionChannelId, workspaceSessions } from "../lib/channels";
import type { ServerLink } from "../lib/connection";
import { baseName } from "../lib/files";
import { rank, sessionScore } from "../lib/fuzzy";
import { parseSessionLink } from "../lib/sessionLocal";
import { sessionTitle, tildify } from "../lib/sessions";
import type { Tab } from "../lib/tabs";
import { Dialog } from "./Dialog";
import { StateMark } from "./StateMark";

export type PaletteItem =
  | {
      kind: "workspace";
      key: string;
      tabIndex: number;
      server: string;
      dir: string;
      title: string;
      side: string;
      badge: string;
      searchTitle: string;
      searchSide: string;
      searchExtra: string;
    }
  | {
      kind: "channel";
      key: string;
      server: string;
      dir: string;
      channelId: string;
      channelName: string;
      title: string;
      side: string;
      badge: string;
      searchTitle: string;
      searchSide: string;
      searchExtra: string;
    }
  | {
      kind: "live";
      key: string;
      link: ServerLink;
      session: Session;
      title: string;
      side: string;
      badge: string;
      searchTitle: string;
      searchSide: string;
      searchExtra: string;
    }
  | {
      kind: "archived";
      key: string;
      link: ServerLink;
      dir: string;
      channelId: string;
      conversation: Conversation;
      harness: Harness;
      title: string;
      side: string;
      badge: string;
      searchTitle: string;
      searchSide: string;
      searchExtra: string;
    };

export function buildPaletteItems(opts: {
  tabs: Tab[];
  links: ServerLink[];
  archivedByWs: Map<string, Conversation[]>;
}): PaletteItem[] {
  const { tabs, links, archivedByWs } = opts;
  const multiServer = links.length > 1;
  const linkByKey = new Map(links.map((l) => [l.key, l]));
  const openWorkspaces = tabs
    .map((tab, index) => ({ tab, index }))
    .filter((x): x is { tab: Tab & { dir: string }; index: number } => x.index > 0 && x.tab.dir !== null);

  const items: PaletteItem[] = [];

  // 1. Live active threads across all links.
  const liveIdsByWs = new Map<string, Set<string>>();
  for (const link of links) {
    for (const s of link.sessions ?? []) {
      if (s.coordinator) continue;
      const wsDir = s.workspaceDir ?? s.dir;
      const wsName = baseName(wsDir) || wsDir;
      const folder = tildify(wsDir, link.home);
      const title = sessionTitle(s);

      if (!s.assistant) {
        const wsKey = `${link.key}\n${wsDir}`;
        let set = liveIdsByWs.get(wsKey);
        if (!set) {
          set = new Set<string>();
          liveIdsByWs.set(wsKey, set);
        }
        if (s.sessionId) set.add(s.sessionId);
        for (const seg of s.segmentIds ?? []) set.add(seg);
      }

      if (s.assistant) {
        const side = multiServer ? `Home · ${link.name}` : "Home";
        items.push({
          kind: "live",
          key: `live:${link.key}/${s.name}`,
          link,
          session: s,
          title,
          side,
          badge: "Active",
          searchTitle: title,
          searchSide: `${side} ${folder} ${link.name}`,
          searchExtra: `${s.name} ${s.title}`,
        });
      } else {
        const chId = sessionChannelId(s, link.channels, wsDir);
        const chName = channelsForWorkspace(link.channels, wsDir).find((c) => c.id === chId)?.name ?? "general";
        const sideParts = [`#${chName}`, wsName];
        if (multiServer) sideParts.push(link.name);
        if (s.work?.branch) sideParts.push(s.work.branch);
        items.push({
          kind: "live",
          key: `live:${link.key}/${s.name}`,
          link,
          session: s,
          title,
          side: sideParts.join(" · "),
          badge: "Active",
          searchTitle: title,
          searchSide: `#${chName} ${chName} ${wsName} ${folder} ${link.name}`,
          searchExtra: `${s.name} ${s.title} ${s.work?.branch ?? ""}`,
        });
      }
    }
  }

  // 2. Open workspaces (tabs.slice(1)).
  const openWsKeys = new Set<string>();
  for (const { tab, index } of openWorkspaces) {
    const dir = tab.dir;
    const link = linkByKey.get(tab.server);
    const wsName = baseName(dir) || dir;
    const folder = link ? tildify(dir, link.home) : dir;
    const serverName = link?.name ?? tab.server;
    openWsKeys.add(`${tab.server}\n${dir}`);
    items.push({
      kind: "workspace",
      key: `ws:${tab.server}\n${dir}`,
      tabIndex: index,
      server: tab.server,
      dir,
      title: wsName,
      side: multiServer ? `${serverName} · ${folder}` : folder,
      badge: "Workspace",
      searchTitle: wsName,
      searchSide: `${folder} ${serverName}`,
      searchExtra: dir,
    });
  }

  // 3. Channels in open workspaces and connected workspaces with custom channels.
  const pushWorkspaceChannels = (server: string, dir: string, link: ServerLink | undefined) => {
    const wsName = baseName(dir) || dir;
    const folder = link ? tildify(dir, link.home) : dir;
    const serverName = link?.name ?? server;
    const channels = channelsForWorkspace(link?.channels ?? null, dir);
    for (const ch of channels) {
      items.push({
        kind: "channel",
        key: `ch:${server}\n${dir}\n${ch.id}`,
        server,
        dir,
        channelId: ch.id,
        channelName: ch.name,
        title: `#${ch.name}`,
        side: multiServer ? `${wsName} · ${serverName}` : wsName,
        badge: "Channel",
        searchTitle: ch.name,
        searchSide: `#${ch.name} ${wsName} ${folder} ${serverName}`,
        searchExtra: `#${ch.name} ${ch.id}`,
      });
    }
  };

  for (const { tab } of openWorkspaces) {
    pushWorkspaceChannels(tab.server, tab.dir, linkByKey.get(tab.server));
  }
  for (const link of links) {
    if (link.status !== "connected" || !link.channels?.workspaces) continue;
    for (const [wsDir, entry] of Object.entries(link.channels.workspaces)) {
      if (openWsKeys.has(`${link.key}\n${wsDir}`)) continue;
      if (!entry?.channels?.length) continue;
      pushWorkspaceChannels(link.key, wsDir, link);
    }
  }

  // 4. Archived threads in open workspaces (newest first, deduplicated against live threads).
  for (const { tab } of openWorkspaces) {
    const dir = tab.dir;
    const link = linkByKey.get(tab.server);
    if (!link) continue;
    const wsKey = `${tab.server}\n${dir}`;
    const convs = archivedByWs.get(wsKey);
    if (!convs?.length) continue;
    const liveIds = liveIdsByWs.get(wsKey);
    const liveWs = workspaceSessions(link.sessions ?? [], dir);
    const wsLiveIds = new Set<string>(liveIds);
    for (const s of liveWs) {
      if (s.sessionId) wsLiveIds.add(s.sessionId);
      for (const seg of s.segmentIds ?? []) wsLiveIds.add(seg);
    }
    const channels = channelsForWorkspace(link.channels, dir);
    const wsName = baseName(dir) || dir;
    const folder = tildify(dir, link.home);
    const sorted = [...convs].sort((a, b) => b.updatedAt - a.updatedAt);

    for (const conv of sorted) {
      if (wsLiveIds.has(conv.sessionId)) continue;
      const chId = convChannelId(conv, link.channels, dir);
      const chName = channels.find((c) => c.id === chId)?.name ?? "general";
      const harness: Harness = conv.harness ?? "claude";
      const side = multiServer ? `#${chName} · ${wsName} · ${link.name}` : `#${chName} · ${wsName}`;
      items.push({
        kind: "archived",
        key: `arch:${link.key}\n${dir}\n${conv.sessionId}`,
        link,
        dir,
        channelId: chId,
        conversation: conv,
        harness,
        title: conv.title,
        side,
        badge: "Archived",
        searchTitle: conv.title,
        searchSide: `#${chName} ${chName} ${wsName} ${folder} ${link.name}`,
        searchExtra: `${conv.openingPrompt ?? ""} Archived`,
      });
    }
  }

  return items;
}

export function scorePaletteItem(query: string, item: PaletteItem): number | null {
  const s = sessionScore(query, item.searchTitle, item.searchSide, item.searchExtra);
  if (s === null) return null;
  // Slightly prefer live active threads over archived threads on identical scores when filtering.
  if (query.trim() && item.kind === "live") return s + 0.5;
  return s;
}

// ⌘K: jump to any open workspace, channel, live active thread, or archived thread.
export function Palette(props: {
  tabs: Tab[];
  links: ServerLink[];
  onPickSession: (link: ServerLink, name: string) => void;
  onPickWorkspace: (index: number) => void;
  onPickChannel: (server: string, dir: string, channelId: string) => void;
  onPickArchived: (link: ServerLink, dir: string, channelId: string, sessionId: string, harness: Harness) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const [archivedByWs, setArchivedByWs] = useState<Map<string, Conversation[]>>(() => new Map());

  const mountedRef = useRef(true);
  const fetchReqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const openTargets = props.tabs
    .slice(1)
    .filter((t): t is Tab & { dir: string } => t.dir !== null)
    .map((t) => {
      const l = props.links.find((x) => x.key === t.server);
      return { server: t.server, dir: t.dir, link: l };
    });

  const wsFetchKey = openTargets
    .map((x) => `${x.server}\n${x.dir}\n${x.link?.status === "connected" && x.link.api ? x.link.id : ""}`)
    .join("\t");

  useEffect(() => {
    const reqId = ++fetchReqRef.current;
    let alive = true;
    for (const target of openTargets) {
      const api = target.link?.status === "connected" ? target.link.api : null;
      if (!api) continue;
      const wsKey = `${target.server}\n${target.dir}`;
      void api.conversations(target.dir).then(
        (convs) => {
          if (!alive || !mountedRef.current || fetchReqRef.current !== reqId) return;
          setArchivedByWs((prev) => {
            const next = new Map(prev);
            next.set(wsKey, convs);
            return next;
          });
        },
        () => {},
      );
    }
    return () => {
      alive = false;
    };
  }, [wsFetchKey]);

  const all = useMemo(
    () => buildPaletteItems({ tabs: props.tabs, links: props.links, archivedByWs }),
    [props.tabs, props.links, archivedByWs],
  );
  const items = useMemo(() => {
    const link = parseSessionLink(query.trim());
    if (link) return all.filter((i) => i.kind === "live" && i.link.key === link.server && i.session.name === link.session);
    return rank(all, (i) => scorePaletteItem(query, i), 60);
  }, [all, query]);
  const activeIndex = items.length ? Math.min(sel, items.length - 1) : 0;

  const pick = (item: PaletteItem | undefined) => {
    if (!item) return;
    if (item.kind === "workspace") props.onPickWorkspace(item.tabIndex);
    else if (item.kind === "channel") props.onPickChannel(item.server, item.dir, item.channelId);
    else if (item.kind === "live") props.onPickSession(item.link, item.session.name);
    else props.onPickArchived(item.link, item.dir, item.channelId, item.conversation.sessionId, item.harness);
  };

  return (
    <Dialog onClose={props.onClose} className="palette">
      <input
        className="palette-input"
        autoFocus
        placeholder="Jump to workspace, channel, or thread…"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setSel(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") setSel((n) => Math.min(n + 1, Math.max(0, items.length - 1)));
          else if (e.key === "ArrowUp") setSel((n) => Math.max(n - 1, 0));
          else if (e.key === "Enter") pick(items[activeIndex]);
          else return;
          e.preventDefault();
        }}
      />
      <ul className="list" role="listbox">
        {items.map((item, n) => (
          <li
            key={item.key}
            role="option"
            aria-selected={n === activeIndex}
            ref={n === activeIndex ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
            className={"list-item" + (n === activeIndex ? " selected" : "")}
            onMouseMove={() => setSel(n)}
            onClick={() => pick(item)}
          >
            <span className="row-mark">
              {item.kind === "live" && (item.session.state === "waiting" || item.session.unread) && <StateMark s={item.session} />}
              {item.kind === "channel" && (
                <span className="palette-mark-hash" aria-hidden>
                  #
                </span>
              )}
              {item.kind === "archived" && <span className="ch-card-archived-mark" aria-hidden />}
            </span>
            <span className="list-main">{item.title}</span>
            <span className="list-side">{item.side}</span>
            <span className={"palette-badge" + (item.kind === "archived" ? " archived" : "")}>{item.badge}</span>
          </li>
        ))}
        {items.length === 0 && (
          <li className="list-empty">{all.length ? "No matches." : "No workspaces, channels, or threads."}</li>
        )}
      </ul>
    </Dialog>
  );
}
