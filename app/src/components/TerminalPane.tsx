import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { ApiError, type Conversation, type Harness, type Kind, type Marker, type Pill, type Port, type Session } from "../lib/api";
import { errorText, type ServerLink } from "../lib/connection";
import { dropAt, dropTarget, equalShares, forget, moveDivider, prune, removePane, show, unsplit, type Panes, type Side } from "../lib/panes";
import { freeName, pastedImages, plainName, upload, type Item } from "../lib/transfers";
import { earlier, folderSessions, hasState, isAntigravity, isChatable, isClaude, lastActivity, listItems, moveItem, pickSession, sessionReference, sessionTitle } from "../lib/sessions";
import { ICON_GLYPH, ICON_LABEL, MARKER_COLORS, MARKER_ICONS, filterConvsByMarker, filterItemsByMarker, groupItemsByMarker, markerId, markerKey, usedMarkers } from "../lib/markers";
import { dragHover } from "../lib/place";
import { relTime } from "../lib/time";
import { Splitter } from "./Splitter";
import { TerminalView } from "./TerminalView";
import { StateMark } from "./StateMark";
import { InboxSummary } from "./InboxSummary";
import { AssistantGroup } from "./AssistantGroup";
import { SecretDialog } from "./SecretDialog";
import { inbox } from "../lib/inbox";
import { jobsOpen, jobsWords } from "../lib/jobs";
import { JobsPopover } from "./JobsPopover";
import { contextMeter, handoffError, handoffNews, handoffTargets, handoffWords } from "../lib/handoff";
import { RunBar } from "./RunBar";
import { runBar } from "../lib/runs";
import { openWebLink } from "../lib/links";
import { branchLine, overlapLabel, overlapTooltip } from "../lib/work";
import { hasSwitch, pick as pickView, pickedKey, prune as pruneViews, readPicked, viewFor, whyNoChat, type View } from "../lib/chatview";
import { useSettings } from "../lib/settings";
import { ChatView } from "./ChatView";
import { OverlapBanner } from "./OverlapBanner";
import { RelevanceBanner } from "./RelevanceBanner";
import { ViewSwitch } from "./ViewSwitch";
import { HarnessLogo, shortPillText } from "./HarnessLogo";

// Things the window reaches into the pane for: ⌘N, a kind of session started from elsewhere
// (Settings' Codex sign-in), and a session dropped here from another window at (x, y) in the page.
// release: another window took the session into one of its splits, so stop showing it here.
// dropFiles: files from Finder let go on a session's terminal.
// targets / send: a browser tab's Send to session (the folder's sessions, the focused split's
// first; a page's file pasted into one after a line saying where it's from).
// onScreen: the focused split's session, where the files pane's Send Path to Session types.
// toggleView: Show Chat or Terminal, on the focused split; canToggleView: whether its session can be shown as chat.
export type PaneActions = {
  newClaude: () => void;
  startKind: (kind: string) => void;
  dropIn: (name: string, x: number, y: number) => void;
  release: (name: string) => void;
  dropFiles: (name: string, items: Item[]) => void;
  targets: () => { name: string; title: string }[];
  // Pastes text into a session's prompt (a browser tab's Send to session).
  send: (name: string, text: string) => Promise<void>;
  onScreen: () => string | null;
  toggleView: () => void;
  canToggleView: () => boolean;
};
export const noActions: PaneActions = {
  newClaude: () => {},
  startKind: () => {},
  dropIn: () => {},
  release: () => {},
  dropFiles: () => {},
  targets: () => [],
  send: async () => {},
  onScreen: () => null,
  toggleView: () => {},
  canToggleView: () => false,
};

const EARLIER_KEY = "blimp.earlierOpen";
const MARKER_GROUP_KEY = "blimp.markerGroup";

// Where files dropped on a terminal go on the server.
const UPLOADS = ".blimp/uploads";

const STATE_LABEL: Record<Session["state"], string> = {
  working: "Working",
  waiting: "Waiting for you",
  done: "Idle",
  unknown: "",
};

// The chevron's kinds until the server's list comes (or if it can't be had).
const FALLBACK_KINDS: Kind[] = [
  { id: "claude", label: "Claude Code", available: true },
  { id: "shell", label: "Shell", available: true },
];

// No split narrower than this.
const MIN_SPLIT_PX = 160;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

// The views picked per session on a server (lib/chatview.ts), as saved now.
function savedViews(server: string) {
  try {
    return readPicked(localStorage.getItem(pickedKey(server)));
  } catch {
    return {};
  }
}

function sessionPill(s: Session): Pill | null {
  if (s.pill) return s.pill;
  if (!s.label) return null;
  const harness: Harness = isClaude(s)
    ? s.kind === "claude-glm" || s.kind === "claude-glm-morph"
      ? "glm"
      : "claude"
    : isAntigravity(s)
      ? "antigravity"
      : s.kind === "codex" || s.kind === "codex-login"
        ? "codex"
        : s.kind === "shell"
          ? "shell"
          : s.kind === "run"
            ? "run"
            : "custom";
  return { harness, text: s.label };
}

// A running session's row says when it's waiting on you, else its kind only if no pill is shown
// ("Working" and "Idle" are omitted because the mark already shows them).
const doing = (s: Session, hasPill: boolean) =>
  s.state === "waiting" ? STATE_LABEL.waiting : hasPill ? "" : s.kind === "shell" ? "Shell" : isClaude(s) ? "Claude Code" : "";

// A session being dragged from the list, and where it would land.
// The row (or split header) being dragged is drawn at the pointer, as grabbed: (dx, dy) from
// its corner, w by h. out: the pointer is outside the window (the window under it draws it).
// gap: over the list, the gap between its rows it would drop in (the row, with its whole group).
type Drag = {
  s: Session;
  label: string;
  x: number;
  y: number;
  dx: number;
  dy: number;
  w: number;
  h: number;
  row: boolean;
  out: boolean;
  target: { at: number; side: Side } | null;
  gap: number | null;
};

// Re-render every 30 s so "2m ago" stays true.
function useNow(ms: number) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

