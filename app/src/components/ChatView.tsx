import { type ReactNode, useContext } from "react";
import { MultiplayerContext, inlineMessages, modelAlias, peopleItems, personTag, projectKind, recipients, routeMessage } from "../lib/multiplayer";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatCommand, Job, Session, SessionCommands } from "../lib/api";
import { ChatClient, initial, type ChatMessage, type ChatState } from "../lib/chat";
import { errorText, type ServerLink } from "../lib/connection";
import { useSettings } from "../lib/settings";
import { baseName } from "../lib/files";
import { pastedImages, pickFiles, type Item } from "../lib/transfers";
import { activity, pendingTools, rows, type Row } from "../lib/chatrows";
import { agentName, chatPrompt, isQueued } from "../lib/chatview";
import { chatModelName, dayLabel, effortLabel, newMessages, sameDay, turnMeta, type TurnMeta } from "../lib/chatdoc";
import {
  activeSlashCommand,
  filterCommands,
  insertMention,
  insertSlash,
  markLastShown,
  mentionAt,
  readLastShown,
  resolveSinceYouLeft,
  slashAt,
} from "../lib/chatrules";
import { channelsForWorkspace, sessionChannelId } from "../lib/channels";
import { sessionTitle } from "../lib/sessions";
import { money } from "../lib/usage";
import { ChatActivity, ChatJobs } from "./ChatActivity";
import { ConversationFind } from "./ConversationFind";
import { draftText, useDraft } from "./DraftMark";
import { sessionKey as liveDraftKey } from "../lib/sessionLocal";
import { AgentCard, ChangedFilesRow, ModelChangeRow, TurnFooter } from "./ChatCards";
import { ChatMention, buildMentionItems, type MentionItem } from "./ChatMention";
import { ChatSlashMenu } from "./ChatSlashMenu";
import { ChatMessageView, LinkedText, LinksContext, StepsRow, type ChatLinks, type Mark } from "./ChatMessageView";
import { ComposerInput, type ComposerInputHandle, type ComposerSessionRef } from "./ComposerInput";
import { Icon } from "./ChatIcons";
import { EffortPicker } from "./EffortPicker";
import { SpecPanel } from "./SpecPanel";
import { ModelAdvice } from "./ModelAdvice";
import { ModelPicker } from "./ModelPicker";
import { PromptCard } from "./PromptCard";
import { StartWithMenu, useStartWithSession } from "./StartWithMenu";

// How near the end (px) still counts as reading the latest: the list then follows new messages.
const NEAR_END = 24;
// blimpd takes at most this many files on one message (docs/DESIGN.md, Chat).
const MAX_FILES = 10;
const EMPTY_JOBS = new Map<string, Job>();
const rowAt = (r: Row) => (r.kind === "steps" ? r.tools[0].at : r.m.at);

type ChatSnapshot = { messages: ChatMessage[]; effort?: string; cost?: number };
const MAX_CHAT_CACHE = 32;
const chatCache = new Map<string, ChatSnapshot>();
const MAX_CMD_CACHE = 64;
const sessionCmdsCache = new Map<string, SessionCommands>();

function readChatCache(key: string): ChatSnapshot | undefined {
  const hit = chatCache.get(key);
  if (!hit) return undefined;
  chatCache.delete(key);
  chatCache.set(key, hit);
  return hit;
}

function writeChatCache(key: string, snap: ChatSnapshot) {
  if (chatCache.has(key)) chatCache.delete(key);
  else if (chatCache.size >= MAX_CHAT_CACHE) chatCache.delete(chatCache.keys().next().value!);
  chatCache.set(key, snap);
}

function readCmdsCache(key: string): SessionCommands | undefined {
  const hit = sessionCmdsCache.get(key);
  if (!hit) return undefined;
  sessionCmdsCache.delete(key);
  sessionCmdsCache.set(key, hit);
  return hit;
}

function writeCmdsCache(key: string, info: SessionCommands) {
  if (sessionCmdsCache.has(key)) sessionCmdsCache.delete(key);
  else if (sessionCmdsCache.size >= MAX_CMD_CACHE) sessionCmdsCache.delete(sessionCmdsCache.keys().next().value!);
  sessionCmdsCache.set(key, info);
}

// The rendered message list, isolated from composer/clock state so typing, caret moves, mention navigation,
// and the 1s activity clock never re-render the conversation rows.
const ChatRows = memo(function ChatRows(props: {
  list: Row[];
  actions?: (m: ChatMessage) => ReactNode;
  meta: TurnMeta;
  sinceId?: string;
  jobsById: Map<string, Job>;
  openVisual: (id: string, title: string) => void;
  openPath?: (path: string) => void;
}) {
  const { list, meta, sinceId, jobsById, openVisual, openPath } = props;
  let lastAt = 0;
  const today = Date.now();
  return (
    <>
      {list.map((r) => {
        const id = r.kind === "steps" ? r.id : r.m.id;
        const at = rowAt(r);
        const day = at > 0 && (!lastAt || !sameDay(lastAt, at));
        if (at > 0) lastAt = at;
        const since = !!sinceId && (r.kind === "steps" ? r.tools.some((t) => t.id === sinceId) : r.m.id === sinceId);
        const change = meta.modelChanges.get(id);
        const end = meta.turnEnds.get(id);
        return (
          <Fragment key={id}>
            {day && (
              <div className="chat-r chat-day">
                <div className="chat-sep">{dayLabel(at, today)}</div>
              </div>
            )}
            {change && <ModelChangeRow change={change} />}
            {since && (
              <div className="chat-r chat-day chat-since">
                <div className="chat-sep new">New since you left</div>
              </div>
            )}
            {r.kind === "steps" ? (
              <StepsRow tools={r.tools} onOpenPath={openPath} />
            ) : r.kind === "agent" ? (
              <AgentCard m={r.m} job={r.m.agent?.id ? jobsById.get(r.m.agent.id) : undefined} />
            ) : (
              <ChatMessageView m={r.m} actions={props.actions?.(r.m)} onOpenVisual={openVisual} onOpenPath={openPath} />
            )}
            {end && end.files.length > 0 && <ChangedFilesRow files={end.files} onOpenPath={openPath} />}
            {end && end.footer && <TurnFooter footer={end.footer} />}
          </Fragment>
        );
      })}
    </>
  );
});

// A session's conversation as chat (lib/chat.ts), drawn over its terminal, which stays mounted under it
// (TerminalPane). The socket is open only while the chat is the view on screen (visible).
// drops: where the pane sends files let go on this split; set only while the chat is on screen, so in the
// terminal view they're typed into the terminal as before. pastes: the same for text pasted into the session from
// elsewhere (Send Path to Session, a browser tab's Send to session): it goes in the message box, unsent.
// sessions: the app's session list beside it, whose names in the chat are chips; onOpenSession: a chip's click, the
// list row's own (TerminalPane's showHere).
export type PendingInitialSend = { id: string; text: string; files: string[] };