// The bottom pane: the folder's sessions in terminal splits, side by side, and on their right
// the list of them, as `claude --resume` scopes them: running ones (with their state), then
// earlier conversations. Dragging a running session from the list onto a terminal splits it.
// Above them all, in every tab, the assistant and its jobs (AssistantGroup) while it runs.
// panes: the splits, kept by the window's tab (it's in the URL); onPanes updates them.
// front: this tab is the one in front. showList: the list's show/hide button.
// onMoveOut: sessions leaving for another window (right-click > Open in New Window, or a drag let
// go outside the window at a point on screen); the pane then stops showing them.
// elsewhere: another window of this app shows the session. It's listed only there, and never picked
// to fill a terminal here. onTake: a session shown here on purpose (a click, a drag, a drop from
// another window); App has any other window showing it let it go.
export function TerminalPane(props: {
  link: ServerLink;
  dir: string;
  panes: Panes;
  onPanes: (f: (p: Panes) => Panes) => void;
  owned?: string[];
  onAddOwned: (names: string[]) => void;
  isPrimary: boolean;
  front: boolean;
  showList: boolean;
  onOpenPath: (path: string, line?: number, col?: number) => void;
  onOpenUrl: (url: string) => void;
  onNotice: (msg: string) => void;
  onMoveOut: (names: string[], at?: { x: number; y: number }) => void;
  claimedElsewhere: (name: string) => boolean;
  onTake: (name: string) => void;
  // A session dragged in another window is over this pane's window, here (page pixels): show
  // where it would land.
  hoverAt?: { x: number; y: number } | null;
  // A port a session here listens on: open it in a browser tab.
  onOpenPort: (p: Port) => void;
  // The chevron's "Models and keys…": Settings, at Models.
  onModels: () => void;
  // A row of the pinned Assistant group: that session, opened where it lives, as ⌘K opens one (App's pickSession).
  onPick: (name: string) => void;
  actions: { current: PaneActions };
}) {
  const { link, dir, panes: p, onPanes } = props;
  const api = link.status === "connected" ? link.api : null;
  const now = useNow(30_000);
  const loaded = link.sessions !== null;
  const running = folderSessions(link.sessions ?? [], dir);
  // Sessions shown at least once stay mounted, so switching back keeps their scrollback.
  const [mounted, setMounted] = useState<string[]>([]);
  // Just started: not in the server's list until its next update (about a second).
  const pending = useRef(new Map<string, number>()).current;
  const [convs, setConvs] = useState<Conversation[] | null>(null);
  const [menu, setMenu] = useState(false);
  // The server's kinds of session, fetched each time the chevron opens.
  const [kinds, setKinds] = useState<Kind[] | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState<Drag | null>(null);
  // Right-click menu on a session (its row or split header) or an Earlier conversation, at the pointer.
  const [ctx, setCtx] = useState<
    | { kind: "session"; name: string; x: number; y: number }
    | { kind: "past"; conv: Conversation; x: number; y: number }
    | null
  >(null);
  const [markerFilter, setMarkerFilter] = useState<string | null>(null);
  const [markerGroup, setMarkerGroup] = useState(() => {
    try {
      return localStorage.getItem(MARKER_GROUP_KEY) === "1";
    } catch {
      return false;
    }
  });
  const toggleMarkerGroup = () =>
    setMarkerGroup((g) => {
      const next = !g;
      try {
        localStorage.setItem(MARKER_GROUP_KEY, next ? "1" : "0");
      } catch {}
      return next;
    });
  // A session's jobs popover, under (or over) its row's "2 jobs".
  const [jobsAt, setJobsAt] = useState<{ name: string; at: DOMRect } | null>(null);
  // Give a Secret's dialog, for this session.
  const [secretFor, setSecretFor] = useState<string | null>(null);
  const [listWidth, setListWidth] = useState(230);
  // Run bars closed with ×, by their key (lib/runs.ts): until a reply with other commands.
  const [hiddenRuns, setHiddenRuns] = useState<string[]>([]);
  // Dismissed overlap banner signatures, isolated per session name so switching sessions preserves state.
  const [dismissedOverlaps, setDismissedOverlaps] = useState<Record<string, string>>({});
  // Optimistically dismissed relevance ping ids while POST /pings/:id/dismiss settles.
  const [dismissedPings, setDismissedPings] = useState<Set<string>>(() => new Set());
  // Chat or Terminal, per split (lib/chatview.ts): the setting, unless a view was picked for the session on
  // this Mac. Every tab and window shares the picks in localStorage, read again before each change so one
  // tab's pick doesn't undo another's. Each server's are kept apart: this pane reads, writes and prunes only its own.
  const settings = useSettings();
  const [picked, setPicked] = useState(() => savedViews(link.key));
  const changePicked = (f: (q: Record<string, View>) => Record<string, View>) => {
    const next = f(savedViews(link.key));
    try {
      localStorage.setItem(pickedKey(link.key), JSON.stringify(next));
    } catch {}
    setPicked(next);
  };
  const viewOf = (s: Session | undefined): View => (s ? viewFor(s, settings.sessionView, picked) : "terminal");
  const setView = (name: string, v: View) => changePicked((q) => pickView(q, name, v));
  // Sessions whose chat has been on screen: their ChatView stays mounted, hidden, beside the terminal.
  const chatted = useRef(new Set<string>()).current;
  const box = useRef<HTMLDivElement>(null);
  // Moved to another window: not picked to fill an empty terminal here (the user can still
  // click or drag them back).
  const away = useRef(new Set<string>()).current;
  const seenElsewhere = useRef(new Set<string>()).current;
  const pastes = useRef(new Map<string, (text: string) => void>()).current;
  // A split's chat on screen takes the files let go on it (ChatView), in place of its terminal.
  const chatDrops = useRef(new Map<string, (items: Item[]) => void>()).current;
  // And the text pasted into its session from elsewhere (send), into its message box.
  const chatPastes = useRef(new Map<string, (text: string) => void>()).current;
  // Divider positions, for the splits they were dragged for (another set of splits: equal again).
  const [sizes, setSizes] = useState<{ names: string; shares: number[] }>({ names: "", shares: [] });
  const terms = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  // Ended from here: still listed until the server's next update, but not to be shown again.
  const ended = useRef(new Set<string>()).current;
  // A drag ends with a pointerup on the row it started from: that click isn't a click.
  const dragged = useRef(false);
  // Ends a drag in progress: also when the tab closes mid-drag.
  const endDrag = useRef(() => {});
  useEffect(() => () => endDrag.current(), []);
  // Continue in New Session, asked for here: by session, whether its handoff was seen being written.
  const handing = useRef(new Map<string, boolean>()).current;

  const isRunning = (name: string) => running.some((s) => s.name === name);
  for (const name of pending.keys()) if (isRunning(name) || Date.now() - pending.get(name)! > 15_000) pending.delete(name);
  for (const name of ended) if (loaded && !isRunning(name)) ended.delete(name);
  for (const name of away) {
    if (props.claimedElsewhere(name)) seenElsewhere.add(name);
    else if (seenElsewhere.has(name)) {
      away.delete(name);
      seenElsewhere.delete(name);
    }
  }
  for (const name of seenElsewhere) if (!away.has(name)) seenElsewhere.delete(name);
  const alive = (name: string) => !ended.has(name) && (isRunning(name) || pending.has(name));
  const live = running.filter((s) => !ended.has(s.name));

  // Splits whose session ended close; with none left, show another one of this folder's.
  const fill = (q: Panes) => {
    const next = prune(q, alive);
    const allowed = props.isPrimary ? null : new Set([...(next.owned ?? []), ...next.panes, ...next.groups.flat()]);
    const pick = next.panes.length
      ? null
      : pickSession(live.filter((s) => (!allowed || allowed.has(s.name)) && !away.has(s.name) && !props.claimedElsewhere(s.name)));
    return pick ? show(next, pick.name) : next;
  };
  const stale = loaded && fill(p) !== p;
  useEffect(() => {
    if (stale) onPanes(fill);
  });

  const shown = p.panes.join("\n");
  useEffect(() => {
    const add = p.panes.filter((n) => !mounted.includes(n));
    if (add.length) setMounted((m) => [...m, ...add]);
  }, [shown]);

  // Ended sessions leave the stack.
  const names = running.map((s) => s.name).join("\n");
  useEffect(() => {
    if (!loaded) return;
    setMounted((m) => m.filter((n) => alive(n) || p.panes.includes(n)));
  }, [names]);
  for (const n of chatted) if (!mounted.includes(n)) chatted.delete(n);

  // A session that ended is forgotten, so a later one with its name starts from the setting.
  const serverNames = (link.sessions ?? []).map((s) => s.name).join("\n");
  useEffect(() => {
    if (link.status !== "connected" || !link.sessions) return;
    const live = link.sessions.map((s) => s.name);
    const saved = savedViews(link.key);
    if (Object.keys(pruneViews(saved, live)).length < Object.keys(saved).length) changePicked((q) => pruneViews(q, live));
  }, [serverNames, link.status]);

  // Each split's share of the width. A split added, closed or moved makes them equal again.
  const shares = sizes.names === shown ? sizes.shares : equalShares(p.panes.length);
  const sharesRef = useRef(shares);
  sharesRef.current = shares;
  const lefts = shares.map((_, i) => shares.slice(0, i).reduce((a, b) => a + b, 0));

  // Earlier conversations: on open, and when a session starts or ends here.
  const ids = running.map((s) => s.sessionId ?? "").join("\n");
  useEffect(() => {
    if (!api) return;
    let live = true;
    api.conversations(dir).then(
      (c) => live && setConvs(c),
      () => live && setConvs([]),
    );
    return () => void (live = false);
  }, [api, dir, ids]);

  const start = async (body: { kind?: string; resume?: string }) => {
    setMenu(false);
    if (!api) return props.onNotice("Not connected.");
    if (busy) return;
    setBusy(true);
    try {
      const { name } = await api.createSession({ dir, ...body });
      pending.set(name, Date.now());
      showHere(name);
    } catch (e) {
      props.onNotice(`Couldn't start a session: ${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };
  props.actions.current = {
    newClaude: () => void start({}),
    startKind: (kind) => void start({ kind }),
    // At the drop point, over the list (add without splitting), or fallback when a tab came forward.
    dropIn: (name, x, y) => {
      away.delete(name);
      seenElsewhere.delete(name);
      props.onAddOwned([name]);
      props.onTake(name);
      const t = targetAt(x, y);
      if (t) return onPanes((q) => dropAt(q, name, t.at, t.side));
      if (overListAt(x, y)) return onPanes((q) => (q.panes.length ? q : show(q, name)));
      onPanes((q) => (q.panes.length ? (props.owned !== undefined || !props.isPrimary ? q : dropAt(q, name, q.panes.length - 1, "right")) : show(q, name)));
    },
    release: (name) => {
      away.add(name);
      onPanes((q) => forget(q, [name]));
    },
    // Uploads them to ~/.blimp/uploads under plain names, then types their paths in, as a paste:
    // Claude reads a file (a screenshot, say) from a path in the prompt.
    // In chat view they're attached to the message instead.
    dropFiles: (name, items) => (chatDrops.has(name) ? chatDrops.get(name)!(items) : void uploadInto(name, items)),
    targets: () => {
      const focused = p.panes[p.focus];
      const list = listed.filter((s) => !ended.has(s.name));
      return [...list.filter((s) => s.name === focused), ...list.filter((s) => s.name !== focused)].map((s) => ({ name: s.name, title: sessionTitle(s) }));
    },
    // On one line, so a shell doesn't run it. A session not on screen is shown first (its
    // terminal takes the paste once it's up). In chat view its message box takes it, unsent, as Claude's
    // input box would: typed into the terminal under the chat, it would land there unseen.
    send: async (name, text) => {
      const into = viewOf(sessionOf(name)) === "chat" ? chatPastes : pastes;
      if (!into.has(name)) showHere(name);
      for (let i = 0; i < 50 && !into.has(name); i++) await new Promise((r) => setTimeout(r, 100));
      into.get(name)?.(text);
    },
    onScreen: () => {
      const name = p.panes[p.focus];
      return name && pastes.has(name) ? name : null;
    },
    toggleView: () => {
      const s = sessionOf(p.panes[p.focus]);
      if (s && !whyNoChat(s)) setView(s.name, viewOf(s) === "chat" ? "terminal" : "chat");
    },
    canToggleView: () => {
      const s = sessionOf(p.panes[p.focus]);
      return !!s && !whyNoChat(s);
    },
  };

  const uploadInto = async (name: string, items: Item[]) => {
    const paths = await uploadAll(items);
    if (paths.length) pastes.get(name)?.(paths.join(" ") + " ");
  };

  const uploadAll = async (items: Item[]): Promise<string[]> => {
    const api = link.api;
    if (!api || !link.home || !items.length) return [];
    const dir = `${link.home}/${UPLOADS}`;
    // Each folder of the path (409 once it's there).
    for (let i = 1; i <= UPLOADS.split("/").length; i++) await api.fsMkdir(`${link.home}/${UPLOADS.split("/").slice(0, i).join("/")}`).catch(() => {});
    const taken = new Set((await api.fsList(dir).catch(() => ({ entries: [] }))).entries.map((e) => e.name));
    const paths: string[] = [];
    for (const item of items) {
      const as = freeName(plainName(item.name), taken);
      taken.add(as);
      const path = await upload(link, dir, item, "new", as);
      if (path) paths.push(path);
    }
    return paths;
  };

  // Agent writes a handoff; once the new session has started (lib/handoff.ts), it opens in a split to
  // the right of this one. Optional targetKind starts the new session on a different harness/model.
  const handOff = async (s: Session, targetKind?: string) => {
    setCtx(null);
    if (!api) return props.onNotice("Not connected.");
    handing.set(s.name, false);
    try {
      await api.handoff(s.name, targetKind ? { kind: targetKind } : undefined);
    } catch (e) {
      handing.delete(s.name);
      props.onNotice(handoffError(e));
    }
  };
  const handoffs = (link.sessions ?? []).map((s) => (s.handoff ? `${s.name}:${s.handoff.state}` : "")).join(",");
  useEffect(() => {
    if (!handing.size || !link.sessions) return;
    for (const n of handoffNews(handing, link.sessions)) {
      const child = n.child;
      if (!child) {
        props.onNotice(`The handoff didn't finish: ${n.error}`);
        continue;
      }
      pending.set(child, Date.now());
      away.delete(child);
      seenElsewhere.delete(child);
      props.onAddOwned([child]);
      props.onTake(child);
      onPanes((q) => {
        const i = q.panes.indexOf(n.parent);
        return q.panes.length ? dropAt(q, child, i >= 0 ? i : q.panes.length - 1, "right") : show(q, child);
      });
    }
  }, [handoffs]);
  // A command from Claude's reply, run in a session of its own, in a split to the right of Claude's.
  const runCommand = async (claude: string, command: string) => {
    if (!api) return props.onNotice("Not connected.");
    try {
      const { name } = await api.run(claude, command);
      pending.set(name, Date.now());
      showBeside(claude, name);
    } catch (e) {
      props.onNotice(`Couldn't run it: ${errorText(e)}`);
    }
  };
  const showBeside = (claude: string, name: string) => {
    away.delete(name);
    seenElsewhere.delete(name);
    props.onAddOwned([name]);
    props.onTake(name);
    onPanes((q) => (q.panes.includes(claude) ? dropAt(q, name, q.panes.indexOf(claude), "right") : show(q, name)));
  };
  // Refused while Claude asks something: the notice says so.
  const sendRunResult = (run: Session) => void api?.sendRunResult(run.name).catch((e) => props.onNotice(errorText(e)));

  const showHere = (name: string) => {
    away.delete(name);
    seenElsewhere.delete(name);
    props.onAddOwned([name]);
    props.onTake(name);
    onPanes((q) => show(q, name));
  };

  const moveOut = (names: string[], at?: { x: number; y: number }) => {
    setCtx(null);
    for (const n of names) away.add(n);
    onPanes((q) => forget(q, names));
    props.onMoveOut(names, at);
  };

  const end = async (s: Session) => {
    setConfirm(null);
    if (!api) return;
    try {
      await api.endSession(s.name);
      // The re-render this causes closes its split (the effect above), with `ended` up to date.
      ended.add(s.name);
      setMounted((m) => m.filter((n) => n !== s.name));
    } catch (e) {
      props.onNotice(`Couldn't end ${s.title}: ${errorText(e)}`);
    }
  };

  // An idle Claude session ends at once: nothing is lost, its conversation can be resumed.
  // Anything that may be busy (working, waiting, a shell) asks first.
  const trash = (s: Session) => (isClaude(s) && s.state === "done" ? void end(s) : setConfirm(s.name));

  const past = convs ? earlier(convs, running) : [];
  // Earlier conversations fold away (folded at first); the choice is kept on this computer.
  const [showEarlier, setShowEarlier] = useState(() => {
    try {
      return localStorage.getItem(EARLIER_KEY) === "open";
    } catch {
      return false;
    }
  });
  const toggleEarlier = () =>
    setShowEarlier((o) => {
      try {
        localStorage.setItem(EARLIER_KEY, o ? "closed" : "open");
      } catch {}
      return !o;
    });

  // Ports the folder's sessions listen on. One that opens while the pane is up is announced
  // (not the ones already open when it first loads), until opened, closed or 20 s pass.
  const ports = link.ports.filter((x) => running.some((s) => s.name === x.session));
  const seenPorts = useRef<Set<number> | null>(null);
  const [fresh, setFresh] = useState<Port | null>(null);
  const portsKey = ports.map((x) => x.port).join(",");
  // The link can receive its first ports between render and this effect. Read both from the same render.
  const portsKnown = link.portsKnown;
  useEffect(() => {
    if (!loaded || !portsKnown) return;
    if (!seenPorts.current) return void (seenPorts.current = new Set(ports.map((x) => x.port)));
    const added = ports.find((x) => !seenPorts.current!.has(x.port));
    for (const x of ports) seenPorts.current.add(x.port);
    if (added) setFresh(added);
    else if (fresh && !ports.some((x) => x.port === fresh.port)) setFresh(null);
  }, [portsKey, loaded, portsKnown]);
  useEffect(() => {
    if (!fresh) return;
    const t = setTimeout(() => setFresh(null), 20_000);
    return () => clearTimeout(t);
  }, [fresh]);

  const focusOn = (name: string) =>
    onPanes((q) => {
      const i = q.panes.indexOf(name);
      return i >= 0 && i !== q.focus ? { ...q, focus: i } : q;
    });
  const closeSplit = (name: string) =>
    onPanes((q) => {
      const i = q.panes.indexOf(name);
      return i >= 0 ? removePane(q, i) : q;
    });

  // Where a drag at (x, y) in the window would land: a half of the split under it.
  const targetAt = (x: number, y: number): Drag["target"] => {
    const r = terms.current?.getBoundingClientRect();
    if (!r || !r.width || x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
    return dropTarget(sharesRef.current, (x - r.left) / r.width);
  };

  const overListAt = (x: number, y: number) => {
    const el = list.current;
    if (!props.showList || !el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  };

  // The list's row (a session, or a split group) that has this session.
  const itemOf = (name: string) => itemsRef.current.findIndex((it) => (Array.isArray(it) ? it.some((x) => x.name === name) : it.name === name));

  // Over the list at (x, y): the gap between its rows a drag would drop in (0: above the first,
  // the row count: below the last), as long as that moves the row. Never inside a group: a group's
  // rows are one row here.
  const gapAt = (name: string, x: number, y: number): number | null => {
    if (!canReorderRef.current) return null;
    const el = scroll.current;
    const r = el?.getBoundingClientRect();
    if (!el || !r || !r.width || x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
    const from = itemOf(name);
    if (from < 0) return null;
    const rows = [...el.querySelectorAll(":scope > [data-item]")];
    const i = rows.findIndex((row) => {
      const b = row.getBoundingClientRect();
      return y < b.top + b.height / 2;
    });
    const gap = i < 0 ? rows.length : i;
    return gap === from || gap === from + 1 ? null : gap;
  };

  // Dragging a running session, from its row or its split's header (pointer events, not HTML
  // drag and drop, which WebKit and Tauri's own file drop handling make unreliable). Let go over
  // the terminal: a split there. Let go in the list: its row (with its whole group, if it's in
  // one) moves to that gap, and stays there. Let go outside the window: to the blimp window there,
  // or a new window (the pointer stays captured, so the page sees where). Esc cancels.
  const startDrag = (e: ReactPointerEvent, s: Session) => {
    if (e.button !== 0) return;
    dragged.current = false;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
    const x0 = e.clientX;
    const y0 = e.clientY;
    const label = sessionTitle(s);
    const from = e.currentTarget.closest(".srow, .tsplit-head") ?? e.currentTarget;
    const box = from.getBoundingClientRect();
    const grab = { dx: Math.min(x0 - box.left, 260 - 16), dy: y0 - box.top, w: Math.min(box.width, 260), h: box.height, row: from.classList.contains("srow") };
    const place = { server: link.key, dir, session: s.name };
    let on = false;
    let out = false;
    const done = () => {
      if (out) dragHover(null);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", done);
      window.removeEventListener("keydown", key, true);
      document.body.classList.remove("dragging-session");
      endDrag.current = () => {};
      setDrag(null);
    };
    const move = (ev: PointerEvent) => {
      if (!on && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return;
      if (!on) document.body.classList.add("dragging-session");
      on = true;
      const was = out;
      out = ev.clientX < 0 || ev.clientY < 0 || ev.clientX >= innerWidth || ev.clientY >= innerHeight;
      if (out) dragHover({ p: place, label, x: ev.screenX, y: ev.screenY });
      else if (was) dragHover(null);
      setDrag({ s, label, x: ev.clientX, y: ev.clientY, ...grab, out, target: targetAt(ev.clientX, ev.clientY), gap: out ? null : gapAt(s.name, ev.clientX, ev.clientY) });
    };
    const up = (ev: PointerEvent) => {
      done();
      if (!on) return;
      dragged.current = true;
      if (ev.clientX < 0 || ev.clientY < 0 || ev.clientX >= innerWidth || ev.clientY >= innerHeight) return moveOut([s.name], { x: ev.screenX, y: ev.screenY });
      const t = targetAt(ev.clientX, ev.clientY);
      if (t) {
        away.delete(s.name);
        seenElsewhere.delete(s.name);
        props.onAddOwned([s.name]);
        onPanes((q) => dropAt(q, s.name, t.at, t.side));
        props.onTake(s.name);
      }
      const gap = gapAt(s.name, ev.clientX, ev.clientY);
      if (gap !== null) {
        const order = moveItem(itemsRef.current, itemOf(s.name), gap);
        onPanes((q) => ({ ...q, order }));
      }
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      dragged.current = on;
      done();
    };
    endDrag.current();
    endDrag.current = done;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", done);
    window.addEventListener("keydown", key, true);
  };

  const split = p.panes.length > 1;
  const sessionOf = (name: string) => running.find((x) => x.name === name);
  // The popover goes when the session's jobs do. While it's open, jobs there finishing don't notify.
  const popJobs = jobsAt ? sessionOf(jobsAt.name)?.jobs : undefined;
  const jobsKey = jobsAt && popJobs?.length ? `${link.key}/${jobsAt.name}` : null;
  useEffect(() => {
    jobsOpen.current = jobsKey;
    jobsOpen.changed();
    return () => {
      if (jobsOpen.current !== jobsKey) return;
      jobsOpen.current = null;
      jobsOpen.changed();
    };
  }, [jobsKey]);
  // Gone for good, so a job there later doesn't bring it (and its scrim) back without a click.
  useEffect(() => void (jobsAt && !jobsKey && setJobsAt(null)), [jobsAt, jobsKey]);
  const openMenu = (e: ReactMouseEvent, name: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (api) void api.kinds().then(setKinds, () => {});
    setCtx({ kind: "session", name, x: e.clientX, y: e.clientY });
  };
  const applyMarker = (target: { key: string; pastSessionId?: string; prev?: Marker }, next: Marker | null) => {
    setCtx(null);
    if (!api) return props.onNotice("Not connected.");
    if (!target.key) return;
    if (target.pastSessionId) {
      setConvs((list) =>
        list?.map((c) => {
          if (c.sessionId !== target.pastSessionId) return c;
          const { marker: _, ...rest } = c;
          return next ? { ...rest, marker: next } : rest;
        }) ?? null,
      );
    }
    const req = next ? api.setMarker(target.key, next) : api.removeMarker(target.key);
    req.catch((e) => {
      if (target.pastSessionId) {
        setConvs((list) =>
          list?.map((c) => {
            if (c.sessionId !== target.pastSessionId) return c;
            const { marker: _, ...rest } = c;
            return target.prev ? { ...rest, marker: target.prev } : rest;
          }) ?? null,
        );
      }
      props.onNotice(
        e instanceof ApiError && e.status === 404
          ? "This server's blimpd is too old for markers. Update it first."
          : `Couldn't save marker: ${errorText(e)}`,
      );
    });
  };
  const titleOf = (name: string) => {
    const s = running.find((x) => x.name === name);
    return s ? sessionTitle(s) : name;
  };
  // A drag of this pane's own, or one from another window over this one (props.hoverAt).
  const t = drag ? drag.target : props.hoverAt ? targetAt(props.hoverAt.x, props.hoverAt.y) : null;
  const hoverList = !!props.hoverAt && !t && overListAt(props.hoverAt.x, props.hoverAt.y);
  const half = t && p.panes.length ? shares[t.at] / 2 : 1;
  const overlay = t && { left: (p.panes.length ? lefts[t.at] + (t.side === "right" ? half : 0) : 0) * 100, width: half * 100 };

  // Newest first. The splits on screen are joined as a group, in their left-to-right order and
  // numbered as their headers are; kept split groups the same way but dimmer (a click on one
  // brings its group back). Each group sits where its newest session would be.
  // Each running session appears in at most one open window's list at a time.
  const mine = props.isPrimary ? null : new Set([...(props.owned ?? []), ...p.panes, ...p.groups.flat()]);
  const listed = running.filter((s) => (!mine || mine.has(s.name)) && !props.claimedElsewhere(s.name));
  // The chips count running sessions; one ended here drops at once, before the server's list catches up.
  const markers = usedMarkers(listed.filter((s) => !ended.has(s.name)), past);
  const markersKey = markers.map((m) => `${m.id}:${m.count}`).join(",");
  const activeMarkerFilter = markerFilter && markers.some((m) => m.id === markerFilter) ? markerFilter : null;
  useEffect(() => {
    if (markerFilter && !markers.some((m) => m.id === markerFilter)) setMarkerFilter(null);
  }, [markerFilter, markersKey]);
  const toSessions = (g: string[]) => g.map((n) => listed.find((x) => x.name === n)).filter((x): x is Session => !!x);
  const group = split ? toSessions(p.panes) : [];
  const kept = p.groups.map(toSessions).filter((g) => g.length > 1);
  const rawItems = listItems(listed, group.length > 1 ? [group, ...kept] : kept, p.order);
  const items = filterItemsByMarker(markerGroup ? groupItemsByMarker(rawItems) : rawItems, activeMarkerFilter);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const canReorderRef = useRef(true);
  canReorderRef.current = !markerGroup && !activeMarkerFilter;
  const visiblePast = filterConvsByMarker(past, activeMarkerFilter);
  // The row being dragged within the list (with its whole group).
  const moving = drag && drag.gap !== null ? itemOf(drag.s.name) : -1;
  const row = (s: Session, num?: number, item?: number) => {
    const meter = contextMeter(s.context);
    const parent = s.parent ? link.sessions?.find((x) => x.name === s.parent) : undefined;
    const pill = sessionPill(s);
    return (
      <div
        key={s.name}
        data-session={s.name}
        data-item={item}
        className={
          "srow" +
          (s.name === p.panes[p.focus] ? " selected" : p.panes.includes(s.name) ? " shown" : "") +
          (link.status !== "connected" ? " stale" : "") +
          (drag?.s.name === s.name ? " dragging" : "")
        }
        title={`${s.kind === "shell" ? "Shell" : sessionTitle(s)}${pill && s.kind !== "shell" ? ` · ${pill.text}` : ""}\n${s.name}${STATE_LABEL[s.state] ? ` · ${STATE_LABEL[s.state]}` : ""}${branchLine(s) ? `\n${branchLine(s)}` : ""}${overlapTooltip(s.overlaps) ? `\n${overlapTooltip(s.overlaps)}` : ""}${meter ? `\n${meter.label}` : ""}\nDrag onto the terminal to split, or out of the window; right-click for more`}
        onContextMenu={(e) => openMenu(e, s.name)}
      >
        {confirm === s.name ? (
          <div className="srow-confirm">
            <span>End {s.kind === "shell" ? "this shell" : "this session"}?</span>
            <button className="danger" onClick={() => void end(s)}>
              End
            </button>
            <button onClick={() => setConfirm(null)}>Cancel</button>
          </div>
        ) : (
          <>
            <button
              className="srow-main"
              onPointerDown={(e) => startDrag(e, s)}
              onClick={() => {
                if (dragged.current) return void (dragged.current = false);
                showHere(s.name);
              }}
            >
              <Mark s={s} />
              {s.marker && <MarkerBadge marker={s.marker} bar />}
              {num && <span className="split-num">{num}</span>}
              <span className="srow-info">
                <span className="srow-title">
                  {s.parent && (
                    <span className="srow-parent" title={`Continued from ${parent ? sessionTitle(parent) : s.parent}`}>
                      ↳{" "}
                    </span>
                  )}
                  {sessionTitle(s)}
                </span>
                <span className="srow-side">
                  <Doing s={s} now={now} onJobs={(at) => setJobsAt({ name: s.name, at })} />
                  <span className="srow-time">{relTime(lastActivity(s), now)}</span>
                </span>
              </span>
            </button>
            <button className="srow-trash" title="End session" aria-label={`End ${sessionTitle(s)}`} onClick={() => trash(s)}>
              <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
                <path d="M2.5 4.5h11M6 4.5V2.5h4v2M4 4.5l.7 9h6.6l.7-9M6.8 7v4.5M9.2 7v4.5" fill="none" stroke="currentColor" />
              </svg>
            </button>
            {meter && <span className={"ctx-meter" + (meter.high ? " high" : "")} style={{ width: `${meter.width}%` }} role="img" aria-label={meter.label} />}
          </>
        )}
      </div>
    );
  };

  return (
    <div className="tpane" ref={box}>
      <div className="tpane-terms" ref={terms}>
        {/* Every mounted terminal stays in this one parent, placed by its split, so moving a
            session between splits never remounts it (that would drop its scrollback). */}
        {mounted.map((name) => {
          const i = p.panes.indexOf(name);
          const s = i >= 0 ? sessionOf(name) : undefined;
          const bar = s ? runBar(s, running, hiddenRuns) : null;
          const session = sessionOf(name);
          const view = viewOf(session);
          const chat = i >= 0 && view === "chat";
          const switcher = session && hasSwitch(session) && (
            <ViewSwitch view={view} off={whyNoChat(session)} onPick={(v) => v !== view && setView(name, v)} />
          );
          if (chat) chatted.add(name);
          return (
            <div
              key={name}
              className={"tsplit" + (split ? " grouped" : "") + (split && i === p.focus ? " focused" : "")}
              data-split={name}
              hidden={i < 0}
              style={i >= 0 ? { left: `${lefts[i] * 100}%`, width: `${shares[i] * 100}%` } : undefined}
              onFocus={() => focusOn(name)}
              onMouseDown={() => focusOn(name)}
            >
              {split && (
                <div
                  className="tsplit-head"
                  title="Drag to move it, or out of the window; right-click for more"
                  onPointerDown={(e) => {
                    const s = sessionOf(name);
                    if (s && !(e.target as Element).closest("button")) startDrag(e, s);
                  }}
                  onContextMenu={(e) => openMenu(e, name)}
                >
                  <span className="split-num">{i + 1}</span>
                  <span className="tsplit-title">{titleOf(name)}</span>
                  {(() => {
                    const splitSession = sessionOf(name);
                    const splitPill = splitSession ? sessionPill(splitSession) : null;
                    return splitPill && <HarnessPill pill={splitPill} />;
                  })()}
                  {chat && switcher}
                  <button className="tab-close" title="Close split (the session keeps running)" aria-label={`Close split: ${titleOf(name)}`} onClick={() => closeSplit(name)}>
                    ×
                  </button>
                </div>
              )}
              {session?.overlaps?.length ? (
                <OverlapBanner
                  key={`ov-${session.name}`}
                  overlaps={session.overlaps}
                  dismissedSig={dismissedOverlaps[session.name]}
                  onDismiss={(sig) => setDismissedOverlaps((d) => ({ ...d, [session.name]: sig }))}
                  onSwitch={props.onPick}
                />
              ) : null}
              {session?.pings?.length ? (
                <RelevanceBanner
                  key={`pg-${session.name}`}
                  pings={session.pings}
                  dismissedIds={dismissedPings}
                  liveSessions={new Set((link.sessions ?? []).map((x) => x.name))}
                  onDismiss={(id) => {
                    if (!api) {
                      props.onNotice("Not connected.");
                      return;
                    }
                    setDismissedPings((prev) => new Set(prev).add(id));
                    api.dismissPing(id).catch((e) => {
                      if (e instanceof ApiError && e.status === 404) return;
                      setDismissedPings((prev) => {
                        const next = new Set(prev);
                        next.delete(id);
                        return next;
                      });
                      props.onNotice(errorText(e));
                    });
                  }}
                  onSwitch={props.onPick}
                />
              ) : null}
              <div
                // An agent session's terminal starts below the Run bar's place, bar or not: the bar comes and
                // goes without resizing the terminal, and covers none of its rows. The strip also has the
                // Chat | Terminal switch. In chat view the terminal stays as it is, hidden under the chat
                // (chat-on: visibility, not display, so xterm keeps its size and its screen).
                className={"tsplit-body" + (session && hasSwitch(session) ? " runbar-slot" : "") + (chat ? " chat-on" : "")}
                // A screenshot on the clipboard goes up like a dropped file, its path typed in. Caught
                // before xterm's own paste, which would type nothing for an image.
                onPasteCapture={(e) => {
                  // In chat view the chat's message box takes it (ChatView).
                  if (chat) return;
                  const items = pastedImages([...e.clipboardData.files], e.clipboardData.types.includes("text/plain"));
                  if (!items.length) return;
                  e.preventDefault();
                  e.stopPropagation();
                  void uploadInto(name, items);
                }}
              >
                {/* In its place above the terminal (runbar-slot). */}
                {bar && (
                  <RunBar
                    bar={bar}
                    onRun={(command) => void runCommand(name, command)}
                    onShow={(run) => showBeside(name, run.name)}
                    onSend={sendRunResult}
                    onHide={() => setHiddenRuns((h) => [...h.slice(-50), bar.key])}
                  />
                )}
                {switcher && !(split && chat) && (
                  <div className="session-head">
                    {!split && (chat || !bar) && <h2 className="session-title" title={sessionTitle(session)}>{sessionTitle(session)}</h2>}
                    {switcher}
                  </div>
                )}
                <TerminalView
                  link={link}
                  name={name}
                  dir={dir}
                  visible={i >= 0}
                  focused={props.front && i === p.focus && view === "terminal"}
                  onOpenPath={props.onOpenPath}
                  onOpenUrl={props.onOpenUrl}
                  pastes={pastes}
                  onClose={() => {
                    setMounted((m) => m.filter((n) => n !== name));
                    closeSplit(name);
                  }}
                />
                {session && chatted.has(name) && (
                  <ChatView
                    link={link}
                    session={session}
                    visible={chat}
                    focused={props.front && i === p.focus}
                    onTerminal={() => setView(name, "terminal")}
                    onOpenVisual={(id, title) => link.openVisual({ id, title, session: name, dir, source: id, at: Date.now() })}
                    onOpenPath={props.onOpenPath}
                    upload={uploadAll}
                    drops={chatDrops}
                    pastes={chatPastes}
                    sessions={listed}
                    onOpenSession={showHere}
                  />
                )}
              </div>
            </div>
          );
        })}
        {shares.slice(1).map((_, i) => (
          <div key={i} className="tsplit-divider" style={{ left: `${lefts[i + 1] * 100}%` }}>
            <Splitter
              label="Resize split"
              onDrag={(x) => {
                const r = terms.current!.getBoundingClientRect();
                setSizes({ names: shown, shares: moveDivider(shares, i, (x - r.left) / r.width, Math.min(0.45, MIN_SPLIT_PX / r.width)) });
              }}
            />
          </div>
        ))}
        {overlay && <div className="drop-zone" style={{ left: `${overlay.left}%`, width: `${overlay.width}%` }} />}
        {fresh && props.front && (
          <div className="port-notice" role="status">
            <span>
              Port {fresh.port} is open <span className="port-by">({fresh.command} in {titleOf(fresh.session)})</span>
            </span>
            <button
              onClick={() => {
                props.onOpenPort(fresh);
                setFresh(null);
              }}
            >
              Open
            </button>
            <button className="tab-close" aria-label="Dismiss" onClick={() => setFresh(null)}>
              ×
            </button>
          </div>
        )}
        {loaded && !p.panes.length && (
          <div className="empty-center">
            <p>{listed.some((s) => !ended.has(s.name)) ? "Pick a session on the right, or start one." : "No session in this folder."}</p>
            <div className="empty-actions">
              <button className="primary" disabled={!api || busy} onClick={() => void start({})}>
                New Claude session
              </button>
              <button disabled={!api || busy} onClick={() => void start({ kind: "shell" })}>
                New shell
              </button>
            </div>
          </div>
        )}
        {!loaded && <div className="empty-center">Connecting…</div>}
      </div>
      {props.showList && (
        <Splitter label="Resize sessions" onDrag={(x) => setListWidth(clamp(box.current!.getBoundingClientRect().right - x, 160, 520))} />
      )}
      <nav className={"slist" + (hoverList ? " drop-list" : "")} ref={list} aria-label="Sessions" hidden={!props.showList} style={{ width: listWidth }}>
        <div className="pane-head">
          <span className="pane-title">Sessions</span>
          <div className="menu-anchor">
            {/* + starts a Claude session at once; the chevron beside it has the other kinds. */}
            <button className="icon-button small" title="New Claude session (⌘N)" aria-label="New Claude session" disabled={!api || busy} onClick={() => void start({})}>
              +
            </button>
            <button className="icon-button small new-more" title="More kinds of session" aria-label="More kinds of session" aria-expanded={menu}
              disabled={!api}
              onClick={() => {
                if (!menu) api?.kinds().then(setKinds, () => {});
                setMenu(!menu);
              }}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
                <path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" />
              </svg>
            </button>
            {menu && (
              <>
                <div className="menu-scrim" onClick={() => setMenu(false)} />
                <div className="menu kinds-menu" role="menu">
                  {/* Every kind the server knows; one that can't start here is greyed, saying why. */}
                  {(kinds ?? FALLBACK_KINDS).map((k) => (
                    <button key={k.id} role="menuitem" disabled={!k.available || busy} title={k.note} onClick={() => void start({ kind: k.id })}>
                      <span className="menu-label">
                        {k.label}
                        {k.note && <span className="menu-note">{k.note}</span>}
                      </span>
                      {k.id === "claude" && <span className="menu-key">⌘N</span>}
                    </button>
                  ))}
                  <div className="menu-sep" role="separator" />
                  <button
                    role="menuitem"
                    onClick={() => {
                      setMenu(false);
                      props.onModels();
                    }}
                  >
                    Models and keys…
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
        <div className="slist-scroll" ref={scroll}>
          {markers.length > 0 && (
            <div className="slist-markers" role="toolbar" aria-label="Filter and group by marker">
              <div className="slist-marker-chips">
                {markers.map((u) => {
                  const active = activeMarkerFilter === u.id;
                  const label = u.marker.kind === "color" ? u.marker.value[0].toUpperCase() + u.marker.value.slice(1) : ICON_LABEL[u.marker.value];
                  return (
                    <button
                      key={u.id}
                      type="button"
                      className={"marker-chip" + (active ? " active" : "")}
                      aria-pressed={active}
                      title={u.count ? `${label} (${u.count})` : label}
                      onClick={() => setMarkerFilter((f) => (f === u.id ? null : u.id))}
                    >
                      <MarkerBadge marker={u.marker} />
                      {u.count > 0 && <span className="marker-chip-count">{u.count}</span>}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                className={"marker-group-btn" + (markerGroup ? " active" : "")}
                aria-pressed={markerGroup}
                title="Group sessions by marker"
                onClick={toggleMarkerGroup}
              >
                Group
              </button>
            </div>
          )}
          <AssistantGroup sessions={link.sessions ?? []} onOpen={props.onPick} />
          <InboxSummary inbox={inbox(listed, past)} disabled={busy || !api} onSession={(s) => showHere(s.name)} onPast={(c) => void start({ resume: c.sessionId })} />
          {/* Each row (a session, or a split group) is one data-item: a drag drops between them. */}
          {items.flatMap((it, n) => [
            drag?.gap === n ? <div key="drop" className="slist-drop" aria-hidden /> : null,
            !Array.isArray(it) ? (
              row(it, undefined, n)
            ) : (
              <div
                key={it.map((s) => s.name).join("\n")}
                data-item={n}
                className={"sgroup" + (it === group ? "" : " kept") + (moving === n ? " moving" : "")}
                role="group"
                aria-label={it === group ? "Side by side" : "Side by side, not on screen"}
              >
                {it.map((s, i) => row(s, i + 1))}
              </div>
            ),
          ])}
          {drag?.gap === items.length && <div className="slist-drop" aria-hidden />}
          {loaded && listed.length === 0 && <p className="slist-note">Nothing running here.</p>}
          {ports.length > 0 && <div className="slist-label">Ports</div>}
          {ports.map((x) => (
            <button
              key={x.port}
              className="srow-main port-row"
              title={`Open localhost:${x.port} in a tab\n${x.command} in ${titleOf(x.session)}`}
              onClick={() => {
                props.onOpenPort(x);
                if (fresh?.port === x.port) setFresh(null);
              }}
            >
              <span className="srow-mark port-mark" aria-hidden>
                ⇄
              </span>
              <span className="srow-title">localhost:{x.port}</span>
              <span className="srow-time">{x.command}</span>
            </button>
          ))}
          {visiblePast.length > 0 && (
            <button className="slist-label slist-fold" aria-expanded={showEarlier || !!activeMarkerFilter} onClick={() => toggleEarlier()}>
              <span className={"tree-twisty" + (showEarlier || activeMarkerFilter ? " open" : "")}>›</span>
              Earlier <span className="slist-count">{visiblePast.length}</span>
            </button>
          )}
          {(showEarlier || activeMarkerFilter) &&
            visiblePast.map((c) => (
              <button
                key={c.sessionId}
                className="srow-main earlier"
                disabled={busy || !api}
                title={`Resume: ${c.title}${c.pill ? ` · ${c.pill.text}` : ""}`}
                onClick={() => void start({ resume: c.sessionId })}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setCtx({ kind: "past", conv: c, x: e.clientX, y: e.clientY });
                }}
              >
                <span className="srow-mark" aria-label={c.unread ? "New reply" : undefined}>
                  {c.unread && <span className="unread-dot" />}
                </span>
                {c.marker && <MarkerBadge marker={c.marker} bar />}
                <span className="srow-title">{c.title}</span>
                {c.pill && <HarnessPill pill={c.pill} />}
                <span className="srow-time">{relTime(c.updatedAt, now)}</span>
              </button>
            ))}
        </div>
      </nav>
      {drag && !drag.out && <DragGhost s={drag.s} label={drag.label} x={drag.x - drag.dx} y={drag.y - drag.dy} w={drag.w} h={drag.h} tall={drag.row} />}
      {jobsAt && jobsKey && <JobsPopover jobs={popJobs!} at={jobsAt.at} now={now} onClose={() => setJobsAt(null)} />}
      {ctx &&
        (() => {
          const ctxSession = ctx.kind === "session" ? sessionOf(ctx.name) : undefined;
          const ctxConv = ctx.kind === "past" ? (convs?.find((x) => x.sessionId === ctx.conv.sessionId) ?? ctx.conv) : undefined;
          const ctxMarkerTarget = ctxSession
            ? { key: markerKey(ctxSession), prev: ctxSession.marker }
            : ctxConv
              ? { key: markerKey(ctxConv), pastSessionId: ctxConv.sessionId, prev: ctxConv.marker }
              : null;
          return (
            <>
              <div
                className="menu-scrim"
                onClick={() => setCtx(null)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setCtx(null);
                }}
              />
              {/* Kept in the window by its real height: how many items it has depends on the session (a PR each). */}
              <div
                className="menu context-menu"
                role="menu"
                ref={(el) => {
                  if (!el) return;
                  el.style.top = `${Math.max(4, Math.min(ctx.y, innerHeight - el.offsetHeight - 4))}px`;
                  el.style.left = `${Math.max(4, Math.min(ctx.x, innerWidth - el.offsetWidth - 4))}px`;
                }}
                style={{ left: Math.min(ctx.x, innerWidth - 268) }}
                onKeyDown={(e) => e.key === "Escape" && setCtx(null)}
              >
                {ctxMarkerTarget && (
                  <>
                    <MarkerPicker
                      current={ctxMarkerTarget.prev}
                      disabled={!api}
                      onPick={(next) => applyMarker(ctxMarkerTarget, next)}
                    />
                    <div className="menu-sep" role="separator" />
                  </>
                )}
                {ctx.kind === "session" ? (
                  <>
                    <button role="menuitem" autoFocus onClick={() => moveOut([ctx.name])}>
                      Open in New Window
                    </button>
                    {split && p.panes.includes(ctx.name) && (
                      <button role="menuitem" onClick={() => moveOut(p.panes)}>
                        Open All Splits in New Window
                      </button>
                    )}
                    {((split && p.panes.includes(ctx.name)) || p.groups.some((g) => g.includes(ctx.name))) && (
                      <button role="menuitem" onClick={() => (setCtx(null), onPanes((q) => unsplit(q, ctx.name)))}>
                        Unsplit
                      </button>
                    )}
                    {ctxSession && (
                      <button
                        role="menuitem"
                        title="For another session: its Claude can read this one's conversation and send it a message"
                        onClick={() => (setCtx(null), void navigator.clipboard.writeText(sessionReference(ctxSession)).catch(() => {}))}
                      >
                        Copy Reference
                      </button>
                    )}
                    {ctxSession && isChatable(ctxSession) && (
                      <>
                        <button
                          role="menuitem"
                          disabled={ctxSession.handoff?.state === "writing"}
                          title="Writes down where the work stands, then a new session picks it up from there"
                          onClick={() => void handOff(ctxSession)}
                        >
                          Continue in New Session
                        </button>
                        {handoffTargets(kinds, ctxSession.kind).map((k) => (
                          <button
                            key={k.id}
                            role="menuitem"
                            disabled={ctxSession.handoff?.state === "writing"}
                            title={`Writes a handoff, then continues in a new ${k.label} session beside this one`}
                            onClick={() => void handOff(ctxSession, k.id)}
                          >
                            Hand off to {k.label}
                          </button>
                        ))}
                      </>
                    )}
                    {api && ctxSession?.sessionId && (
                      <button role="menuitem" title="A key or password for Claude, without pasting it into the chat" onClick={() => (setCtx(null), setSecretFor(ctx.name))}>
                        Give a Secret…
                      </button>
                    )}
                    {/* The bar's Send goes with the reply (at your next prompt); a run's own menu keeps it. */}
                    {ctxSession?.run?.exit !== undefined && (
                      <button role="menuitem" title="Type its exit code and the last lines of its output into Claude" onClick={() => (setCtx(null), sendRunResult(ctxSession))}>
                        Send Result to Claude
                      </button>
                    )}
                    {ctxSession?.work?.prs?.map((pr) => (
                      <button key={pr.number} role="menuitem" title={`${pr.title} (${pr.state.toLowerCase()})`} onClick={() => (setCtx(null), openWebLink(pr.url))}>
                        Open PR #{pr.number}
                      </button>
                    ))}
                  </>
                ) : (
                  <button
                    role="menuitem"
                    autoFocus
                    disabled={busy || !api}
                    onClick={() => {
                      const id = ctx.conv.sessionId;
                      setCtx(null);
                      void start({ resume: id });
                    }}
                  >
                    Resume
                  </button>
                )}
              </div>
            </>
          );
        })()}
      {secretFor && api && <SecretDialog api={api} session={secretFor} title={sessionOf(secretFor) ? sessionTitle(sessionOf(secretFor)!) : secretFor} onClose={() => setSecretFor(null)} />}
    </div>
  );
}

// A session row lifted off the list, under the pointer while it's dragged (also in the window a
// drag from another one is over, where `s` may not be known). h: as tall as what was grabbed;
// tall: a row of the list, with what the session is doing under its title.
export function DragGhost(props: { s?: Session; label: string; x: number; y: number; w: number; h?: number; tall?: boolean }) {
  return (
    <div className={"drag-ghost" + (props.tall && props.s ? " tall" : "")} style={{ left: props.x, top: props.y, width: props.w, height: props.h }} aria-hidden>
      <span className="srow-line">
        {props.s ? <Mark s={props.s} /> : <span className="srow-mark" />}
        {props.s?.marker && <MarkerBadge marker={props.s.marker} />}
        <span className="srow-title">{props.label}</span>
      </span>
      {props.tall && props.s && <Doing s={props.s} />}
    </div>
  );
}

function HarnessPill(props: { pill: Pill }) {
  return (
    <span className={`harness-pill harness-${props.pill.harness}`} title={props.pill.text}>
      <HarnessLogo harness={props.pill.harness} />
      <span>{shortPillText(props.pill)}</span>
    </span>
  );
}

// bar: on a row of the list, a colour is a bar on the row's left edge, clear of the state mark beside the title.
function MarkerBadge(props: { marker: Marker; bar?: boolean }) {
  const { marker } = props;
  if (marker.kind === "color") {
    return <span className={`${props.bar ? "marker-bar" : "marker-dot"} marker-${marker.value}`} aria-label={`${marker.value} marker`} />;
  }
  return (
    <span className="marker-icon" aria-label={ICON_LABEL[marker.value]}>
      {ICON_GLYPH[marker.value]}
    </span>
  );
}

function MarkerPicker(props: { current?: Marker; disabled: boolean; onPick: (m: Marker | null) => void }) {
  const activeId = props.current ? markerId(props.current) : null;
  const toggle = (m: Marker) => props.onPick(activeId === markerId(m) ? null : m);
  return (
    <div className="marker-picker" role="group" aria-label="Session marker">
      <div className="marker-picker-row">
        {MARKER_COLORS.map((c) => {
          const active = activeId === `color:${c}`;
          const label = c[0].toUpperCase() + c.slice(1);
          return (
            <button
              key={c}
              type="button"
              className={"marker-pick-color" + (active ? " active" : "")}
              disabled={props.disabled}
              aria-label={active ? `Clear ${c} marker` : `Mark ${c}`}
              aria-pressed={active}
              title={active ? `Clear ${label}` : label}
              onClick={() => toggle({ kind: "color", value: c })}
            >
              <span className={`marker-dot marker-${c}`} aria-hidden />
            </button>
          );
        })}
      </div>
      <div className="marker-picker-row">
        {MARKER_ICONS.map((ic) => {
          const active = activeId === `icon:${ic}`;
          return (
            <button
              key={ic}
              type="button"
              className={"marker-pick-icon" + (active ? " active" : "")}
              disabled={props.disabled}
              aria-label={active ? `Clear ${ICON_LABEL[ic]} marker` : `Mark ${ICON_LABEL[ic]}`}
              aria-pressed={active}
              title={active ? `Clear ${ICON_LABEL[ic]}` : ICON_LABEL[ic]}
              onClick={() => toggle({ kind: "icon", value: ic })}
            >
              <span aria-hidden>{ICON_GLYPH[ic]}</span>
            </button>
          );
        })}
        {props.current && (
          <button
            type="button"
            className="marker-clear"
            disabled={props.disabled}
            title="Clear marker"
            onClick={() => props.onPick(null)}
          >
            Clear
          </button>
        )}
      </div>
    </div>
  );
}

// jobs: "2 jobs" (or "job done") before the pill, so a narrow list cuts the pill first. A
// click on it opens the jobs popover (onJobs, with where it is), not the session.
function Doing(props: { s: Session; now?: number; onJobs?: (at: DOMRect) => void }) {
  const { s, onJobs } = props;
  // Leave the full line to the waiting state. The model remains in the row's tooltip.
  const pill = s.state === "waiting" ? null : sessionPill(s);
  const ov = overlapLabel(s.overlaps);
  const ovTip = overlapTooltip(s.overlaps);
  const words = handoffWords(s) ?? doing(s, !!pill);
  const jobs = jobsWords(s.jobs, props.now);
  if (!words && !jobs && !pill && !ov) return null;
  const hasLeft = !!(words || jobs);
  return (
    <span className={"srow-doing state-" + s.state}>
      {words && <span className="srow-words">{words}</span>}
      {words && jobs && (
        <span className="srow-sep" aria-hidden>
          ·
        </span>
      )}
      {jobs && (
        <span
          className="srow-jobs"
          role="button"
          title="Background jobs Claude started: click for each one"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => (e.stopPropagation(), onJobs?.(e.currentTarget.getBoundingClientRect()))}
        >
          {jobs}
        </span>
      )}
      {hasLeft && pill && (
        <span className="srow-sep" aria-hidden>
          ·
        </span>
      )}
      {pill && <HarnessPill pill={pill} />}
      {(hasLeft || pill) && ov && (
        <span className="srow-sep" aria-hidden>
          ·
        </span>
      )}
      {ov && (
        <span className={"overlap-pill" + (ov === "Conflict" ? " conflict" : "")} title={ovTip}>
          {ov}
        </span>
      )}
    </span>
  );
}

export function Mark(props: { s: Session }) {
  const { s } = props;
  // A shell, or a kind without hooks, has no state (Claude's and Codex's hooks are where states come from).
  if (!hasState(s) && s.state === "unknown") return <span className="srow-mark shell" aria-label={s.label ?? "Shell"}>{">_"}</span>;
  return (
    <span className={"srow-mark state-" + s.state} aria-label={(s.state !== "waiting" && s.unread ? "New reply" : STATE_LABEL[s.state]) || undefined}>
      <StateMark s={s} />
    </span>
  );
}