export function ChatView(props: {
  link: ServerLink;
  session: Session;
  visible: boolean;
  focused: boolean;
  onTerminal: () => void;
  onOpenVisual: (id: string, title: string) => void;
  onOpenPath?: (path: string) => void;
  upload: (items: Item[]) => Promise<string[]>;
  drops: Map<string, (items: Item[]) => void>;
  pastes: Map<string, (text: string) => void>;
  sessions: Session[];
  onOpenSession: (name: string) => void;
  initialSend?: PendingInitialSend;
  onInitialSent?: (id: string) => void;
}) {
  const { session } = props;
  const multi = useContext(MultiplayerContext);
  const thread = multi?.threads.get(session.name);
  const people = multi?.people.filter(p => p.id !== multi.me) ?? [];
  const room = multi?.rooms.find(r => r.id === thread?.channel);
  const audience = thread?.people.filter(id => id !== multi?.me).map(id => {
    const p = people.find(p => p.id === id);
    return p ? personTag(p, people) : "Former member";
  }).join(", ");
  const remote = !!multi && session.kind === "shared";
  const project = !!thread?.project && !remote;
  const savedProject = remote && thread?.project && thread.owner === multi.me;
  const resume = savedProject && thread.activity === "done" ? multi.resumeProject : undefined;
  const projectModelId = project && thread?.project ? thread.project.replace(/^(claude|antigravity)\./, "") : undefined;
  const alias = projectModelId ? modelAlias(projectModelId) : thread && !savedProject && !multi?.instance ? "codex" : undefined;
  const [reference, setReference] = useState<string>();
  const [posting, setPosting] = useState(false);
  // The chat's text follows the terminal's size, one step bigger: at the same size its letters look smaller than the terminal's.
  const { terminalFontSize } = useSettings();
  const chatCacheKey = `${props.link.id}\n${session.name}`;
  const [privateState, setState] = useState<ChatState>(() => {
    const cached = readChatCache(chatCacheKey);
    return cached
      ? {
          ...initial,
          messages: cached.messages,
          ...(cached.effort !== undefined && { effort: cached.effort }),
          ...(cached.cost !== undefined && { cost: cached.cost }),
        }
      : initial;
  });
  const state = useMemo<ChatState>(() => thread && multi ? {
    ...privateState, phase: remote ? "live" : privateState.phase,
    messages: remote ? inlineMessages(thread, multi.people) : [...privateState.messages.map(m =>
      m.role === "user" ? { ...m, text: m.text.replace(/ ?\[blimp-turn:[a-f0-9-]{36}\]$/, "") } : m),
      ...inlineMessages({ ...thread, messages: thread.messages.filter(m => !m.role.startsWith("project-")) }, multi.people),
    ].sort((a, b) => a.at - b.at),
  } : privateState, [privateState, thread, multi, remote]);
  const client = useRef<ChatClient | null>(null);
  const linkRef = useRef(props.link);
  linkRef.current = props.link;
  const visibleRef = useRef(props.visible);
  visibleRef.current = props.visible;

  // Keep the chat socket alive while mounted (even when hidden behind another session or terminal) so
  // switching back is instant; tell blimpd when hidden so it pauses screen polling.
  const unqueued = useRef<(text: string) => void>(() => {});
  useEffect(() => {
    if (remote) return;
    const seed = readChatCache(chatCacheKey);
    const c = new ChatClient(
      () => linkRef.current.api?.chatUrl(session.name) ?? null,
      (next) => {
        if (next.phase === "live" && (next.messages.length > 0 || next.effort !== undefined || next.cost !== undefined)) {
          writeChatCache(chatCacheKey, {
            messages: next.messages,
            ...(next.effort !== undefined && { effort: next.effort }),
            ...(next.cost !== undefined && { cost: next.cost }),
          });
        }
        setState(next);
      },
      {
        protocols: () => linkRef.current.api?.protocols,
        onUnqueued: (t) => unqueued.current(t),
        active: visibleRef.current,
        ...(seed && { seed }),
      },
    );
    client.current = c;
    setState(c.state);
    return () => {
      c.close();
      if (client.current === c) client.current = null;
    };
  }, [chatCacheKey, session.name, remote]);

  useEffect(() => {
    client.current?.setActive(props.visible);
  }, [props.visible]);

  // When the server link comes back up, retry a reconnecting chat socket right away instead of waiting out backoff.
  useEffect(() => {
    if (props.link.status === "connected" && client.current?.state.phase === "reconnecting") {
      client.current.reconnectNow();
    }
  }, [props.link.status]);

  // Follows the end while you're there; scrolled up, it stays put and Latest brings you back.
  const scroller = useRef<HTMLDivElement>(null);
  const items = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  const awayRef = useRef(false);
  awayRef.current = away;
  // How many messages there were when you scrolled up: Jump to latest counts the ones after.
  const [awayAt, setAwayAt] = useState(0);
  const count = useRef(0);
  count.current = state.messages.length;
  const toEnd = () => {
    const el = scroller.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      look();
    }
  };
  // Where the list was, and how tall it and its text were, when last looked at (after a change of height, or a scroll).
  const last = useRef({ top: 0, height: 0, view: 0 });
  const look = () => {
    const el = scroller.current;
    if (!el || !el.clientHeight) return;
    last.current = { top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight };
  };
  useLayoutEffect(() => {
    // Anything that changes the height (a new message, Markdown that's ready, the box growing) keeps the end in view.
    const ro = new ResizeObserver(() => {
      const el = scroller.current;
      if (!el || !el.clientHeight) return;
      if (stick.current) toEnd();
      look();
    });
    ro.observe(scroller.current!);
    ro.observe(items.current!);
    return () => ro.disconnect();
  }, []);
  // display:none ([hidden]) resets scrollTop in Chromium/WebKit; restore exact position when shown again.
  useLayoutEffect(() => {
    if (!props.visible) return;
    const el = scroller.current;
    if (!el || !el.clientHeight) return;
    if (stick.current) {
      toEnd();
    } else if (last.current.top > 0) {
      el.scrollTop = last.current.top;
      look();
    }
  }, [props.visible]);
  const onScroll = () => {
    const el = scroller.current!;
    // A hidden list has no height: that isn't scrolling up.
    if (!el.clientHeight) return;
    const was = stick.current;
    const top = el.scrollTop;
    const left = el.scrollHeight - top - el.clientHeight;
    // Only your own scroll lets go of the end or takes it back: up, by any amount, lets go; down to near the end
    // takes it back. A scroll is yours only if nothing changed height with it. Text that changes height (Markdown
    // that's ready) moves the list too, and in WebKit, which has no scroll anchoring and sends the scroll's event
    // before the list is measured again, text that shrank and then grew looks just like a scroll up: a chat opened
    // again stopped half way up. Then the list is measured next, and goes back to the end.
    const sized = el.scrollHeight !== last.current.height || el.clientHeight !== last.current.view;
    if (top < last.current.top && left > 1 && !sized) stick.current = false;
    else if (left <= 1 || (top > last.current.top && left <= NEAR_END)) stick.current = true;
    look();
    if (was && !stick.current) setAwayAt(count.current);
    setAway(!stick.current);
  };

  const workspaceDir = session.workspaceDir ?? session.dir;
  const specParent = session.segmentIds?.[0] ?? session.sessionId;
  const startChannelId = useMemo(
    () => (workspaceDir && !session.assistant ? sessionChannelId(session, props.link.channels, workspaceDir) : undefined),
    [session, props.link.channels, workspaceDir],
  );
  const channelName = useMemo(
    () =>
      startChannelId && workspaceDir
        ? channelsForWorkspace(props.link.channels, workspaceDir).find((c) => c.id === startChannelId)?.name
        : undefined,
    [props.link.channels, workspaceDir, startChannelId],
  );
  const startWith = useStartWithSession({
    link: props.link,
    dir: workspaceDir,
    channelId: startChannelId,
    channelName,
    active: props.visible,
  });

  // The session chips: the list's names, marks, titles and harnesses, re-made only when one of them changes.
  const openSession = useRef(props.onOpenSession);
  openSession.current = props.onOpenSession;
  const markOf = (s: Session): Mark => (s.state === "waiting" ? "waiting" : s.unread ? "unread" : s.state === "working" ? "working" : "idle");
  const harnessOf = (s: Session) => s.harness ?? s.pill?.harness;
  const linkKey = props.sessions.map((s) => `${s.name}:${markOf(s)}:${sessionTitle(s)}:${harnessOf(s) ?? ""}`).join("\n");
  const links = useMemo<ChatLinks>(() => {
    const marks = new Map(props.sessions.map((s) => [s.name, markOf(s)]));
    const titles = new Map(props.sessions.map((s) => [s.name, sessionTitle(s)]));
    const harnesses = new Map(props.sessions.map((s) => [s.name, harnessOf(s)]));
    return {
      images: { api: thread ? null : props.link.api, dir: session.git?.cwd ?? session.dir },
      names: [...marks.keys()],
      mark: (n) => marks.get(n) ?? "idle",
      title: (n) => titles.get(n) ?? n,
      harness: (n) => harnesses.get(n),
      open: (n) => openSession.current(n),
      ...(!multi && !session.assistant && workspaceDir && { startWith: startWith.openFor }),
    };
  }, [linkKey, !!thread, multi, props.link.api, session.git?.cwd, session.dir, session.assistant, workspaceDir, startWith.openFor]);
  const composerSessionRefs = useMemo(() => {
    const map = new Map<string, ComposerSessionRef>();
    for (const s of props.sessions) {
      if (!s.name || s.coordinator) continue;
      const harness = harnessOf(s);
      const entry: ComposerSessionRef = {
        name: s.name,
        title: sessionTitle(s),
        ...(harness ? { harness } : {}),
      };
      map.set(s.name, entry);
      for (const rawId of [s.sessionId, ...(s.segmentIds ?? [])]) {
        const id = rawId?.trim();
        if (id && !map.has(id)) map.set(id, { ...entry, name: id });
      }
    }
    return map;
  }, [props.sessions]);

  const onOpenVisual = useRef(props.onOpenVisual);
  onOpenVisual.current = props.onOpenVisual;
  const openVisual = useCallback((id: string, title: string) => onOpenVisual.current(id, title), []);
  const onOpenPath = useRef(props.onOpenPath);
  onOpenPath.current = props.onOpenPath;
  const hasOpenPath = !!props.onOpenPath;
  const baseDirRef = useRef(session.git?.cwd ?? session.dir);
  baseDirRef.current = session.git?.cwd ?? session.dir;
  const openPath = useMemo(
    () =>
      hasOpenPath
        ? (path: string) => {
            const dir = baseDirRef.current;
            const full = path.startsWith("/") || !dir ? path : `${dir.replace(/\/+$/, "")}/${path.replace(/^\.\//, "")}`;
            onOpenPath.current?.(full);
          }
        : undefined,
    [hasOpenPath],
  );

  // "New since you left" divider: snapshot lastShown (max of local + server seenAt) and unread when a visit
  // begins (becoming visible or regaining window focus), before /seen clears unread or markLastShown advances.
  const sessionKey = `${props.link.key}/${session.name}`;
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const unreadRef = useRef(session.unread === true);
  unreadRef.current = session.unread === true;
  const seenAtRef = useRef(session.seenAt);
  seenAtRef.current = session.seenAt;
  const visitFrom = (key: string) => {
    const local = readLastShown()[key];
    const serverSeen = seenAtRef.current;
    return local !== undefined && serverSeen !== undefined ? Math.max(local, serverSeen) : (local ?? serverSeen);
  };
  const [sinceId, setSinceId] = useState<string | undefined>(undefined);
  const visit = useRef<{ from: number | undefined; unread: boolean; placed: boolean }>({
    from: undefined,
    unread: false,
    placed: false,
  });
  const [visitSeq, setVisitSeq] = useState(0);
  // Latch unread=true if observed before the divider is placed for this visit (before /seen clears it).
  if (props.visible && !visit.current.placed && session.unread === true) {
    visit.current.unread = true;
  }
  useEffect(() => {
    if (!props.visible) return;
    visit.current = {
      from: visitFrom(sessionKey),
      unread: visit.current.unread || unreadRef.current,
      placed: false,
    };
    setSinceId(undefined);
    stick.current = true;
    setAway(false);
    setVisitSeq((n) => n + 1);
    return () => {
      if (visit.current.placed || !visit.current.unread) markLastShown(sessionKey);
      visit.current.unread = false;
    };
  }, [props.visible, sessionKey]);
  useEffect(() => {
    if (!props.visible) return;
    const onBlur = () => markLastShown(sessionKeyRef.current);
    const onFocus = () => {
      visit.current = {
        from: visitFrom(sessionKeyRef.current),
        unread: unreadRef.current,
        placed: false,
      };
      setVisitSeq((n) => n + 1);
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [props.visible]);
  useEffect(() => {
    if (!props.visible || state.messages.length === 0 || state.phase !== "live" || client.current?.state.phase !== "live") return;
    if (!visit.current.placed) {
      setSinceId(resolveSinceYouLeft(state.messages, visit.current.from, visit.current.unread));
      visit.current.placed = true;
      markLastShown(sessionKey);
      return;
    }
    if (!awayRef.current && (typeof document === "undefined" || document.hasFocus())) {
      markLastShown(sessionKey);
    }
  }, [props.visible, sessionKey, state.messages, state.phase, visitSeq]);
  useLayoutEffect(() => {
    if (!props.visible || !sinceId) return;
    const el = scroller.current;
    const sep = items.current?.querySelector(".chat-since") as HTMLElement | null;
    if (!el || !sep) return;
    const sepTop = sep.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
    const targetTop = Math.max(0, sepTop - 12);
    if (el.scrollHeight - el.clientHeight > targetTop + NEAR_END) {
      stick.current = false;
      el.scrollTop = targetTop;
      look();
      setAwayAt(count.current);
      setAway(true);
    } else {
      stick.current = true;
      setAway(false);
      toEnd();
    }
  }, [props.visible, sinceId, visitSeq]);

  // The message box. What's typed and attached stays while the socket reconnects, and while the terminal shows.
  const box = useRef<ComposerInputHandle>(null);
  const draftId = liveDraftKey(props.link.key, session);
  const [text, setText] = useState(() => draftText(draftId));
  const [caretPos, setCaretPos] = useState(0);
  const [files, setFiles] = useState<string[]>([]);
  useDraft(draftId, text, files.length > 0);
  const [uploading, setUploading] = useState(0);
  // Files attached or on their way up, against MAX_FILES.
  const held = useRef(0);
  // This view's own notice (too many files); the socket's (state.notice) shows in the same line.
  const [local, setLocal] = useState<string | null>(null);

  // One-shot initial prompt dispatch (used when resuming an archived thread into chat).
  const dispatchedInitial = useRef(new Set<string>());
  const onInitialSentRef = useRef(props.onInitialSent);
  onInitialSentRef.current = props.onInitialSent;
  useEffect(() => {
    const pending = props.initialSend;
    if (!props.visible || state.phase !== "live" || !pending || !client.current || client.current.state.phase !== "live") return;
    if (dispatchedInitial.current.has(pending.id)) return;
    dispatchedInitial.current.add(pending.id);
    client.current.clearNotice();
    setLocal(null);
    setSinceId(undefined);
    markLastShown(sessionKeyRef.current);
    client.current.send(pending.text, pending.files);
    stick.current = true;
    setAway(false);
    toEnd();
    onInitialSentRef.current?.(pending.id);
  }, [props.initialSend, state.phase, props.visible]);
  const sw = session.switch;
  const switching = sw?.state === "writing" || sw?.state === "swapping";
  const switchingRef = useRef(switching);
  switchingRef.current = switching;
  const [switchBusy, setSwitchBusy] = useState(false);
  useEffect(() => setSwitchBusy(false), [session.name, sw?.state]);
  const activeEffort = session.harness === "glm" ? undefined : (state.effort ?? session.effort);
  const canPickEffort = Boolean(session.chat && !session.worker && session.harness !== "glm");

  // Slash commands and "!" shell mode capabilities (lazily fetched per session/harness/cwd; 404 on older servers).
  const linkConnected = props.link.status === "connected";
  const cmdKey = `${session.name}:${session.harness ?? ""}:${session.git?.cwd ?? session.dir}`;
  const cmdCacheKey = `${props.link.id}\n${cmdKey}`;
  const [cmdState, setCmdState] = useState<{ key: string; session: string; info: SessionCommands } | null>(() => {
    const cached = readCmdsCache(cmdCacheKey);
    return cached ? { key: cmdKey, session: session.name, info: cached } : null;
  });
  const [loadingCmds, setLoadingCmds] = useState(false);
  useEffect(() => {
    if (!linkConnected) setCmdState(null);
  }, [linkConnected]);
  useEffect(() => {
    if (remote || !props.visible || !linkConnected || !props.link.api) return;
    if (cmdState?.key === cmdKey) return;
    const cached = readCmdsCache(cmdCacheKey);
    if (cached) {
      setCmdState({ key: cmdKey, session: session.name, info: cached });
      return;
    }
    let cancelled = false;
    setLoadingCmds(true);
    void props.link.api
      .sessionCommands(session.name)
      .then(
        (info) => {
          writeCmdsCache(cmdCacheKey, info);
          if (!cancelled) setCmdState({ key: cmdKey, session: session.name, info });
        },
        () => {
          if (!cancelled) setCmdState({ key: cmdKey, session: session.name, info: { slash: false, bang: false, commands: [] } });
        },
      )
      .finally(() => {
        if (!cancelled) setLoadingCmds(false);
      });
    return () => {
      cancelled = true;
      setLoadingCmds(false);
    };
  }, [props.visible, linkConnected, props.link.api, session.name, cmdKey, cmdCacheKey, cmdState?.key]);
  const cmdInfo = cmdState && cmdState.session === session.name ? cmdState.info : null;
  const supportsSlash = !thread && !!cmdInfo?.slash;
  const supportsBang = !thread && !!cmdInfo?.bang;

  const [shellMode, setShellMode] = useState(false);
  useEffect(() => {
    setShellMode(false);
  }, [session.name]);
  useEffect(() => {
    if (!supportsBang) setShellMode(false);
  }, [supportsBang]);

  const live = state.phase === "live";
  // While Claude asks something the card answers it; blimpd would refuse a message. An Antigravity or Codex session
  // that waits gets the card that sends you to the terminal (chatPrompt).
  const prompt = chatPrompt(session);
  const asked = !!prompt;
  const targets = multi ? recipients(text, people, reference) : [];
  const route = thread && multi ? routeMessage(thread, multi.me, project, text, targets, reference) : undefined;
  // Receiving a comment while typing must not silently redirect an untagged draft.
  const draftRoute = useRef<typeof route>(undefined);
  const implicit = text.trim() && !text.trimStart().startsWith("@") && targets?.length === 0;
  useLayoutEffect(() => {
    if (!implicit || !route) draftRoute.current = undefined;
    else draftRoute.current ??= route;
  }, [implicit, route]);
  const human = route ? route.to === "people" : !!targets?.length || !targets;
  const recipient = room?.visibility === "public" ? "Everyone in this workspace" : audience || "Only you";
  const scope = [room && "#" + room.name, recipient, multi?.account].filter(Boolean).join(" · ");
  const warning = thread && (!targets ? "Choose from @" :
    targets.some(id => !thread.people.includes(id)) ? "Add participants before sending" :
    thread.activity === "withheld" ? "Audience changed · reply withheld" :
    thread.activity === "unavailable" ? "Project machine unavailable" :
    !human && multi?.blocked);
  const sendTitle = human ? "Message people" : remote ? "Ask your Codex · Shared text only" :
    "Send to " + agentName(session) + (multi?.destination ? " on " + multi.destination : "");
  const hasBody = !!(route?.body ?? text.trim());
  const canSend = !posting && !switchBusy && (human || remote ? hasBody : live && !uploading &&
    (hasBody || (!shellMode && files.length > 0)) && !asked && !switching);

  const onCancelSwitch = async () => {
    if (!props.link.api || switchBusy) return;
    setSwitchBusy(true);
    try {
      await props.link.api.cancelSwitch(session.name);
    } catch (e) {
      setLocal(errorText(e));
    } finally {
      setSwitchBusy(false);
    }
  };

  const onSwitchDirect = async () => {
    if (!props.link.api || !sw || switchBusy) return;
    setSwitchBusy(true);
    try {
      await props.link.api.switchSession(session.name, {
        kind: sw.targetKind,
        ...(sw.targetModel !== undefined && { model: sw.targetModel }),
        ...(sw.targetEffort !== undefined && { effort: sw.targetEffort }),
        ...(activeEffort && { currentEffort: activeEffort }),
        ...(sw.mode === "handoff" && { skipHandoff: true }),
      });
    } catch (e) {
      setLocal(errorText(e));
    } finally {
      setSwitchBusy(false);
    }
  };

  // Pasted pictures and dropped files go up to ~/.blimp/uploads (the pane's upload) and go with the next message.
  const attach = async (list: Item[]) => {
    if (!list.length || switchingRef.current) return;
    if (thread && (human || !project)) return setLocal("Only the live project model can receive files.");
    const room = MAX_FILES - held.current;
    if (list.length > room) setLocal("At most 10 files on one message");
    const take = list.slice(0, Math.max(0, room));
    if (!take.length) return;
    held.current += take.length;
    setUploading((n) => n + 1);
    try {
      if (thread && multi) await multi.checkProject(thread);
      const paths = await props.upload(take);
      if (paths.length !== take.length) setLocal("Some files could not be attached. Check the file list before sending.");
      held.current -= take.length - paths.length;
      setFiles((f) => [...f, ...paths]);
    } catch (e) {
      setLocal(errorText(e));
      held.current -= take.length;
    } finally {
      setUploading((n) => n - 1);
    }
  };
  const attachRef = useRef(attach);
  attachRef.current = attach;
  useEffect(() => {
    if (!props.visible) return;
    const name = session.name;
    const drop = (list: Item[]) => void attachRef.current(list);
    props.drops.set(name, drop);
    return () => void (props.drops.get(name) === drop && props.drops.delete(name));
  }, [props.visible, session.name, props.drops]);

  // Text pasted into the session from elsewhere: into the box at its cursor, unsent, the box focused, as it would
  // land in Claude's input box in the terminal.
  const caret = useRef<number | null>(null);
  useEffect(() => {
    if (!props.visible) return;
    const name = session.name;
    const paste = (s: string) => {
      const el = box.current!;
      const { start: a, end: b } = el.getSelectionRange();
      caret.current = a + s.length;
      setText(el.value.slice(0, a) + s + el.value.slice(b));
      setCaretPos(a + s.length);
      el.focus();
    };
    props.pastes.set(name, paste);
    return () => void (props.pastes.get(name) === paste && props.pastes.delete(name));
  }, [props.visible, session.name, props.pastes]);
  // After what's typed, on a new line, the box focused: sending it queues it again, as one message.
  unqueued.current = (t: string) => {
    const el = box.current!;
    const v = el.value;
    const next = v ? v + "\n" + t : t;
    caret.current = next.length;
    setText(next);
    setCaretPos(next.length);
    el.focus();
  };
  useLayoutEffect(() => {
    if (caret.current === null) return;
    box.current!.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [text, shellMode]);

  // "/" slash command menu in the message box (never active in shell mode).
  const rawSlash = supportsSlash && !shellMode ? slashAt(text, caretPos) : null;
  const [slashDismissed, setSlashDismissed] = useState<string | null>(null);
  useEffect(() => {
    if (slashDismissed !== null && (!rawSlash || rawSlash.query !== slashDismissed)) {
      setSlashDismissed(null);
    }
  }, [rawSlash?.query, !!rawSlash, slashDismissed]);
  const slash = rawSlash && slashDismissed !== rawSlash.query ? rawSlash : null;
  const slashOpen = slash !== null;
  const slashItems = useMemo(
    () => (slash ? filterCommands(cmdInfo?.commands ?? [], slash.query) : []),
    [slash?.query, slashOpen, cmdInfo?.commands],
  );
  const [slashIndex, setSlashIndex] = useState(0);
  useEffect(() => {
    setSlashIndex(0);
  }, [slash?.query, slashOpen]);
  const activeSlashIndex = slashItems.length > 0 ? Math.min(slashIndex, slashItems.length - 1) : 0;
  const pickSlash = (cmd: ChatCommand) => {
    if (!slash) return;
    const next = insertSlash(text, slash, cmd.name);
    caret.current = next.caret;
    setText(next.text);
    setCaretPos(next.caret);
    box.current?.focus();
  };

  const commandMode = !shellMode && supportsSlash && text.startsWith("/");
  const activeCmdName = commandMode ? activeSlashCommand(text) : null;
  const matchedCmd = useMemo(
    () => (activeCmdName && cmdInfo ? (cmdInfo.commands.find((c) => c.name.toLowerCase() === activeCmdName) ?? null) : null),
    [activeCmdName, cmdInfo],
  );

  // "@" (files) and "^" (sessions) mention menus in the message box; project files are lazily fetched for "@".
  const rawMention = mentionAt(text, caretPos);
  const mentionDismissKey = rawMention ? `${rawMention.trigger}:${rawMention.start}` : null;
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  useEffect(() => {
    if (dismissedAt !== null && mentionDismissKey !== dismissedAt) {
      setDismissedAt(null);
    }
  }, [mentionDismissKey, dismissedAt]);
  const mention = rawMention && dismissedAt !== mentionDismissKey ? rawMention : null;
  const mentionOpen = mention !== null;
  const wantFiles = mention?.trigger === "@";
  const [projectFiles, setProjectFiles] = useState<{ dir: string; files: string[] } | null>(null);
  const [loadingFiles, setLoadingFiles] = useState(false);
  useEffect(() => {
    setProjectFiles(null);
  }, [session.dir, linkConnected]);
  useEffect(() => {
    if (!wantFiles || !session.dir || !props.link.api || projectFiles?.dir === session.dir) return;
    let cancelled = false;
    const dir = session.dir;
    setLoadingFiles(true);
    void props.link.api
      .fsFiles(dir)
      .then(
        (r) => {
          if (!cancelled) setProjectFiles({ dir, files: r.files });
        },
        () => {
          if (!cancelled) setProjectFiles({ dir, files: [] });
        },
      )
      .finally(() => {
        if (!cancelled) setLoadingFiles(false);
      });
    return () => {
      cancelled = true;
      setLoadingFiles(false);
    };
  }, [wantFiles, session.dir, props.link.api, projectFiles?.dir]);
  const mentionSessions = useMemo(() => props.sessions.filter((s) => !s.coordinator), [props.sessions]);
  const atStart = mention && !text.slice(0, mention.start).trim();
  const mentionItems = useMemo(
    () =>
      mention
        ? [...(mention.trigger === "@" ? peopleItems(people, mention.query) : []),
          ...(mention.trigger === "@" && atStart && alias && alias.startsWith(mention.query.toLowerCase()) ? [{
            kind: "model" as const, key: "model:" + alias, label: "@" + alias, insert: "@" + alias,
            harness: project && thread?.project ? projectKind(thread.project) : "codex" as const,
            sub: project ? "Current session" : "Your Codex · shared text only",
          }] : []), ...buildMentionItems(
            mention.trigger,
            mention.query,
            mentionSessions,
            session.name,
            projectFiles?.dir === session.dir ? projectFiles.files : [],
            markOf,
          )]
        : [],
    [alias, atStart, project, thread?.project, mention?.trigger, mention?.query, mentionOpen, mentionSessions, session.name, projectFiles, session.dir, multi],
  );
  const [mentionIndex, setMentionIndex] = useState(0);
  useEffect(() => {
    setMentionIndex(0);
  }, [mention?.trigger, mention?.start, mention?.query]);
  const activeMentionIndex = mentionItems.length > 0 ? Math.min(mentionIndex, mentionItems.length - 1) : 0;
  const pickMention = (item: MentionItem) => {
    if (!mention) return;
    if (multi && item.kind === "file") setReference(item.insert);
    const next = insertMention(text, mention, item.insert);
    caret.current = next.caret;
    setText(next.text);
    setCaretPos(next.caret);
    box.current?.focus();
  };

  const messageActions = useMemo(() => {
    if (!thread || !multi) return;
    const shared = new Map(thread.messages.map(m => ["shared-" + m.seq, m]));
    const others = multi.people.filter(p => p.id !== multi.me);
    function address(tag: string, quote?: string) {
      const draft = box.current?.value ?? "";
      if (quote && draft.trim()) return setLocal("Send or clear your draft first.");
      const next = tag + " " + (quote ?? draft);
      setLocal(null);
      caret.current = next.length;
      setCaretPos(next.length);
      setText(next);
      box.current?.focus();
    }
    return (m: ChatMessage) => {
      const entry = shared.get(m.id);
      const person = entry && m.role === "user" && others.find(p => p.id === entry.author);
      const replyAI = alias && m.role === "assistant" && (project ? !entry : entry?.role === "assistant" && entry.author === multi.me);
      const forward = alias && entry?.role === "comment";
      if (!person && !replyAI && !forward) return;
      const label = "Reply to " + (person ? person.name : "@" + alias);
      return <>
        {(person || replyAI) && <button type="button" aria-label={label} title={label}
          onClick={() => address(person ? personTag(person, others) : "@" + alias)}><Icon name="reply" /></button>}
        {forward && <button type="button" aria-label={"Ask @" + alias + " about this"} title={"Ask @" + alias + " about this"}
          onClick={() => address("@" + alias, entry.text.replace(/(^|\s)@([^\s·]+)·[\w-]+/g, "$1$2"))}><Icon name="bot" /></button>}
      </>;
    };
  }, [thread, multi, project, alias]);

  const send = () => {
    const c = client.current;
    if (!canSend) return;
    if (implicit && route && draftRoute.current && draftRoute.current.to !== route.to) {
      draftRoute.current = route;
      return setLocal(route.to === "people" ? "The conversation changed. Send again to message people." :
        "The conversation changed. Send again to ask the model.");
    }
    if (multi && (remote || human)) {
      if (!thread) return setLocal("This session is private. Mention people in a channel or shared session.");
      if (!targets) return setLocal("Pick the recipient or file from @ first.");
      if (files.length || shellMode) return setLocal("Shared messages are text only. Remove attachments or exit shell mode.");
      setPosting(true);
      setLocal(null);
      const action = !human ? multi.ask(thread, route!.body) :
        multi.reply(thread, text.trim(), targets);
      void action
        .then(() => { setText(""); setCaretPos(0); setReference(undefined); stick.current = true; })
        .catch(e => setLocal(errorText(e) || null))
        .finally(() => setPosting(false));
      return;
    }
    if (multi?.blocked && (project || session.kind === "codex")) return setLocal(multi.blocked);
    if (!c) return;
    c.clearNotice();
    setLocal(null);
    setSinceId(undefined);
    markLastShown(sessionKey);
    const payload = shellMode ? `!${text.trim()}` : route?.body ?? text.trim();
    if (project && thread && multi) {
      if (payload.startsWith("!")) return setLocal("Shell commands are unavailable in a shared project.");
      const api = props.link.api;
      if (!api) return setLocal("Project machine unavailable.");
      setPosting(true);
      void multi.continueProject(thread, payload || "Attachment").then(async ({ ticket, delivered }) => {
        try {
          await api.projectInput(session, ticket, payload, files);
          delivered();
        } catch {
          multi.notice("Project delivery is uncertain. Check history before sending again.");
          return;
        }
        setReference(undefined);
        setText(""); setCaretPos(0); setFiles([]); held.current = 0; stick.current = true;
      }).catch(e => setLocal(errorText(e))).finally(() => setPosting(false));
      return;
    }
    if (multi) setReference(undefined);
    c.send(payload, shellMode ? [] : files);
    setText("");
    setCaretPos(0);
    if (shellMode) {
      setShellMode(false);
    } else {
      setFiles([]);
      held.current = 0;
    }
    stick.current = true;
    setAway(false);
    toEnd();
  };
  const unattach = (path: string) => {
    held.current--;
    setFiles((f) => f.filter((x) => x !== path));
  };

  // The keyboard goes to the box when this split has it, so nothing typed reaches the terminal under the chat.
  useEffect(() => {
    if (props.visible && props.focused) box.current?.focus();
  }, [props.visible, props.focused]);

  const notice = state.notice ?? local;
  // A message you sent that Claude Code holds queued shows once, in the queued list.
  const queued = state.queued ?? [];
  // What runs now: Claude's pending tools are named in the activity block, not in the rows; its background jobs
  // are listed under the message box.
  const working = session.state === "working";
  const pending = useMemo(() => pendingTools(state.messages, working && !asked), [state.messages, working, asked]);
  const doing = activity({ messages: state.messages, working, draft: !!state.draft, asked, jobs: session.jobs });
  const doingAny = doing.front.length + doing.back.length > 0;
  const reconnecting = state.phase === "reconnecting";
  // How long each has run (or reconnect countdown), ticked once a second while needed.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if ((!doingAny && !reconnecting) || !props.visible) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [doingAny, reconnecting, props.visible]);
  const retrySecs = reconnecting && state.retryAt ? Math.max(0, Math.ceil((state.retryAt - Date.now()) / 1000)) : 0;

  // The rows, each day's first under a day line.
  const list = useMemo(() => rows(state.messages, pending), [state.messages, pending]);
  const meta = useMemo(() => turnMeta(state.messages, list, working), [state.messages, list, working]);
  const hasJobs = !!session.jobs?.length;
  const jobsById = useMemo(() => (hasJobs ? new Map(session.jobs!.map((j) => [j.id, j])) : EMPTY_JOBS), [hasJobs, hasJobs ? session.jobs : null]);
  // What the box's line says about the session: its model, effort, context, and session cost, when blimpd says.
  const model = session.pill?.text ?? session.label;
  const effort = effortLabel(activeEffort);
  const ctx = session.context && session.context.limit > 0 ? Math.min(100, Math.round((session.context.used / session.context.limit) * 100)) : null;
  const cost = state.cost !== undefined && state.cost > 0 ? `${money(state.cost)} this session` : null;
  const fresh = away ? newMessages(state.messages, awayAt) : 0;

  const canSuggest = props.visible && canSend && !shellMode && !commandMode && !human &&
    !session.worker && session.state !== "working" && session.state !== "waiting" &&
    (multi ? project && thread?.activity === "done" && !files.length : session.chat);
  const advice = canSuggest && (
    <ModelAdvice link={props.link} dir={session.dir} draft={text} hasMessages={state.messages.length > 0}
      session={projectModelId ? { ...session, model: projectModelId } : session}
      onSwitch={choice => {
        const api = props.link.api;
        if (!api) return;
        setSwitchBusy(true);
        const change = thread && multi ? multi.switchModel(thread, choice) :
          api.switchSession(session.name, { kind: choice.kind, model: choice.model, currentEffort: activeEffort });
        void change.catch(e => setLocal(errorText(e))).finally(() => setSwitchBusy(false));
      }} />
  );
  const reviewStarted = useCallback((brief: string) => {
    if (box.current?.value === brief) setCaretPos(0);
    setText(current => current === brief ? "" : current);
  }, []);
  const reviews = props.visible && !multi && !session.project && !session.assistant && !session.worker && !session.coordinator &&
    session.chat && specParent && props.link.api && linkConnected && (
      <SpecPanel key={[props.link.id, specParent, startChannelId].join("/")} api={props.link.api} parent={specParent}
        destination={props.link.name + " · #" + (channelName ?? "general")} draft={text}
        canStart={!!canSuggest && !files.length && !mentionOpen} onPosting={setPosting} onStarted={reviewStarted}>
        {advice}
      </SpecPanel>
    );

  return (
    <div
      className="chat"
      data-chat={session.name}
      hidden={!props.visible}
      style={{ fontSize: terminalFontSize + 1 }}
      // A screenshot on the clipboard is attached, as the terminal's paste uploads one (TerminalPane).
      onPaste={(e) => {
        const list = pastedImages([...e.clipboardData.files], e.clipboardData.types.includes("text/plain"));
        if (!list.length) return;
        e.preventDefault();
        void attach(list);
      }}
    >
      <LinksContext value={links}>
        {reconnecting && (
          <div className="chat-offline" role="alert">
            <span>Connection lost</span>
            <span className="chat-offline-retry">{retrySecs > 0 ? `Trying again in ${retrySecs}s` : "Trying again…"}</span>
            <button type="button" className="chat-offline-try" onClick={() => client.current?.reconnectNow()}>
              Try now
            </button>
          </div>
        )}
        {props.visible && <ConversationFind list={scroller} messages={state.messages} />}
        <div className="chat-scroll">
          <div className="chat-list" ref={scroller} onScroll={onScroll}>
            <div className="chat-items" ref={items}>
              <ChatRows
                list={list}
                actions={messageActions}
                meta={meta}
                sinceId={sinceId}
                jobsById={jobsById}
                openVisual={openVisual}
                openPath={openPath}
              />
              {state.outgoing.filter((o) => !(o.state === "sent" && isQueued(o.text, queued))).map((o) => (
                <div key={o.id} className="chat-r chat-turn">
                  <div className={"chat-msg user pending" + (o.state === "failed" ? " failed" : "") + (o.text.startsWith("!") ? " shell" : "")}>
                    {o.text.startsWith("!") ? (
                      <>
                        <span className="chat-pending-bang">!</span>
                        <code>{o.text.slice(1)}</code>
                      </>
                    ) : (
                      <LinkedText text={o.text} />
                    )}
                    {o.state === "failed" && (
                      <div className="chat-error">
                        <span>{o.error}</span>
                        <span className="chat-error-actions">
                          <button onClick={() => client.current?.retry(o.id)}>Send again</button>
                          <button
                            onClick={() => {
                              client.current?.discard(o.id);
                              if (!text) {
                                if (o.text.startsWith("!") && supportsBang) {
                                  setShellMode(true);
                                  setText(o.text.slice(1));
                                } else {
                                  setText(o.text);
                                }
                              }
                            }}
                          >
                            Remove
                          </button>
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              ))}
              {state.draft && (
                <div className="chat-r chat-reply">
                  <div className="chat-msg assistant draft">{state.draft}</div>
                  <span className="chat-c3 chat-writing">Writing</span>
                </div>
              )}
              {state.phase === "unreadable" && (
                <div className="chat-r">
                  <div className="chat-status">
                    There's no conversation to show yet.
                    <button onClick={props.onTerminal}>Open terminal</button>
                  </div>
                </div>
              )}
              {state.phase === "ended" && (
                <div className="chat-r">
                  <div className="chat-status">This session has ended.</div>
                </div>
              )}
              {prompt && (
                <div className="chat-r chat-asks">
                  <span className="chat-rail chat-node">
                    <span className="ask" aria-hidden>
                      ?
                    </span>
                  </span>
                  <PromptCard
                    key={JSON.stringify(prompt)}
                    prompt={prompt}
                    ready={live}
                    active={props.visible && props.focused}
                    notice={state.notice}
                    // The last notice goes, so a refusal of this answer shows as a new one (and frees the card).
                    onAnswer={(a) => (client.current?.clearNotice(), client.current?.answer(a))}
                    onDismiss={(at) => (client.current?.clearNotice(), client.current?.dismiss(at))}
                    onDeny={(at, why) => (client.current?.clearNotice(), client.current?.deny(at, why))}
                    onTerminal={props.onTerminal}
                  />
                </div>
              )}
              {/* Small lines where the reply will come, like a step's; Stop is in the box. */}
              <ChatActivity front={doing.front} now={now} />
              {state.queued && (
                <div className="chat-r chat-queued">
                  <div>
                    <div className="chat-queued-caption">
                      <Icon name="clock" />
                      Queued, sends when this reply ends
                      <button onClick={() => (client.current?.clearNotice(), client.current?.unqueue())} title="Take the queued messages back into the message box">
                        Edit
                      </button>
                    </div>
                    {state.queued.map((q, i) => (
                      <div key={i} className="chat-msg user pending queued">
                        {q}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
          {away && (
            <div className="chat-jump-anchor">
              <div className="chat-r">
                <button
                  className="chat-jump"
                  onClick={() => {
                    stick.current = true;
                    setAway(false);
                    toEnd();
                  }}
                >
                  <Icon name="down" />
                  Jump to latest
                  {fresh > 0 && <span className="chat-jump-n">{fresh} new</span>}
                </button>
              </div>
            </div>
          )}
        </div>
      </LinksContext>
      {notice && (
        <div className="chat-notice-row">
          <div className="chat-r">
            <div className="chat-notice" role="status">
              <span>{notice}</span>
              <button
                className="tab-close"
                aria-label="Dismiss"
                onClick={() => {
                  client.current?.clearNotice();
                  setLocal(null);
                }}
              >
                ×
              </button>
            </div>
          </div>
        </div>
      )}
      {sw && (
        <div className="chat-switch-row">
          <div className="chat-r">
            <div className={"chat-switch-bar " + sw.state} role="status">
              {(sw.state === "writing" || sw.state === "swapping") && <span className="chat-switch-spin" aria-hidden />}
              <span className="chat-switch-msg">
                {sw.state === "writing"
                  ? `Writing handoff for ${sw.targetLabel}…`
                  : sw.state === "swapping"
                    ? `Switching to ${sw.targetLabel}…`
                    : sw.error || `Couldn't switch to ${sw.targetLabel}`}
              </span>
              <span className="chat-switch-actions">
                {sw.state === "failed" && (
                  <button
                    type="button"
                    className="chat-switch-btn primary"
                    disabled={switchBusy}
                    onClick={() => void onSwitchDirect()}
                  >
                    {sw.mode === "handoff" ? "Switch without handoff" : "Retry"}
                  </button>
                )}
                <button
                  type="button"
                  className="chat-switch-btn"
                  disabled={sw.state === "swapping" || switchBusy}
                  onClick={() => void onCancelSwitch()}
                >
                  Cancel
                </button>
              </span>
            </div>
          </div>
        </div>
      )}
      <StartWithMenu controller={startWith} onOpenSession={(name) => openSession.current(name)} />
      {reviews}
      <form
        className="chat-box"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        {warning && warning !== notice && <div className="mp-audience" role="status">{warning}</div>}
        <div className="chat-r">
          <div className="chat-span">
            <div className={"chat-box-row" + (shellMode ? " shell-mode" : commandMode ? " command-mode" : "")}>
              {slash && (
                <ChatSlashMenu
                  items={slashItems}
                  active={activeSlashIndex}
                  loading={loadingCmds && !cmdInfo}
                  onHover={setSlashIndex}
                  onPick={pickSlash}
                />
              )}
              {!slash && mention && (
                <ChatMention
                  trigger={mention.trigger}
                  items={mentionItems}
                  active={activeMentionIndex}
                  loading={mention.trigger === "@" && loadingFiles}
                  onHover={setMentionIndex}
                  onPick={pickMention}
                />
              )}
              {files.length > 0 && (
                <div className="chat-files">
                  {files.map((f) => (
                    <span key={f} className="chat-file" title={f}>
                      {baseName(f)}
                      <button type="button" aria-label={`Remove ${baseName(f)}`} onClick={() => unattach(f)}>
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="chat-input-wrap">
                {shellMode && (
                  <span className="chat-shell-prompt" aria-hidden="true">
                    !
                  </span>
                )}
                <ComposerInput
                  ref={box}
                  ariaLabel="Message"
                  readOnly={posting}
                  placeholder={human ? (alias ? "Message everyone or @" + alias + "…" : "Reply…") : remote ? "Ask your Codex…" : switching ? "Switching models…" : asked ? "Answer the question above first" : shellMode ? "Run a shell command…" : `Message ${agentName(session)}…`}
                  title={shellMode ? "Enter to run" : "Enter to send · Shift+Enter for a new line"}
                  disabled={switching && !human && !thread}
                  value={text}
                  sessionRefs={composerSessionRefs}
                  onChange={(val, pos) => {
                    if (reference && !val.split(/\s+/).includes(reference)) setReference(undefined);
                    if (!shellMode && supportsBang && text === "" && val.startsWith("!")) {
                      const trimmed = val.slice(1);
                      const strip = trimmed.startsWith(" ") ? 2 : 1;
                      const nextText = val.slice(strip);
                      const nextCaret = Math.max(0, pos - strip);
                      caret.current = nextCaret;
                      setShellMode(true);
                      setText(nextText);
                      setCaretPos(nextCaret);
                      return;
                    }
                    setText(val);
                    setCaretPos(pos);
                  }}
                  onCaretChange={setCaretPos}
                  onKeyDown={(e) => {
                    if (slash && !e.nativeEvent.isComposing) {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setSlashDismissed(slash.query);
                        return;
                      }
                      if (slashItems.length > 0) {
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          setSlashIndex((i) => (i + 1) % slashItems.length);
                          return;
                        }
                        if (e.key === "ArrowUp") {
                          e.preventDefault();
                          setSlashIndex((i) => (i - 1 + slashItems.length) % slashItems.length);
                          return;
                        }
                        if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                          e.preventDefault();
                          pickSlash(slashItems[activeSlashIndex]);
                          return;
                        }
                      }
                    }
                    if (mention && !e.nativeEvent.isComposing) {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setDismissedAt(`${mention.trigger}:${mention.start}`);
                        return;
                      }
                      if (mentionItems.length > 0) {
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          setMentionIndex((i) => (i + 1) % mentionItems.length);
                          return;
                        }
                        if (e.key === "ArrowUp") {
                          e.preventDefault();
                          setMentionIndex((i) => (i - 1 + mentionItems.length) % mentionItems.length);
                          return;
                        }
                        if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                          e.preventDefault();
                          pickMention(mentionItems[activeMentionIndex]);
                          return;
                        }
                      }
                    }
                    if (shellMode && !e.nativeEvent.isComposing) {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setShellMode(false);
                        return;
                      }
                      const sel = box.current?.getSelectionRange();
                      if (e.key === "Backspace" && sel?.start === 0 && sel?.end === 0) {
                        e.preventDefault();
                        setShellMode(false);
                        return;
                      }
                    }
                    // Enter sends, ⇧Enter is a new line, and Enter that ends an input method's composing is the method's.
                    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
                    e.preventDefault();
                    send();
                  }}
                />
              </div>
              {!reviews && advice}
              <div className="chat-box-tools" data-activity={thread?.activity}>
                <button hidden={!!thread && (!project || human)} type="button" className="chat-attach" aria-label="Attach files"
                  title={project ? "Attach to your project. Model replies are shared." : "Attach files"}
                  disabled={switching || posting} onClick={() => void pickFiles(project).then(attach)}>
                  <Icon name="clip" />
                </button>
                {thread && multi && <>
                  {resume && (
                    <button type="button" className="ch-topbar-btn" aria-label="Resume session" disabled={posting || !!text}
                      title={text ? "Send or clear your comment before resuming" : "Resume on " + multi.destination}
                      onClick={() => {
                        setLocal(null);
                        setPosting(true);
                        void resume(thread).catch(e => setLocal(errorText(e))).finally(() => setPosting(false));
                      }}><Icon name="run" />Resume</button>
                  )}
                  {remote && thread.activity === "running" && <span className="chat-ctx" role="status">Project running</span>}
                </>}
                {shellMode && (
                  <span className="chat-mode-badge shell">
                    Shell
                    <button
                      type="button"
                      aria-label="Exit shell mode"
                      title="Exit shell mode (Esc)"
                      onClick={() => {
                        setShellMode(false);
                        box.current?.focus();
                      }}
                    >
                      ×
                    </button>
                  </span>
                )}
                <span className="chat-ctx" hidden={!!thread && !project}>
                  {thread ? multi && projectModelId && (
                    <ModelPicker link={props.link} session={{ ...session, model: projectModelId }} hasMessages={state.messages.length > 0}
                      label={chatModelName(projectModelId)}
                      handoff={choice => multi.switchModel(thread, choice)} />
                  ) : <>
                  {(model || (session.chat && !session.worker && sw)) &&
                    (session.chat && !session.worker ? (
                      <ModelPicker
                        link={props.link}
                        session={session}
                        label={model ?? session.kind}
                        hasMessages={state.messages.length > 0}
                        currentEffort={activeEffort}
                      />
                    ) : (
                      <span className="chat-ctx-model">{model}</span>
                    ))}
                  {canPickEffort && <EffortPicker link={props.link} session={session} label={model ?? session.kind} currentEffort={activeEffort} />}
                  {((!canPickEffort && effort) || ctx !== null || cost) && (
                    <span className="chat-ctx-meta">
                      {!canPickEffort && effort && <span className="chat-ctx-effort">{effort}</span>}
                      {ctx !== null && (
                        <span className="chat-meter" title={`${ctx}% of ${agentName(session)}'s context is used`}>
                          <i style={{ ["--used" as string]: `${ctx}%` }} />
                          {ctx}% context
                        </span>
                      )}
                      {cost && <span className="chat-ctx-cost">{cost}</span>}
                    </span>
                  )}
                  </>}
                </span>
                {!doing.back.length && !shellMode && !(matchedCmd && !slashOpen) && (
                  <span className="chat-hints">
                    {supportsSlash && <span>/ commands</span>}
                    {supportsBang && <span>! shell</span>}
                    <span>{multi ? thread ? alias ? "@ people & AI" : "@ people" : "@ people and files" : "@ files"}</span>
                    <span title={thread ? "Session references share names" : undefined}>^ sessions</span>
                  </span>
                )}
                {session.state === "working" && !asked && (
                  <button type="button" className="chat-stop" aria-label="Stop" title={`Stop ${agentName(session)}`} onClick={() => client.current?.stop()}>
                    <Icon name="stop" />
                    Stop
                  </button>
                )}
                {shellMode ? (
                  <button type="submit" className="chat-send run" aria-label="Run command" title="Run command (Enter)" disabled={!canSend}>
                    Run
                  </button>
                ) : (
                  <button type="submit" className="chat-send" aria-label="Send" data-target={route?.to}
                    title={thread ? sendTitle + " · " + scope : "Send (Enter)"} disabled={!canSend}>
                    <Icon name={thread && human ? "msg" : "up"} />
                  </button>
                )}
              </div>
            </div>
            {/* The background jobs, in place of the hints while there are any. */}
            {doing.back.length ? (
              <ChatJobs jobs={doing.back} now={now} />
            ) : shellMode ? (
              <div className="chat-hints">
                <span>Enter to run</span>
                <span>Esc or Backspace to exit shell mode</span>
                <span>@ files</span>
                <span>^ sessions</span>
              </div>
            ) : matchedCmd && !slashOpen ? (
              <div className="chat-hints">
                <span className="chat-hint-cmd">
                  <code>/{matchedCmd.name}</code> — {matchedCmd.description}
                </span>
                <span>Enter to send</span>
              </div>
            ) : null}
          </div>
        </div>
      </form>
    </div>
  );
}
