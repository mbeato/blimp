import { useContext } from "react";
import { MultiplayerContext } from "../lib/multiplayer";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ApiError, type BotPost, type Channel, type Harness, type Job, type Prompt, type ScheduledJob, type Session } from "../lib/api";
import {
  botPostsForChannel,
  buildChannelTimeline,
  coordinatorModelFor,
  findChannelCoordinator,
  sameDir,
  schedulesForChannel,
  type ChannelThreadItem,
  type ChannelTimelineEntry,
} from "../lib/channels";
import { ChatClient, initial, type ChatMessage, type ChatState } from "../lib/chat";
import { chatModelName, clockTime, dayLabel, formatDuration, modelSwatch, sameDay, turnMeta, type ModelChange, type ModelSwatch, type TurnEnd } from "../lib/chatdoc";
import { activity, didWords, peerMessage, pendingTools, rows, type Row } from "../lib/chatrows";
import { chatPrompt, isQueued } from "../lib/chatview";
import { errorText, type ServerLink } from "../lib/connection";
import { baseName } from "../lib/files";
import { sessionTitle } from "../lib/sessions";
import type { ThreadRef } from "../lib/tabs";
import { relTime } from "../lib/time";
import { branchLine, overlapLabel, overlapTooltip, prWords } from "../lib/work";
import { ChannelComposer, fetchServerCatalog, type CatalogSnapshot } from "./ChannelComposer";
import { ChatActivity, ChatJobs } from "./ChatActivity";
import { AgentCard, ChangedFilesRow, ModelChangeRow, TurnFooter } from "./ChatCards";
import { Icon } from "./ChatIcons";
import { HarnessLogo } from "./HarnessLogo";
import { ChatMessageView, LinkedText, LinksContext, StepsRow, type ChatLinks, type Mark } from "./ChatMessageView";
import { ChannelJobsPopover, JobEditorDialog, type JobEditorPayload } from "./JobsManager";
import { DraftMark } from "./DraftMark";
import { sessionKey } from "../lib/sessionLocal";
import { popOutSession, RenameSession, SessionMenuItems } from "./SessionDetails";
import { PromptCard } from "./PromptCard";
import { StartWithMenu, useStartWithSession } from "./StartWithMenu";
import {
  liveThreadState,
  PinnedThreadsPopover,
  threadStateLabel,
  ThreadPill,
  threadLogoOf,
  threadPillOf,
  threadRefOf,
} from "./ThreadPopovers";

type PopoverState =
  | { kind: "pins"; rect: DOMRect | null }
  | { kind: "jobs"; rect: DOMRect | null };

type JobEditorState = { kind: "create" } | { kind: "edit"; job: ScheduledJob };

type CardMenuState = {
  item: ChannelThreadItem;
  x: number;
  y: number;
};

type PendingCoordSend = {
  id: string;
  key: string;
  coordName: string;
  text: string;
  files: string[];
};

export type CoordinatorStatus = "Waking…" | "Needs you" | "Working" | "Ready" | "Asleep";

const NEAR_END = 24;
const EMPTY_JOBS = new Map<string, Job>();

const markOf = (s: Session): Mark =>
  s.state === "waiting" ? "waiting" : s.unread ? "unread" : s.state === "working" ? "working" : "idle";

export type ChannelLinkTarget = {
  id: string;
  title: string;
  mark: Mark;
  harness?: Harness;
  ref: ThreadRef;
};

/** Collects clickable live session names/IDs and archived thread UUIDs for a workspace channel feed. */
export function collectChannelLinkTargets(opts: {
  sessions?: Session[] | null;
  dir: string;
  workspaceThreads?: ChannelThreadItem[];
  items?: ChannelThreadItem[];
}): Map<string, ChannelLinkTarget> {
  const targets = new Map<string, ChannelLinkTarget>();
  const liveByName = new Map<string, Session>();

  for (const s of opts.sessions ?? []) {
    if (!s.name || s.coordinator || s.assistant || !sameDir(s.workspaceDir ?? s.dir, opts.dir)) continue;
    if (!liveByName.has(s.name)) liveByName.set(s.name, s);
  }
  for (const list of [opts.workspaceThreads, opts.items]) {
    for (const item of list ?? []) {
      if (item.kind !== "live") continue;
      const s = item.session;
      if (!s.name || s.coordinator || s.assistant || liveByName.has(s.name)) continue;
      liveByName.set(s.name, s);
    }
  }

  const liveEntries: ChannelLinkTarget[] = [];
  for (const s of liveByName.values()) {
    const harness = s.harness ?? s.pill?.harness;
    const entry: ChannelLinkTarget = {
      id: s.name,
      title: sessionTitle(s).trim() || s.name,
      mark: markOf(s),
      ...(harness ? { harness } : {}),
      ref: { kind: "live", name: s.name },
    };
    targets.set(s.name, entry);
    liveEntries.push(entry);
  }

  let idx = 0;
  for (const s of liveByName.values()) {
    const entry = liveEntries[idx++];
    for (const rawId of [s.sessionId, ...(s.segmentIds ?? [])]) {
      const id = rawId?.trim();
      if (!id || targets.has(id)) continue;
      targets.set(id, { ...entry, id });
    }
  }

  for (const list of [opts.workspaceThreads, opts.items]) {
    for (const item of list ?? []) {
      if (item.kind !== "archived") continue;
      const c = item.conversation;
      const id = c.sessionId?.trim();
      if (!id || targets.has(id)) continue;
      targets.set(id, {
        id,
        title: item.title?.trim() || c.title?.trim() || id,
        mark: c.unread ? "unread" : "idle",
        harness: c.harness ?? "claude",
        ref: { kind: "archived", sessionId: id, harness: c.harness ?? "claude" },
      });
    }
  }

  return targets;
}

export type CoordinatorSendPlan =
  | { kind: "direct" }
  | { kind: "queue"; coordName: string }
  | { kind: "wake"; resetEndedSocket: boolean };

/** Selects coordinator messages to display without wiping asleep history on brief unreadable/connecting frames. */
export function visibleCoordinatorMessages(
  activeCoordName: string | null,
  chatState: Pick<ChatState, "phase" | "messages">,
  asleepMessages: ChatMessage[],
): ChatMessage[] {
  if (!activeCoordName) return asleepMessages;
  if (chatState.phase === "live" || chatState.messages.length > 0) {
    return chatState.messages;
  }
  return asleepMessages;
}

/** Resolves effective coordinator model across optimistic updates, persisted channels state, live session, and asleep fallback. */
export function resolveEffectiveCoordinatorModel(opts: {
  optimistic?: { hasValue: boolean; model: string | null };
  persistedModel?: string;
  sessionModel?: string;
  asleepModel?: string;
}): string | undefined {
  if (opts.optimistic?.hasValue) return opts.optimistic.model ?? undefined;
  return opts.persistedModel ?? opts.sessionModel ?? opts.asleepModel;
}

/** True once a live coordinator is past startup/trust prompts and ready to accept a message. */
export function isCoordinatorReadyForSend(
  coordSession: Pick<Session, "harness" | "sessionId" | "prompt" | "state"> | null | undefined,
): boolean {
  if (!coordSession) return false;
  if (coordSession.prompt?.kind === "trust" || coordSession.state === "waiting") return false;
  if (coordSession.harness === "antigravity" || coordSession.harness === "codex") return true;
  return Boolean(coordSession.sessionId);
}

/** True while a woken coordinator is still starting up or blocked on an initial folder-trust prompt. */
export function isAwaitingCoordinatorStartup(
  activeCoordName: string | null | undefined,
  coordSession: Pick<Session, "harness" | "sessionId" | "prompt" | "state"> | null | undefined,
  coordPrompt?: Pick<Prompt, "kind"> | null,
): boolean {
  if (!activeCoordName) return false;
  if (!coordSession) return true;
  if (coordPrompt?.kind === "trust" || coordSession.prompt?.kind === "trust") return true;
  if (coordSession.harness === "antigravity" || coordSession.harness === "codex") {
    return !coordSession.sessionId && coordSession.state === "waiting";
  }
  return !coordSession.sessionId;
}

/** Plans whether a coordinator message sends directly on a live socket, queues for a connecting socket, or wakes. */
export function planCoordinatorSend(opts: {
  activeCoordName: string | null;
  clientPhase?: ChatState["phase"];
  hasPendingForChannel: boolean;
  chatSliceEnded: boolean;
  awaitingStartup?: boolean;
}): CoordinatorSendPlan {
  if (opts.activeCoordName && opts.clientPhase === "live" && !opts.hasPendingForChannel && !opts.awaitingStartup) {
    return { kind: "direct" };
  }
  if (
    opts.activeCoordName &&
    (opts.clientPhase === "connecting" ||
      opts.clientPhase === "reconnecting" ||
      (opts.clientPhase === "unreadable" && !!opts.awaitingStartup) ||
      (opts.clientPhase === "live" && (opts.hasPendingForChannel || !!opts.awaitingStartup)))
  ) {
    return { kind: "queue", coordName: opts.activeCoordName };
  }
  return { kind: "wake", resetEndedSocket: opts.chatSliceEnded };
}

/** True when a 404 indicates missing coordinator routes on an older blimpd rather than a missing/deleted channel. */
export function isCoordinatorRouteMissing(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.message !== "no such channel";
}

/** Checks whether an async channel operation was invalidated by unmount or channel/workspace/link switch. */
export function isChannelContextStale(opts: {
  mounted: boolean;
  currentKey: string;
  requestKey: string;
  currentGen: number;
  requestGen: number;
}): boolean {
  return !opts.mounted || opts.currentKey !== opts.requestKey || opts.currentGen !== opts.requestGen;
}

/** Human status label for the channel coordinator top-bar pill. */
export function coordinatorStatusLabel(
  coordSession: Pick<Session, "state"> | null | undefined,
  waking = false,
): CoordinatorStatus {
  if (coordSession?.state === "waiting") return "Needs you";
  if (waking) return "Waking…";
  if (!coordSession) return "Asleep";
  if (coordSession.state === "working") return "Working";
  return "Ready";
}

function matchesFields(fields: (string | undefined)[], q: string): boolean {
  return fields.some((f) => !!f && f.toLowerCase().includes(q));
}

function matchesTimelineRow(row: Row, q: string): boolean {
  if (row.kind === "steps") {
    return row.tools.some((t) => matchesFields([t.summary, t.title, t.name, didWords(t), t.diff?.file, t.diff?.path], q));
  }
  if (row.kind === "agent") {
    const m = row.m;
    return matchesFields([m.summary, m.title, m.name, m.agent?.role], q);
  }
  const m = row.m;
  switch (m.role) {
    case "user":
    case "assistant":
      return matchesFields([m.text], q);
    case "tool":
      return matchesFields([m.summary, m.title, m.name, didWords(m), m.diff?.file, m.diff?.path], q);
    case "shell":
      return matchesFields([m.input, m.output], q);
    case "visual":
      return matchesFields([m.title, m.summary], q);
    case "file":
      return matchesFields([m.name, m.file, m.summary], q);
    case "notice":
      return matchesFields(m.kind === "switch" ? [m.text] : [m.text, m.body], q);
    case "compacted":
      return "session compacted".includes(q);
  }
}

function matchesBotPostSearch(post: BotPost, q: string): boolean {
  return matchesFields([post.jobName, post.summary, post.command, post.output, post.status], q);
}

/** Filters interleaved coordinator chat rows, channel thread cards, and bot posts by search query. */
export function filterTimelineEntries(entries: ChannelTimelineEntry[], rawQuery: string): ChannelTimelineEntry[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return entries;
  return entries.filter((entry) =>
    entry.kind === "thread"
      ? matchesChannelSearch(entry.item, q)
      : entry.kind === "row"
        ? matchesTimelineRow(entry.row, q)
        : matchesBotPostSearch(entry.post, q),
  );
}

/** Resolves an AI bot card's `View thread` target to a matching live session or archived thread fallback. */
export function resolveBotThreadRef(
  post: Pick<BotPost, "threadSessionId" | "threadHarness">,
  sessions: Session[] | null | undefined,
): ThreadRef | null {
  if (!post.threadSessionId) return null;
  const targetId = post.threadSessionId;
  const live = sessions?.find(
    (s) => !s.assistant && !s.coordinator && (s.sessionId === targetId || s.segmentIds?.includes(targetId)),
  );
  if (live) return { kind: "live", name: live.name };
  return {
    kind: "archived",
    sessionId: targetId,
    harness: post.threadHarness ?? "claude",
  };
}

/** Sorted comma-joined signature of unread bot post IDs in a channel. */
export function unreadBotPostSignature(posts: BotPost[]): string {
  return posts
    .filter((p) => p.unread)
    .map((p) => p.id)
    .sort()
    .join(",");
}

/** Guards auto-marking channel bot posts seen with focus, connection, in-flight, and 3s signature rate-limiting. */
export function canMarkBotPostsSeen(opts: {
  front: boolean;
  connected: boolean;
  focused: boolean;
  fetchKey: string;
  sig: string;
  inFlightKey: string | null;
  lastSent: { key: string; sig: string; at: number } | null;
  now?: number;
}): boolean {
  if (!opts.front || !opts.connected || !opts.focused || !opts.sig) return false;
  if (opts.inFlightKey === `${opts.fetchKey}\0${opts.sig}`) return false;
  if (
    opts.lastSent &&
    opts.lastSent.key === opts.fetchKey &&
    opts.lastSent.sig === opts.sig &&
    (opts.now ?? Date.now()) - opts.lastSent.at < 3000
  ) {
    return false;
  }
  return true;
}

function botStatusLabel(status: BotPost["status"], connected: boolean): string {
  switch (status) {
    case "running":
      return connected ? "Running" : "Running (offline)";
    case "ok":
      return "OK";
    case "attention":
      return "Needs look";
    case "error":
      return "Failed";
  }
}

export function matchesChannelSearch(item: ChannelThreadItem, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const fields: (string | undefined)[] = [item.title];
  if (item.kind === "live") {
    const s = item.session;
    fields.push(
      s.pill?.text,
      s.label,
      s.note?.text,
      s.waitingFor,
      s.prompt?.summary,
      s.work?.branch,
      s.git?.branch,
      s.run?.command,
    );
  } else {
    const c = item.conversation;
    fields.push(c.openingPrompt, c.pill?.text, c.model, c.note?.text);
  }
  return fields.some((f) => !!f && f.toLowerCase().includes(q));
}

export function threadPreviewText(item: ChannelThreadItem): string {
  if (item.kind === "live") {
    const s = item.session;
    return s.waitingFor || s.prompt?.summary || s.note?.text || s.run?.command || "";
  }
  const c = item.conversation;
  return c.note?.text || c.openingPrompt || "";
}

const SWATCH_PILL_CLASS: Record<ModelSwatch, string> = {
  claude: "harness-claude",
  glm: "harness-glm",
  codex: "harness-codex",
  agy: "harness-antigravity",
  other: "",
};

function YouAvatar() {
  return (
    <div className="ch-msg-av you" aria-hidden="true">
      <Icon name="person" />
    </div>
  );
}

function CoordAvatar() {
  return (
    <div className="ch-msg-av coord" aria-hidden="true">
      <Icon name="agent" />
    </div>
  );
}

export function CoordinatorTimelineRow(props: {
  row: Row;
  change?: ModelChange;
  end?: TurnEnd;
  effectiveCoordModel?: string;
  jobsById: Map<string, Job>;
  openPath?: (path: string) => void;
  openVisual: (id: string, title: string) => void;
}) {
  const { row: r, change, end } = props;
  const isUserMsg = r.kind === "message" && r.m.role === "user" && !peerMessage(r.m.text);
  const isAssistantMsg = r.kind === "message" && r.m.role === "assistant";

  if (isUserMsg) {
    return (
      <>
        {change && (
          <div className="ch-coord-sub">
            <ModelChangeRow change={change} />
          </div>
        )}
        <article className="ch-msg ch-msg-user">
          <YouAvatar />
          <div className="ch-msg-body">
            <div className="ch-msg-head">
              <span className="ch-msg-author">You</span>
              {r.m.at > 0 && <time className="ch-msg-time">{clockTime(r.m.at)}</time>}
            </div>
            <ChatMessageView m={r.m} onOpenVisual={props.openVisual} onOpenPath={props.openPath} />
            {end && end.files.length > 0 && <ChangedFilesRow files={end.files} onOpenPath={props.openPath} />}
            {end && end.footer && <TurnFooter footer={end.footer} />}
          </div>
        </article>
      </>
    );
  }

  if (isAssistantMsg) {
    const assistantMsg = r.m as Extract<ChatMessage, { role: "assistant" }>;
    const modelId = assistantMsg.model ?? props.effectiveCoordModel;
    const modelLabel = modelId ? chatModelName(modelId) : undefined;
    const swatchClass = modelId ? SWATCH_PILL_CLASS[modelSwatch(modelId)] : "";
    return (
      <>
        {change && (
          <div className="ch-coord-sub">
            <ModelChangeRow change={change} />
          </div>
        )}
        <article className="ch-msg ch-msg-assistant">
          <CoordAvatar />
          <div className="ch-msg-body">
            <div className="ch-msg-head">
              <span className="ch-msg-author">Coordinator</span>
              {modelLabel && (
                <span className={"harness-pill" + (swatchClass ? " " + swatchClass : "")}>
                  {modelLabel}
                </span>
              )}
              {assistantMsg.at > 0 && <time className="ch-msg-time">{clockTime(assistantMsg.at)}</time>}
            </div>
            <ChatMessageView m={r.m} onOpenVisual={props.openVisual} onOpenPath={props.openPath} />
            {end && end.files.length > 0 && <ChangedFilesRow files={end.files} onOpenPath={props.openPath} />}
            {end?.footer && (
              <TurnFooter footer={modelLabel ? { steps: end.footer.steps, durationMs: end.footer.durationMs } : end.footer} />
            )}
          </div>
        </article>
      </>
    );
  }

  return (
    <div className="ch-coord-entry ch-coord-sub">
      {change && <ModelChangeRow change={change} />}
      {r.kind === "steps" ? (
        <StepsRow tools={r.tools} onOpenPath={props.openPath} />
      ) : r.kind === "agent" ? (
        <AgentCard m={r.m} job={r.m.agent?.id ? props.jobsById.get(r.m.agent.id) : undefined} />
      ) : (
        <ChatMessageView m={r.m} onOpenVisual={props.openVisual} onOpenPath={props.openPath} />
      )}
      {end && end.files.length > 0 && <ChangedFilesRow files={end.files} onOpenPath={props.openPath} />}
      {end && end.footer && <TurnFooter footer={end.footer} />}
    </div>
  );
}

export function ChannelView(props: {
  link: ServerLink;
  dir: string;
  channel: Channel;
  channels: Channel[];
  items: ChannelThreadItem[];
  loadingConvs: boolean;
  front?: boolean;
  hidden?: boolean;
  workspaceThreads?: ChannelThreadItem[];
  botPosts?: BotPost[];
  schedules?: ScheduledJob[];
  runningScheduleIds?: string[];
  schedulesSupported?: boolean;
  focusComposerTick?: number;
  onComposerFocused?: () => void;
  onOpenThread: (ref: ThreadRef, initialView?: "chat" | "terminal") => void;
  onStarted: (sessionName: string, initialView: "chat" | "terminal") => void;
  onArchive: (s: Session) => void;
  onPin: (item: ChannelThreadItem, pinned: boolean) => void;
  onMoveChannel: (item: ChannelThreadItem, targetChannelId: string) => void;
  onOpenModels: () => void;
  onOpenPath?: (path: string) => void;
  onOpenVisual?: (id: string, title: string, session: string) => void;
  onNotice: (msg: string) => void;
  routed?: boolean;
  runGate?: ReactNode;
  workbenchControls?: ReactNode;
  serverControl?: ReactNode;
}) {
  const multi = useContext(MultiplayerContext);
  const room = multi?.rooms.find(r => r.local === props.channel.id);
  const intro = multi ? "Everyone in this channel can read its posts and sessions. Use @ to mention someone." :
    "Chat with the coordinator or use @model to start a thread. Active sessions appear under each channel in the sidebar.";
  const front = props.front ?? true;
  const frontRef = useRef(front);
  frontRef.current = front;
  const channelKey = `${props.link.key}\n${props.dir}\n${props.channel.id}`;
  const fetchKey = `${props.link.id}\n${props.dir}\n${props.channel.id}`;
  const connected = props.link.status === "connected" && !!props.link.api;

  const [query, setQuery] = useState("");
  const [popover, setPopover] = useState<PopoverState | null>(null);
  const [jobEditor, setJobEditor] = useState<JobEditorState | null>(null);
  const [expandedBotIds, setExpandedBotIds] = useState<string[]>([]);
  const [deletingBotPostIds, setDeletingBotPostIds] = useState<string[]>([]);
  const [catalog, setCatalog] = useState<CatalogSnapshot | null>(null);
  const [renameSession, setRenameSession] = useState<Session | null>(null);
  const [ctx, setCtx] = useState<CardMenuState | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const [unsupportedLinkId, setUnsupportedLinkId] = useState<number | null>(null);
  const [wakingKey, setWakingKey] = useState<string | null>(null);
  const [wokenCoord, setWokenCoord] = useState<{ key: string; name: string } | null>(null);
  const [socketSeq, setSocketSeq] = useState(0);
  const [pendingCoordSends, setPendingCoordSends] = useState<PendingCoordSend[]>([]);
  const [chatSlice, setChatSlice] = useState<{ key: string; state: ChatState }>(() => ({
    key: fetchKey,
    state: initial,
  }));
  const [asleepSlice, setAsleepSlice] = useState<{ key: string; messages: ChatMessage[]; model?: string } | null>(null);
  const [asleepLoadingKey, setAsleepLoadingKey] = useState<string | null>(null);
  const [optimisticModelSlice, setOptimisticModelSlice] = useState<{ key: string; model: string | null } | null>(null);

  const mountedRef = useRef(true);
  const linkRef = useRef(props.link);
  linkRef.current = props.link;
  const dirRef = useRef(props.dir);
  dirRef.current = props.dir;
  const fetchKeyRef = useRef(fetchKey);
  fetchKeyRef.current = fetchKey;

  const clientRef = useRef<ChatClient | null>(null);
  const asleepFetchReqRef = useRef(0);
  const catalogRef = useRef<CatalogSnapshot | null>(null);
  const catalogReqRef = useRef(0);
  const catalogInFlightRef = useRef<number | null>(null);
  const lastMarkedBotSigRef = useRef<{ key: string; sig: string; at: number } | null>(null);
  const markBotSeenInFlightRef = useRef<string | null>(null);
  const channelContextGenRef = useRef(0);
  const inFlightWakesRef = useRef(0);
  const dispatchedPendingRef = useRef(new Set<string>());
  const prevActiveCoordRef = useRef<{ key: string; name: string | null }>({ key: fetchKey, name: null });
  const pendingCoordSendsRef = useRef(pendingCoordSends);
  pendingCoordSendsRef.current = pendingCoordSends;
  const chatSliceRef = useRef(chatSlice);
  chatSliceRef.current = chatSlice;

  const openThreadRef = useRef(props.onOpenThread);
  openThreadRef.current = props.onOpenThread;
  const onOpenPathRef = useRef(props.onOpenPath);
  onOpenPathRef.current = props.onOpenPath;
  const onOpenVisualRef = useRef(props.onOpenVisual);
  onOpenVisualRef.current = props.onOpenVisual;
  const onNoticeRef = useRef(props.onNotice);
  onNoticeRef.current = props.onNotice;

  const feedRef = useRef<HTMLDivElement>(null);
  const feedInnerRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const needsBottomScrollRef = useRef(true);
  const stickRef = useRef(true);
  const lastScrollRef = useRef({ top: 0, height: 0, view: 0 });
  const scrollPositions = useRef(new Map<string, number>());
  const pendingTop = useRef<number | undefined>(undefined);

  const hasCoordinatorCatalog = props.link.channels?.coordinators !== undefined;
  useEffect(() => {
    if (hasCoordinatorCatalog && unsupportedLinkId === props.link.id) {
      setUnsupportedLinkId(null);
    }
  }, [hasCoordinatorCatalog, unsupportedLinkId, props.link.id]);

  const coordinatorUnsupported = unsupportedLinkId === props.link.id && !hasCoordinatorCatalog;
  const coordinatorEnabled = !multi && props.link.channels !== null && !coordinatorUnsupported;
  const waking = wakingKey === fetchKey;
  const asleepLoading = asleepLoadingKey === fetchKey;

  const coordSession = useMemo(
    () => findChannelCoordinator(props.link.sessions ?? [], props.dir, props.channel.id),
    [props.link.sessions, props.dir, props.channel.id],
  );
  const coordPrompt = coordSession ? chatPrompt(coordSession) : undefined;
  const coordReadyForSend = isCoordinatorReadyForSend(coordSession);
  const activeWokenName = wokenCoord && wokenCoord.key === fetchKey ? wokenCoord.name : null;
  const activeCoordName = coordSession?.name ?? activeWokenName;

  const chatState = chatSlice.key === fetchKey ? chatSlice.state : initial;
  const asleepMessages =
    asleepSlice && asleepSlice.key === fetchKey
      ? asleepSlice.messages
      : chatSlice.key === fetchKey && !activeCoordName
        ? chatSlice.state.messages
        : [];
  const asleepModel = asleepSlice && asleepSlice.key === fetchKey ? asleepSlice.model : undefined;
  const persistedCoordModel = useMemo(
    () => coordinatorModelFor(props.link.channels, props.dir, props.channel.id),
    [props.link.channels, props.dir, props.channel.id],
  );
  const effectiveCoordModel = resolveEffectiveCoordinatorModel({
    optimistic:
      optimisticModelSlice && optimisticModelSlice.key === fetchKey
        ? { hasValue: true, model: optimisticModelSlice.model }
        : undefined,
    persistedModel: persistedCoordModel,
    sessionModel: coordSession?.model,
    asleepModel,
  });

  const coordNameRef = useRef(activeCoordName ?? "");
  coordNameRef.current = activeCoordName ?? "";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      channelContextGenRef.current += 1;
    };
  }, []);

  // Reset transient popovers/filter/menus on channel or workspace change.
  useEffect(() => {
    setQuery("");
    setPopover(null);
    setJobEditor(null);
    setCtx(null);
  }, [channelKey]);

  // Invalidate in-flight fetches/wakes and reset live coordinator state on channel, workspace, or link change.
  useEffect(() => {
    asleepFetchReqRef.current += 1;
    channelContextGenRef.current += 1;
    inFlightWakesRef.current = 0;
    markBotSeenInFlightRef.current = null;
    setWakingKey(null);
    setWokenCoord(null);
    setPendingCoordSends([]);
    setAsleepLoadingKey(null);
    setAsleepSlice(null);
    setOptimisticModelSlice(null);
    setJobEditor(null);
    setExpandedBotIds([]);
    setDeletingBotPostIds([]);
    setChatSlice({ key: fetchKey, state: initial });
  }, [fetchKey]);

  // Clear optimistic coordinator model override once server channels state refreshes.
  useEffect(() => {
    setOptimisticModelSlice((prev) => (prev && prev.key === fetchKey ? null : prev));
  }, [props.link.channels, fetchKey]);

  // Drop wokenCoord fallback once coordSession arrives in link.sessions so auto-sleep returns cleanly to Asleep.
  useEffect(() => {
    if (coordSession && wokenCoord && wokenCoord.key === fetchKey && wokenCoord.name === coordSession.name) {
      setWokenCoord(null);
    }
  }, [coordSession, wokenCoord, fetchKey]);

  // Preserve transcript when coordinator transitions live -> asleep (auto-sleep) without flickering empty.
  useEffect(() => {
    const prev = prevActiveCoordRef.current;
    prevActiveCoordRef.current = { key: fetchKey, name: activeCoordName };
    if (prev.key === fetchKey && prev.name && !activeCoordName) {
      if (chatSlice.key === fetchKey && chatSlice.state.messages.length > 0) {
        setAsleepSlice((existing) => ({
          key: fetchKey,
          messages: chatSlice.state.messages,
          model: existing?.key === fetchKey ? existing.model : undefined,
        }));
      }
      setChatSlice({ key: fetchKey, state: initial });
      if (inFlightWakesRef.current === 0) {
        setWakingKey((cur) => (cur === fetchKey ? null : cur));
        if (pendingCoordSendsRef.current.some((p) => p.key === fetchKey)) {
          setPendingCoordSends((cur) => cur.filter((p) => p.key !== fetchKey));
          onNoticeRef.current("Coordinator ended before receiving your message.");
        }
      }
    }
  }, [fetchKey, activeCoordName, chatSlice]);

  // Keep the coordinator ChatClient alive while mounted (pause screen polling when hidden behind a thread).
  useEffect(() => {
    if (!activeCoordName) return;
    const reqKey = fetchKey;
    const targetName = activeCoordName;
    let prevPhase: ChatState["phase"] = initial.phase;
    const c = new ChatClient(
      () => (fetchKeyRef.current === reqKey ? linkRef.current.api?.chatUrl(targetName) ?? null : null),
      (next) => {
        if (!mountedRef.current || fetchKeyRef.current !== reqKey) return;
        const enteredEnded = prevPhase !== "ended" && next.phase === "ended";
        prevPhase = next.phase;
        setChatSlice({ key: reqKey, state: next });
        if (enteredEnded) {
          if (next.messages.length > 0) {
            setAsleepSlice((existing) => ({
              key: reqKey,
              messages: next.messages,
              model: existing?.key === reqKey ? existing.model : undefined,
            }));
          }
          setWokenCoord((prev) => (prev?.key === reqKey ? null : prev));
          setWakingKey((prev) => (prev === reqKey ? null : prev));
          if (pendingCoordSendsRef.current.some((p) => p.key === reqKey)) {
            setPendingCoordSends((prev) => prev.filter((p) => p.key !== reqKey));
            onNoticeRef.current("Coordinator ended before receiving your message.");
          }
        }
      },
      { active: frontRef.current },
    );
    clientRef.current = c;
    setChatSlice((prev) =>
      prev.key === reqKey && prev.state.messages.length > 0
        ? prev
        : { key: reqKey, state: c.state },
    );
    return () => {
      c.close();
      if (clientRef.current === c) clientRef.current = null;
    };
  }, [activeCoordName, fetchKey, socketSeq]);

  useEffect(() => {
    clientRef.current?.setActive(front);
  }, [front]);

  // Retry a reconnecting coordinator socket immediately when the server link comes back up.
  useEffect(() => {
    if (props.link.status === "connected" && clientRef.current?.state.phase === "reconnecting") {
      clientRef.current.reconnectNow();
    }
  }, [props.link.status]);

  // Asleep read-only history fetch (never wakes coordinator on channel open).
  useEffect(() => {
    const api = props.link.api;
    if (multi || activeCoordName || !connected || !api || props.link.channels === null || coordinatorUnsupported) {
      setAsleepLoadingKey((prev) => (prev === fetchKey ? null : prev));
      return;
    }

    let cancelled = false;
    const reqId = ++asleepFetchReqRef.current;
    const reqKey = fetchKey;
    const reqLinkId = props.link.id;
    const reqChannelId = props.channel.id;
    const reqDir = props.dir;

    setAsleepLoadingKey(reqKey);

    void api.coordinatorMessages(reqChannelId, reqDir).then(
      (res) => {
        if (cancelled || !mountedRef.current || asleepFetchReqRef.current !== reqId || fetchKeyRef.current !== reqKey) {
          return;
        }
        setAsleepLoadingKey((prev) => (prev === reqKey ? null : prev));
        setAsleepSlice({
          key: reqKey,
          messages: Array.isArray(res.messages) ? res.messages : [],
          model: res.model,
        });
      },
      (e) => {
        if (cancelled || !mountedRef.current || asleepFetchReqRef.current !== reqId || fetchKeyRef.current !== reqKey) {
          return;
        }
        setAsleepLoadingKey((prev) => (prev === reqKey ? null : prev));
        if (isCoordinatorRouteMissing(e)) {
          setUnsupportedLinkId(reqLinkId);
        }
      },
    );

    return () => {
      cancelled = true;
    };
  }, [
    activeCoordName,
    connected,
    props.link.api,
    props.link.id,
    props.link.channels,
    coordinatorUnsupported,
    fetchKey,
    props.channel.id,
    props.dir,
  ]);

  // Dispatch queued one-shot coordinator sends once ChatClient reaches phase === "live"
  // and the coordinator is ready for send (past startup/trust prompts; sessionId present for Claude).
  useEffect(() => {
    if (!front || chatSlice.key !== fetchKey || chatSlice.state.phase !== "live") return;
    const client = clientRef.current;
    if (!client || client.state.phase !== "live") return;
    if (!coordReadyForSend || coordPrompt) return;
    const matching = pendingCoordSends.filter((p) => p.key === fetchKey && p.coordName === activeCoordName);
    if (matching.length === 0) return;

    for (const p of matching) {
      if (dispatchedPendingRef.current.has(p.id)) continue;
      dispatchedPendingRef.current.add(p.id);
      client.clearNotice();
      client.send(p.text, p.files);
    }
    const sentIds = new Set(matching.map((p) => p.id));
    setPendingCoordSends((prev) => prev.filter((p) => !sentIds.has(p.id)));
    setWakingKey((prev) => (prev === fetchKey ? null : prev));
    stickRef.current = true;
  }, [front, fetchKey, activeCoordName, chatSlice, pendingCoordSends, coordReadyForSend, coordPrompt]);

  // Escape closes card context menu and restores focus to the source card.
  useEffect(() => {
    if (!ctx) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setCtx(null);
      returnFocusRef.current?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [ctx]);

  const coordMessages: ChatMessage[] = useMemo(
    () => visibleCoordinatorMessages(activeCoordName, chatState, asleepMessages),
    [activeCoordName, chatState.phase, chatState.messages, asleepMessages],
  );

  const coordWorking = coordSession?.state === "working";
  const asked = !!coordPrompt;
  const coordPendingTools = useMemo(
    () => pendingTools(coordMessages, coordWorking && !asked),
    [coordMessages, coordWorking, asked],
  );
  const coordRows = useMemo(() => rows(coordMessages, coordPendingTools), [coordMessages, coordPendingTools]);
  const coordMeta = useMemo(
    () => turnMeta(coordMessages, coordRows, coordWorking),
    [coordMessages, coordRows, coordWorking],
  );
  const doing = useMemo(
    () =>
      activity({
        messages: coordMessages,
        working: coordWorking,
        draft: !!chatState.draft,
        asked,
        jobs: coordSession?.jobs,
      }),
    [coordMessages, coordWorking, chatState.draft, asked, coordSession?.jobs],
  );
  const hasJobs = !!coordSession?.jobs?.length;
  const jobsById = useMemo(
    () => (hasJobs ? new Map(coordSession!.jobs!.map((j) => [j.id, j])) : EMPTY_JOBS),
    [hasJobs, coordSession?.jobs],
  );

  const reconnecting = !!activeCoordName && chatState.phase === "reconnecting";
  const fastTick = (doing.front.length + doing.back.length > 0 || reconnecting) && front;
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), fastTick ? 1_000 : 30_000);
    return () => clearInterval(id);
  }, [fastTick]);
  const retrySecs = reconnecting && chatState.retryAt ? Math.max(0, Math.ceil((chatState.retryAt - now) / 1000)) : 0;

  const startWith = useStartWithSession({
    link: props.link,
    dir: props.dir,
    channelId: props.channel.id,
    channelName: props.channel.name,
    active: !props.hidden,
    onError: (msg) => onNoticeRef.current(msg),
  });

  // Map every live session name/ID and archived thread UUID in this workspace for clickable ^thread chips.
  const linkTargets = useMemo(
    () =>
      collectChannelLinkTargets({
        sessions: props.link.sessions,
        dir: props.dir,
        workspaceThreads: props.workspaceThreads,
        items: props.items,
      }),
    [props.link.sessions, props.dir, props.workspaceThreads, props.items],
  );
  const linkTargetsRef = useRef(linkTargets);
  linkTargetsRef.current = linkTargets;
  const linkKey = [...linkTargets.values()]
    .map((t) => `${t.id}\0${t.mark}\0${t.title}\0${t.harness ?? ""}\0${t.ref.kind}\0${t.ref.kind === "live" ? t.ref.name : t.ref.sessionId}`)
    .join("\n");
  const links = useMemo<ChatLinks>(
    () => ({
      images: { api: props.link.api, dir: props.dir },
      names: [...linkTargets.keys()],
      mark: (n) => linkTargetsRef.current.get(n)?.mark ?? "idle",
      title: (n) => linkTargetsRef.current.get(n)?.title ?? n,
      harness: (n) => linkTargetsRef.current.get(n)?.harness,
      open: (n) => {
        const target = linkTargetsRef.current.get(n);
        if (target) openThreadRef.current(target.ref);
      },
      ...(!multi && !props.runGate && props.dir && { startWith: startWith.openFor }),
    }),
    [linkKey, multi, props.link.api, props.dir, props.runGate, startWith.openFor],
  );

  const hasOpenPath = !!props.onOpenPath;
  const openPath = useMemo(
    () =>
      hasOpenPath
        ? (path: string) => {
            const base = dirRef.current;
            const full = path.startsWith("/") || !base ? path : `${base.replace(/\/+$/, "")}/${path.replace(/^\.\//, "")}`;
            onOpenPathRef.current?.(full);
          }
        : undefined,
    [hasOpenPath],
  );
  const openVisual = useCallback((id: string, title: string) => {
    const session = coordNameRef.current;
    if (onOpenVisualRef.current) {
      onOpenVisualRef.current(id, title, session);
      return;
    }
    linkRef.current.openVisual?.({
      id,
      title,
      session,
      dir: dirRef.current,
      source: id,
      at: Date.now(),
    });
  }, []);

  const rawSchedules = props.schedules !== undefined ? props.schedules : props.link.schedules;
  const schedulesSupported = props.schedulesSupported ?? Array.isArray(rawSchedules);
  const channelSchedules = useMemo(
    () => schedulesForChannel(rawSchedules, props.dir, props.channel.id),
    [rawSchedules, props.dir, props.channel.id],
  );
  const rawRunningIds = props.runningScheduleIds ?? props.link.runningScheduleIds ?? [];
  const channelScheduleIds = useMemo(() => new Set(channelSchedules.map((j) => j.id)), [channelSchedules]);
  const channelRunningIds = useMemo(
    () =>
      props.link.status === "connected"
        ? rawRunningIds.filter((id) => channelScheduleIds.has(id))
        : [],
    [props.link.status, rawRunningIds, channelScheduleIds],
  );
  const rawBotPosts = props.botPosts !== undefined ? props.botPosts : props.link.botPosts;
  const channelBotPosts = useMemo(
    () => botPostsForChannel(rawBotPosts, props.dir, props.channel.id),
    [rawBotPosts, props.dir, props.channel.id],
  );

  // Load /models and /kinds catalog for JobEditorDialog when jobs UI is opened on a connected server.
  const ensureCatalog = useCallback(() => {
    const api = linkRef.current.api;
    if (linkRef.current.status !== "connected" || !api) return;
    const targetLinkId = linkRef.current.id;
    if (catalogRef.current?.linkId === targetLinkId || catalogInFlightRef.current === targetLinkId) return;
    const reqId = ++catalogReqRef.current;
    catalogInFlightRef.current = targetLinkId;
    void fetchServerCatalog(api, targetLinkId, catalogRef.current)
      .then((next) => {
        if (!mountedRef.current || catalogReqRef.current !== reqId || linkRef.current.id !== targetLinkId) return;
        if (next) {
          catalogRef.current = next;
          setCatalog(next);
        }
      })
      .finally(() => {
        if (catalogInFlightRef.current === targetLinkId) {
          catalogInFlightRef.current = null;
        }
      });
  }, []);

  useEffect(() => {
    if (connected && schedulesSupported && (popover?.kind === "jobs" || jobEditor !== null)) {
      ensureCatalog();
    }
  }, [connected, schedulesSupported, props.link.id, popover?.kind, jobEditor, ensureCatalog]);

  // Auto-mark unread bot posts seen when viewing the front-most channel with window focus (and on focus return).
  const unreadBotSig = useMemo(() => unreadBotPostSignature(channelBotPosts), [channelBotPosts]);

  useEffect(() => {
    if (!unreadBotSig && lastMarkedBotSigRef.current?.key === fetchKey) {
      lastMarkedBotSigRef.current = null;
    }
  }, [unreadBotSig, fetchKey]);

  const tryMarkBotPostsSeen = useCallback(() => {
    const curFetchKey = fetchKeyRef.current;
    const focused = typeof document !== "undefined" && document.hasFocus();
    if (
      !canMarkBotPostsSeen({
        front,
        connected,
        focused,
        fetchKey: curFetchKey,
        sig: unreadBotSig,
        inFlightKey: markBotSeenInFlightRef.current,
        lastSent: lastMarkedBotSigRef.current,
      })
    ) {
      return;
    }
    const api = linkRef.current.api;
    if (!api || typeof api.markBotPostsSeen !== "function") return;
    const reqFetchKey = curFetchKey;
    const reqSig = unreadBotSig;
    const sigKey = `${reqFetchKey}\0${reqSig}`;
    const reqDir = dirRef.current;
    const reqChannelId = props.channel.id;
    lastMarkedBotSigRef.current = { key: reqFetchKey, sig: reqSig, at: Date.now() };
    markBotSeenInFlightRef.current = sigKey;
    void api.markBotPostsSeen({ dir: reqDir, channelId: reqChannelId }).then(
      () => {
        if (markBotSeenInFlightRef.current === sigKey) {
          markBotSeenInFlightRef.current = null;
        }
      },
      () => {
        if (markBotSeenInFlightRef.current === sigKey) {
          markBotSeenInFlightRef.current = null;
        }
        if (
          mountedRef.current &&
          lastMarkedBotSigRef.current?.key === reqFetchKey &&
          lastMarkedBotSigRef.current?.sig === reqSig
        ) {
          lastMarkedBotSigRef.current = null;
        }
      },
    );
  }, [front, connected, fetchKey, unreadBotSig, props.channel.id]);

  useEffect(() => {
    tryMarkBotPostsSeen();
  }, [tryMarkBotPostsSeen]);

  useEffect(() => {
    if (typeof window === "undefined" || !front) return;
    const onFocus = () => tryMarkBotPostsSeen();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [front, tryMarkBotPostsSeen]);

  const timelineEntries = useMemo(
    () => buildChannelTimeline(coordRows, props.items, channelBotPosts),
    [coordRows, props.items, channelBotPosts],
  );
  const filteredEntries = useMemo(
    () => filterTimelineEntries(timelineEntries, query),
    [timelineEntries, query],
  );

  const queued = chatState.queued ?? [];
  const pendingOutgoing = chatState.outgoing.filter((o) => !(o.state === "sent" && isQueued(o.text, queued)));
  // An ack only confirms the terminal write. Keep listening for a late transcript
  // entry, and offer a manual resend only while the coordinator is idle.
  const awaitingEcho = chatState.phase === "live" && !coordWorking && !asked && !chatState.draft
    ? pendingOutgoing.find((o) => o.state === "sent")?.id
    : undefined;
  const [unconfirmedId, setUnconfirmedId] = useState<string>();
  useEffect(() => {
    setUnconfirmedId(undefined);
    if (!awaitingEcho) return;
    const timer = setTimeout(() => setUnconfirmedId(awaitingEcho), 15_000);
    return () => clearTimeout(timer);
  }, [awaitingEcho]);

  const pendingPreSocket = pendingCoordSends.filter(
    (p) => p.key === fetchKey && (!activeCoordName || p.coordName === activeCoordName),
  );
  const hasLiveCoordActivity = Boolean(
    waking ||
      pendingOutgoing.length > 0 ||
      pendingPreSocket.length > 0 ||
      chatState.draft ||
      coordPrompt ||
      doing.front.length > 0 ||
      queued.length > 0,
  );
  const roomMessages = room?.messages.filter(m => m.text.toLowerCase().includes(query.trim().toLowerCase()));
  const hasAnyTimelineContent = timelineEntries.length > 0 || hasLiveCoordActivity || !!room?.messages.length;

  // Missing entry means follow the latest message. Zero is a real reading position.
  useLayoutEffect(() => {
    pendingTop.current = scrollPositions.current.get(channelKey);
    stickRef.current = needsBottomScrollRef.current = pendingTop.current === undefined;
    lastScrollRef.current = { top: pendingTop.current ?? 0, height: 0, view: 0 };
  }, [channelKey]);

  const updateScroll = (el: HTMLElement) => {
    if (!el.clientHeight) return;
    if (pendingTop.current !== undefined) {
      el.scrollTop = pendingTop.current;
      if (Math.abs(el.scrollTop - pendingTop.current) < 1) pendingTop.current = undefined;
      return;
    }
    // A render can precede the scroll event. Don't undo a scroll up in that gap.
    const last = lastScrollRef.current;
    if (el.scrollTop < last.top && el.scrollHeight === last.height && el.clientHeight === last.view) {
      stickRef.current = needsBottomScrollRef.current = false;
    }
    if (stickRef.current || needsBottomScrollRef.current) el.scrollTop = el.scrollHeight;
  };

  const lookScroll = () => {
    const el = feedRef.current;
    if (!el || !el.clientHeight) return;
    lastScrollRef.current = { top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight };
  };

  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const scroller = feedRef.current;
    const inner = feedInnerRef.current;
    if (!scroller || !inner) return;
    const ro = new ResizeObserver(() => {
      if (!scroller.clientHeight) return;
      updateScroll(scroller);
      lookScroll();
    });
    ro.observe(scroller);
    ro.observe(inner);
    return () => ro.disconnect();
  }, []);

  // display:none ([hidden]) resets scrollTop in Chromium/WebKit; restore position when returning from a thread or tab.
  useLayoutEffect(() => {
    if (props.hidden || !front) return;
    const el = feedRef.current;
    if (!el || !el.clientHeight) return;
    if (stickRef.current || needsBottomScrollRef.current) {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTop = lastScrollRef.current.top;
    }
    lookScroll();
  }, [props.hidden, front]);

  useLayoutEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    updateScroll(el);
    if (!props.loadingConvs && !asleepLoading && (filteredEntries.length > 0 || hasLiveCoordActivity)) {
      needsBottomScrollRef.current = false;
    }
    lookScroll();
  }, [
    channelKey,
    filteredEntries.length,
    chatState.draft,
    pendingOutgoing.length,
    pendingPreSocket.length,
    coordPrompt?.at,
    doing.front.length,
    queued.length,
    waking,
    props.loadingConvs,
    asleepLoading,
    hasLiveCoordActivity,
  ]);

  const handleSendCoordinator = async (text: string, files: string[]) => {
    const api = props.link.api;
    if (!api || props.link.status !== "connected") {
      throw new Error("Not connected to server.");
    }

    const reqKey = fetchKey;
    const reqLinkId = props.link.id;
    const reqChannelId = props.channel.id;
    const reqDir = props.dir;

    const awaitingStartup = isAwaitingCoordinatorStartup(activeCoordName, coordSession, coordPrompt);
    const plan = planCoordinatorSend({
      activeCoordName,
      clientPhase: clientRef.current?.state.phase,
      hasPendingForChannel: pendingCoordSendsRef.current.some((p) => p.key === reqKey),
      chatSliceEnded: chatSliceRef.current.key === reqKey && chatSliceRef.current.state.phase === "ended",
      awaitingStartup,
    });

    if (plan.kind === "direct") {
      clientRef.current!.clearNotice();
      clientRef.current!.send(text, files);
      stickRef.current = true;
      return;
    }

    if (plan.kind === "queue") {
      if (awaitingStartup) setWakingKey(reqKey);
      setPendingCoordSends((prev) => [
        ...prev,
        { id: crypto.randomUUID(), key: reqKey, coordName: plan.coordName, text, files },
      ]);
      stickRef.current = true;
      return;
    }

    // Track channel-context generation (incremented only on channel/workspace/link switch or unmount)
    // so rapid consecutive sends in the same channel never invalidate each other's in-flight wake.
    const reqGen = channelContextGenRef.current;
    const isStale = () =>
      isChannelContextStale({
        mounted: mountedRef.current,
        currentKey: fetchKeyRef.current,
        requestKey: reqKey,
        currentGen: channelContextGenRef.current,
        requestGen: reqGen,
      });

    let wakeFinished = false;
    const finishWake = () => {
      if (wakeFinished) return;
      wakeFinished = true;
      if (!isStale()) {
        inFlightWakesRef.current = Math.max(0, inFlightWakesRef.current - 1);
      }
    };

    inFlightWakesRef.current += 1;
    setWakingKey(reqKey);
    try {
      const res = await api.wakeCoordinator(reqChannelId, reqDir);
      if (isStale()) return;
      finishWake();
      setWokenCoord({ key: reqKey, name: res.name });
      if (chatSliceRef.current.key === reqKey && chatSliceRef.current.state.phase === "ended") {
        setChatSlice({ key: reqKey, state: initial });
        setSocketSeq((n) => n + 1);
      }
      setPendingCoordSends((prev) => [
        ...prev,
        { id: crypto.randomUUID(), key: reqKey, coordName: res.name, text, files },
      ]);
      stickRef.current = true;
    } catch (e) {
      if (isStale()) return;
      finishWake();
      if (inFlightWakesRef.current === 0 && !pendingCoordSendsRef.current.some((p) => p.key === reqKey)) {
        setWakingKey((prev) => (prev === reqKey ? null : prev));
      }
      if (isCoordinatorRouteMissing(e)) {
        setUnsupportedLinkId(reqLinkId);
        throw new Error("Channel coordinators aren't supported on this server. Send again to start a thread.");
      }
      throw e;
    } finally {
      finishWake();
    }
  };

  const handleCoordinatorModelChange = async (model: string | null) => {
    const api = props.link.api;
    if (!api || props.link.status !== "connected") {
      const msg = "Not connected to server.";
      props.onNotice(msg);
      throw new Error(msg);
    }
    const reqKey = fetchKey;
    const reqGen = channelContextGenRef.current;
    const reqLinkId = props.link.id;
    const reqChannelId = props.channel.id;
    const reqDir = props.dir;
    const isStale = () =>
      isChannelContextStale({
        mounted: mountedRef.current,
        currentKey: fetchKeyRef.current,
        requestKey: reqKey,
        currentGen: channelContextGenRef.current,
        requestGen: reqGen,
      });
    try {
      const res = await api.setCoordinatorModel(reqChannelId, reqDir, model);
      if (isStale()) return;
      setOptimisticModelSlice({ key: reqKey, model: res.model ?? null });
      setAsleepSlice((prev) => (prev && prev.key === reqKey ? { ...prev, model: res.model } : prev));
    } catch (e) {
      if (isStale()) return;
      if (isCoordinatorRouteMissing(e)) {
        setUnsupportedLinkId(reqLinkId);
        return;
      }
      props.onNotice(`Couldn't change coordinator model: ${errorText(e)}`);
      throw e;
    }
  };

  const pinnedCount = useMemo(
    () => props.items.reduce((n, item) => (item.pinned ? n + 1 : n), 0),
    [props.items],
  );
  const enabledJobCount = useMemo(
    () => channelSchedules.reduce((n, j) => (j.enabled ? n + 1 : n), 0),
    [channelSchedules],
  );
  const anyChannelJobRunning = props.link.status === "connected" && channelRunningIds.length > 0;
  const otherChannels = useMemo(
    () => props.channels.filter((c) => c.id !== props.channel.id),
    [props.channels, props.channel.id],
  );

  const togglePopover = (kind: "pins" | "jobs", el: HTMLElement) => {
    setCtx(null);
    setPopover((prev) => (prev?.kind === kind ? null : { kind, rect: el.getBoundingClientRect() }));
  };

  const handleRunJobNow = async (job: ScheduledJob) => {
    const api = linkRef.current.api;
    if (!api || linkRef.current.status !== "connected") {
      throw new Error("Not connected to server.");
    }
    await api.runSchedule(job.id);
  };

  const handleToggleJobEnabled = async (job: ScheduledJob, next: boolean) => {
    const api = linkRef.current.api;
    if (!api || linkRef.current.status !== "connected") {
      throw new Error("Not connected to server.");
    }
    await api.updateSchedule(job.id, { enabled: next });
  };

  const handleDeleteJob = async (job: ScheduledJob) => {
    const api = linkRef.current.api;
    if (!api || linkRef.current.status !== "connected") {
      throw new Error("Not connected to server.");
    }
    await api.deleteSchedule(job.id);
  };

  const handleSaveJob = async (payload: JobEditorPayload) => {
    const api = linkRef.current.api;
    if (!api || linkRef.current.status !== "connected") {
      throw new Error("Not connected to server.");
    }
    const reqKey = fetchKey;
    const reqGen = channelContextGenRef.current;
    const targetEditor = jobEditor;
    if (targetEditor?.kind === "edit") {
      await api.updateSchedule(targetEditor.job.id, {
        name: payload.name,
        enabled: payload.enabled,
        schedule: payload.schedule,
        action: payload.action,
      });
    } else {
      await api.createSchedule({
        dir: props.dir,
        channelId: props.channel.id,
        name: payload.name,
        enabled: payload.enabled,
        schedule: payload.schedule,
        action: payload.action,
      });
    }
    if (
      !isChannelContextStale({
        mounted: mountedRef.current,
        currentKey: fetchKeyRef.current,
        requestKey: reqKey,
        currentGen: channelContextGenRef.current,
        requestGen: reqGen,
      })
    ) {
      setJobEditor(null);
    }
  };

  const handleDeleteBotPost = async (post: BotPost) => {
    const api = linkRef.current.api;
    if (!api || linkRef.current.status !== "connected") {
      onNoticeRef.current("Not connected to server.");
      return;
    }
    if (deletingBotPostIds.includes(post.id)) return;
    const reqKey = fetchKey;
    const reqGen = channelContextGenRef.current;
    const isStale = () =>
      isChannelContextStale({
        mounted: mountedRef.current,
        currentKey: fetchKeyRef.current,
        requestKey: reqKey,
        currentGen: channelContextGenRef.current,
        requestGen: reqGen,
      });
    setDeletingBotPostIds((prev) => (prev.includes(post.id) ? prev : [...prev, post.id]));
    try {
      await api.deleteBotPost(post.id);
    } catch (e) {
      if (isStale()) return;
      if (e instanceof ApiError && e.status === 404) return;
      onNoticeRef.current(`Couldn't dismiss ${post.jobName}: ${errorText(e)}`);
    } finally {
      if (!isStale()) {
        setDeletingBotPostIds((prev) => prev.filter((id) => id !== post.id));
      }
    }
  };

  const toggleBotOutput = (postId: string) => {
    setExpandedBotIds((prev) => (prev.includes(postId) ? prev.filter((id) => id !== postId) : [...prev, postId]));
  };

  const closeCtx = (restoreFocus = false) => {
    setCtx(null);
    if (restoreFocus) returnFocusRef.current?.focus();
  };

  const coordStatus = coordinatorStatusLabel(coordSession, waking);
  let lastDayAt = 0;

  return (
    <section className="ch-view" hidden={props.hidden} aria-label={`#${props.channel.name}`}>
      {renameSession && <RenameSession link={props.link} session={renameSession} close={() => setRenameSession(null)} />}
      <header className="ch-topbar">
        <div className="ch-topbar-title">
          <span className="ch-hash" aria-hidden>
            #
          </span>
          <span className="ch-topbar-name">{props.channel.name}</span>
          {props.serverControl}
          {coordinatorEnabled && (
            <span
              className={
                "ch-coord-pill" +
                (coordStatus === "Needs you"
                  ? " waiting"
                  : coordStatus === "Working" || coordStatus === "Waking…"
                    ? " working"
                    : coordStatus === "Ready"
                      ? " ready"
                      : " asleep")
              }
              aria-label={`Coordinator: ${coordStatus}`}
              title={
                coordStatus === "Asleep"
                  ? "Coordinator is asleep — send a message to wake it"
                  : `Coordinator: ${coordStatus}`
              }
            >
              {coordStatus === "Needs you" ? (
                <span className="ch-state-dot waiting" aria-hidden />
              ) : coordStatus === "Working" || coordStatus === "Waking…" ? (
                <span className="state-working" aria-hidden>
                  <span className="state-dot" />
                </span>
              ) : (
                <span className="ch-coord-dot" aria-hidden />
              )}
              <span>{coordStatus}</span>
            </span>
          )}
        </div>

        <div className="ch-topbar-actions">
          <button
            type="button"
            className="ch-topbar-btn"
            aria-haspopup="dialog"
            aria-expanded={popover?.kind === "pins"}
            aria-label="Pins"
            title={`Pinned threads in #${props.channel.name}`}
            onClick={(e) => togglePopover("pins", e.currentTarget)}
          >
            <Icon name="pin" />
            <span className="ch-btn-label">Pins</span>
            <span className="ch-badge-count">{pinnedCount}</span>
          </button>

          {schedulesSupported && (
            <button
              type="button"
              className="ch-topbar-btn"
              aria-haspopup="dialog"
              aria-expanded={popover?.kind === "jobs"}
              aria-label="Jobs"
              title={`Scheduled jobs in #${props.channel.name}`}
              onClick={(e) => togglePopover("jobs", e.currentTarget)}
            >
              <Icon name="clock" />
              <span className="ch-btn-label">Jobs</span>
              {anyChannelJobRunning && <span className="ch-job-dot running" aria-label="Job running" />}
              <span className="ch-badge-count">{enabledJobCount}</span>
            </button>
          )}

          <input
            type="search"
            className="ch-search"
            placeholder={`Filter #${props.channel.name}…`}
            aria-label={`Filter #${props.channel.name}`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              }
            }}
          />

          {multi && room && <button className="ch-topbar-btn" title={"Everyone in #" + room.name + " can join this session"}
            onClick={() => multi.start(room.local)}>New session</button>}
          {props.workbenchControls}
        </div>
      </header>

      {reconnecting && (
        <div className="chat-offline" role="alert">
          <span>Connection lost</span>
          <span className="chat-offline-retry">{retrySecs > 0 ? `Trying again in ${retrySecs}s` : "Trying again…"}</span>
          <button type="button" className="chat-offline-try" onClick={() => clientRef.current?.reconnectNow()}>
            Try now
          </button>
        </div>
      )}

      <LinksContext.Provider value={links}>
        <div
          ref={feedRef}
          className="ch-feed"
          onScroll={(e) => {
            const el = e.currentTarget;
            if (!el.clientHeight) return;
            const top = el.scrollTop;
            const left = el.scrollHeight - top - el.clientHeight;
            const sized = el.scrollHeight !== lastScrollRef.current.height || el.clientHeight !== lastScrollRef.current.view;
            if (pendingTop.current !== undefined && (sized || top === lastScrollRef.current.top)) return;
            pendingTop.current = undefined;
            if ((top < lastScrollRef.current.top || left > NEAR_END) && left > 1 && !sized) {
              stickRef.current = false;
              needsBottomScrollRef.current = false;
            } else if (left <= 1 || (top > lastScrollRef.current.top && left <= NEAR_END)) {
              stickRef.current = true;
            }
            if (stickRef.current) scrollPositions.current.delete(channelKey);
            else scrollPositions.current.set(channelKey, top);
            lookScroll();
          }}
        >
          <div ref={feedInnerRef} className="ch-feed-inner">
          {(props.loadingConvs || asleepLoading) && !hasAnyTimelineContent ? (
            <div className="archived-skeleton" aria-label="Loading threads">
              <div className="archived-skeleton-line" style={{ width: "62%" }} />
              <div className="archived-skeleton-line" style={{ width: "84%" }} />
              <div className="archived-skeleton-line" style={{ width: "48%" }} />
            </div>
          ) : !hasAnyTimelineContent ? (
            <>
              {!query.trim() && (
                <div className="ch-intro">
                  <h3># {props.channel.name}</h3>
                  <p>
                    {intro}
                  </p>
                </div>
              )}
              {!multi && <div className="ch-feed-empty">
                No threads in #{props.channel.name} yet. Type a message or @model below to start one.
              </div>}
            </>
          ) : filteredEntries.length === 0 && !roomMessages?.length && query.trim() ? (
            <div className="ch-feed-empty">No threads or messages match &ldquo;{query.trim()}&rdquo;.</div>
          ) : (
            <>
              {!query.trim() && (
                <div className="ch-intro">
                  <h3># {props.channel.name}</h3>
                  <p>
                    {intro}
                  </p>
                </div>
              )}
              {filteredEntries.map((entry) => {
                if (entry.kind === "row") {
                  const r = entry.row;
                  const rowId = r.kind === "steps" ? r.id : r.m.id;
                  const stamp = entry.at;
                  const showDay = stamp > 0 && (lastDayAt === 0 || !sameDay(lastDayAt, stamp));
                  if (stamp > 0) lastDayAt = stamp;
                  const change = coordMeta.modelChanges.get(rowId);
                  const end = coordMeta.turnEnds.get(rowId);

                  return (
                    <Fragment key={entry.key}>
                      {showDay && (
                        <div className="ch-day">
                          <span className="ch-day-pill">{dayLabel(stamp, now)}</span>
                        </div>
                      )}
                      <CoordinatorTimelineRow
                        row={r}
                        change={change}
                        end={end}
                        effectiveCoordModel={effectiveCoordModel}
                        jobsById={jobsById}
                        openPath={openPath}
                        openVisual={openVisual}
                      />
                    </Fragment>
                  );
                }

                if (entry.kind === "bot") {
                  const post = entry.post;
                  const stamp = post.startedAt;
                  const showDay = stamp > 0 && (lastDayAt === 0 || !sameDay(lastDayAt, stamp));
                  if (stamp > 0) lastDayAt = stamp;

                  const isUnread = !!post.unread && (post.status === "attention" || post.status === "error");
                  const isLiveConnected = props.link.status === "connected";
                  const isRunningLive = post.status === "running" && isLiveConnected;
                  const statusLabel = botStatusLabel(post.status, isLiveConnected);
                  const durationText =
                    post.endedAt !== undefined && post.endedAt >= post.startedAt
                      ? formatDuration(post.endedAt - post.startedAt)
                      : undefined;
                  const hasShellOutput = post.actionKind === "shell" && Boolean(post.output || post.command);
                  const outputOpen = hasShellOutput && expandedBotIds.includes(post.id);
                  const threadRef = resolveBotThreadRef(post, props.link.sessions);
                  const isDeleting = deletingBotPostIds.includes(post.id);

                  return (
                    <Fragment key={entry.key}>
                      {showDay && (
                        <div className="ch-day">
                          <span className="ch-day-pill">{dayLabel(stamp, now)}</span>
                        </div>
                      )}
                      <article
                        data-bot-post-id={post.id}
                        className={`ch-msg ch-msg-bot status-${post.status}${isUnread ? " unread" : ""}`}
                      >
                        <div className="ch-msg-av bot" aria-hidden>
                          <Icon name="bot" />
                        </div>
                        <div className="ch-msg-body">
                          <div className="ch-msg-head">
                            <span className="ch-msg-author" title={post.jobName}>
                              {post.jobName}
                            </span>
                            <span className="ch-bot-badge">Bot</span>
                            <time className="ch-msg-time">
                              {relTime(post.endedAt ?? post.startedAt, now)}
                              {durationText ? ` · ${durationText}` : ""}
                            </time>
                            {isUnread && <span className="unread-dot" title="Unread" aria-label="Unread" />}
                          </div>

                          <div className={`ch-bot-stripe status-${post.status}`}>
                            <div className="ch-bot-stripe-line">
                              <span className={`ch-bot-stripe-status status-${post.status}`}>
                                {isRunningLive && (
                                  <span className="state-working" aria-hidden>
                                    <span className="state-dot" />
                                  </span>
                                )}
                                <span>{statusLabel}</span>
                              </span>
                              {post.summary && (
                                <>
                                  <span className="ch-bot-stripe-sep" aria-hidden>
                                    ·
                                  </span>
                                  <span className="ch-bot-summary">{post.summary}</span>
                                </>
                              )}
                              {hasShellOutput && (
                                <button
                                  type="button"
                                  className="ch-inline-link"
                                  aria-expanded={outputOpen}
                                  onClick={() => toggleBotOutput(post.id)}
                                >
                                  {outputOpen ? "Hide output" : "Show output"}
                                </button>
                              )}
                              {threadRef && (
                                <button
                                  type="button"
                                  className="ch-inline-link"
                                  onClick={() => props.onOpenThread(threadRef)}
                                >
                                  View thread
                                </button>
                              )}
                            </div>

                            {outputOpen && (
                              <pre className="ch-bot-output">
                                {[
                                  post.command ? `$ ${post.command}` : "",
                                  post.exitCode !== undefined ? `exit ${post.exitCode}` : "",
                                  post.output ?? "",
                                ]
                                  .filter(Boolean)
                                  .join("\n")}
                              </pre>
                            )}
                          </div>
                        </div>

                        <div className="ch-msg-hover-bar">
                          <button
                            type="button"
                            className="ch-bot-dismiss"
                            title="Dismiss"
                            aria-label={`Dismiss ${post.jobName}`}
                            disabled={isDeleting}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDeleteBotPost(post);
                            }}
                          >
                            <Icon name="close" />
                          </button>
                        </div>
                      </article>
                    </Fragment>
                  );
                }

                const item = entry.item;
                const stamp = item.createdAt > 0 ? item.createdAt : item.updatedAt;
                const showDay = stamp > 0 && (lastDayAt === 0 || !sameDay(lastDayAt, stamp));
                if (stamp > 0) lastDayAt = stamp;

                const isLive = item.kind === "live";
                const state = isLive && !multi?.archived.has(item.session.name) ? liveThreadState(item.session) : "archived";
                const extraUnread = state !== "unread" && (isLive ? item.session.unread : item.conversation.unread);
                const pill = threadPillOf(item);
                const logo = threadLogoOf(isLive ? item.session : item.conversation);
                const preview = threadPreviewText(item);
                const branch = isLive ? (item.session.work?.branch ?? item.session.git?.branch) : undefined;
                const pr = isLive ? prWords(item.session.work) : undefined;
                const ov = isLive ? overlapLabel(item.session.overlaps) : undefined;
                const ovTip = isLive ? overlapTooltip(item.session.overlaps) : undefined;
                const replies = !isLive ? item.conversation.replyCount : undefined;

                const openCard = () => props.onOpenThread(threadRefOf(item));

                return (
                  <Fragment key={item.key}>
                    {showDay && (
                      <div className="ch-day">
                        <span className="ch-day-pill">{dayLabel(stamp, now)}</span>
                      </div>
                    )}
                    <div
                      role="button"
                      tabIndex={0}
                      data-thread-key={item.key}
                      className={`ch-msg ch-msg-thread clickable${extraUnread ? " unread" : ""} ${state}`}
                      onClick={(e) => {
                        // A pointer drag selects card text. Keyboard and accessibility presses still open it.
                        const selection = window.getSelection();
                        if (e.detail && selection?.toString() && selection.containsNode(e.currentTarget, true)) return;
                        openCard();
                      }}
                      onAuxClick={(e) => {
                        if (multi || e.button !== 1 || !isLive || (e.target as Element).closest("button")) return;
                        e.preventDefault();
                        popOutSession(props.link, props.dir, item.channelId, item.session, props.onNotice);
                      }}
                      onKeyDown={(e) => {
                        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                          e.preventDefault();
                          openCard();
                          return;
                        }
                        if (!multi && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
                          e.preventDefault();
                          e.stopPropagation();
                          const r = e.currentTarget.getBoundingClientRect();
                          returnFocusRef.current = e.currentTarget;
                          setCtx({ item, x: r.left + 16, y: r.bottom + 2 });
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        returnFocusRef.current = e.currentTarget;
                        if (!multi) setCtx({ item, x: e.clientX, y: e.clientY });
                      }}
                    >
                      <div className={`ch-msg-av harness-${logo}`} aria-hidden>
                        {logo !== "custom" ? <HarnessLogo harness={logo} size={16} /> : <Icon name="msg" />}
                      </div>
                      <div className="ch-msg-body">
                        <div className="ch-msg-head">
                          <p className="ch-msg-text" title={`Started ${relTime(stamp, now)}`}>{item.title}</p>
                          <DraftMark id={isLive ? sessionKey(props.link.key, item.session) : `${props.link.key}\n${props.dir}\n${item.conversation.sessionId}`} />
                          {item.pinned && (
                            <span className="ch-msg-pin" title="Pinned" aria-label="Pinned">
                              <Icon name="pin" />
                            </span>
                          )}
                          {extraUnread && <span className="unread-dot" title="Unread" aria-label="Unread" />}
                          <span className="ch-thread-meta">
                            {pill && <ThreadPill pill={pill} showLogo={false} />}
                            <time className="ch-msg-time">{relTime(item.updatedAt, now)}</time>
                          </span>
                        </div>
                        {state !== "waiting" && preview && preview !== item.title && (
                          <p className="ch-msg-subtext">{preview}</p>
                        )}

                        <div className={`ch-thread-bar ${state}`}>
                          <span className="ch-state">
                            {state === "archived" ? (
                              <Icon name="archive" />
                            ) : (
                              <span className={`ch-state-dot ${state}`} aria-hidden />
                            )}
                            {state === "archived" ? "Archived" : threadStateLabel[state]}
                          </span>
                          {state === "waiting" && preview && <span className="ch-thread-bar-detail">{preview}</span>}
                          {replies !== undefined && replies > 0 && (
                            <span>{replies} {replies === 1 ? "reply" : "replies"}</span>
                          )}
                          {isLive && branch && (
                            <span className="ch-branch" title={branchLine(item.session)}>
                              <Icon name="branch" />
                              <span>{branch}</span>
                            </span>
                          )}
                          {pr && <span>{pr}</span>}
                          {ov && (
                            <span className={"ch-overlap" + (ov === "Conflict" ? " conflict" : "")} title={ovTip}>
                              {ov}
                            </span>
                          )}
                        </div>
                      </div>

                      {/* WebKit routes accessibility presses to the first nested button, even if hidden. */}
                      {!multi && <div className="ch-msg-hover-bar">
                        <button
                          type="button"
                          className="ch-msg-act"
                          aria-pressed={item.pinned}
                          title={item.pinned ? "Unpin thread" : "Pin thread"}
                          aria-label={item.pinned ? `Unpin ${item.title}` : `Pin ${item.title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            props.onPin(item, !item.pinned);
                          }}
                        >
                          <Icon name="pin" />
                        </button>
                        {isLive && (
                          <button
                            type="button"
                            className="ch-msg-act danger"
                            title="Archive / Close thread"
                            aria-label={`Archive ${item.title}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              props.onArchive(item.session);
                            }}
                          >
                            <Icon name="archive" />
                          </button>
                        )}
                      </div>}
                    </div>
                  </Fragment>
                );
              })}

              {!query.trim() && hasLiveCoordActivity && (
                <div className="ch-coord-tail">
                  {pendingOutgoing.map((o) => (
                    <article key={o.id} className="ch-msg ch-msg-user">
                      <YouAvatar />
                      <div className="ch-msg-body">
                        <div className="ch-msg-head">
                          <span className="ch-msg-author">You</span>
                          <span className="ch-msg-time">{o.state === "failed" ? "Failed" : o.id === unconfirmedId ? "Unconfirmed" : "Sending…"}</span>
                        </div>
                        <div className={"chat-msg user pending" + (o.state === "failed" ? " failed" : "")}>
                          {o.text ? <LinkedText text={o.text} /> : o.files.map(baseName).join(", ")}
                          {(o.state === "failed" || o.id === unconfirmedId) && (
                            <div className="chat-error">
                              <span>{o.error ?? "Delivery unconfirmed. Check the conversation before sending again."}</span>
                              <span className="chat-error-actions">
                                <button type="button" onClick={() => clientRef.current?.retry(o.id)}>
                                  Send again
                                </button>
                                <button type="button" onClick={() => clientRef.current?.discard(o.id)}>
                                  Remove
                                </button>
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                    </article>
                  ))}
                  {pendingPreSocket.map((p) => (
                    <article key={p.id} className="ch-msg ch-msg-user">
                      <YouAvatar />
                      <div className="ch-msg-body">
                        <div className="ch-msg-head">
                          <span className="ch-msg-author">You</span>
                          <span className="ch-msg-time">Sending…</span>
                        </div>
                        <div className="chat-msg user pending">
                          {p.text ? <LinkedText text={p.text} /> : p.files.map(baseName).join(", ")}
                        </div>
                      </div>
                    </article>
                  ))}
                  {waking && !coordPrompt && (
                    <div className="ch-coord-sub">
                      <div className="chat-r">
                        <div className="ch-coord-waking" role="status">
                          <span className="state-working" aria-hidden>
                            <span className="state-dot" />
                          </span>
                          <span>Waking coordinator…</span>
                        </div>
                      </div>
                    </div>
                  )}
                  {chatState.draft && (
                    <article className="ch-msg ch-msg-assistant">
                      <CoordAvatar />
                      <div className="ch-msg-body">
                        <div className="ch-msg-head">
                          <span className="ch-msg-author">Coordinator</span>
                          {effectiveCoordModel && (
                            <span
                              className={
                                "harness-pill" +
                                (SWATCH_PILL_CLASS[modelSwatch(effectiveCoordModel)]
                                  ? " " + SWATCH_PILL_CLASS[modelSwatch(effectiveCoordModel)]
                                  : "")
                              }
                            >
                              {chatModelName(effectiveCoordModel)}
                            </span>
                          )}
                          <span className="ch-msg-time">Writing…</span>
                        </div>
                        <div className="chat-msg assistant draft">{chatState.draft}</div>
                      </div>
                    </article>
                  )}
                  {coordPrompt && (
                    <div className="ch-coord-sub">
                      <div className="chat-r chat-asks">
                        <span className="chat-rail chat-node">
                          <span className="ch-state-dot waiting" aria-hidden />
                        </span>
                        <PromptCard
                          key={JSON.stringify(coordPrompt)}
                          prompt={coordPrompt}
                          ready={chatState.phase === "live"}
                          active={front}
                          notice={chatState.notice}
                          onAnswer={(a) => {
                            clientRef.current?.clearNotice();
                            clientRef.current?.answer(a);
                          }}
                          onDismiss={(at) => {
                            clientRef.current?.clearNotice();
                            clientRef.current?.dismiss(at);
                          }}
                          onDeny={(at, why) => {
                            clientRef.current?.clearNotice();
                            clientRef.current?.deny(at, why);
                          }}
                        />
                      </div>
                    </div>
                  )}
                  {doing.front.length > 0 && (
                    <div className="ch-coord-sub">
                      <ChatActivity front={doing.front} now={now} />
                    </div>
                  )}
                  {queued.length > 0 && (
                    <div className="ch-coord-sub">
                      <div className="chat-r chat-queued">
                        <div>
                          <div className="chat-queued-caption">
                            <Icon name="clock" />
                            Queued, sends when this reply ends
                          </div>
                          {queued.map((q, i) => (
                            <div key={i} className="chat-msg user pending queued">
                              <LinkedText text={q} />
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
          {roomMessages?.map(m =>
            <div key={m.seq} className="mp-message">
              <strong>{m.authorName}</strong> <time>{new Date(m.createdAt).toLocaleTimeString([], {hour: "numeric", minute: "2-digit"})}</time>
              <div>{m.text}</div>
            </div>)}
          </div>
        </div>
      </LinksContext.Provider>

      {chatState.notice && (
        <div className="ch-coord-notice">
          <div className="chat-notice" role="status">
            <span>{chatState.notice}</span>
            <button
              type="button"
              className="tab-close"
              aria-label="Dismiss"
              onClick={() => clientRef.current?.clearNotice()}
            >
              <Icon name="close" />
            </button>
          </div>
        </div>
      )}

      {!props.runGate && <StartWithMenu
        controller={startWith}
        onOpenSession={(name) => props.onStarted(name, "chat")}
      />}

      {doing.back.length > 0 && (
        <div className="ch-coord-jobs">
          <ChatJobs jobs={doing.back} now={now} />
        </div>
      )}

      {props.runGate}
      <ChannelComposer
        routed={props.routed}
        paused={!!props.runGate}
        active={front && !props.hidden}
        link={props.link}
        dir={props.dir}
        channelId={props.channel.id}
        channelName={props.channel.name}
        focusTick={props.focusComposerTick}
        onComposerFocused={props.onComposerFocused}
        coordinatorEnabled={coordinatorEnabled}
        coordinatorModel={effectiveCoordModel}
        coordinatorWorking={coordWorking}
        coordinatorWaking={waking && !coordPrompt}
        workspaceThreads={props.workspaceThreads ?? props.items}
        onSendCoordinator={handleSendCoordinator}
        onCoordinatorModelChange={handleCoordinatorModelChange}
        onInterruptCoordinator={() => clientRef.current?.stop()}
        onStarted={props.onStarted}
        onOpenModels={props.onOpenModels}
        onNotice={props.onNotice}
      />

      {popover?.kind === "pins" && (
        <PinnedThreadsPopover
          channelName={props.channel.name}
          items={props.items}
          anchorRect={popover.rect}
          onOpen={(ref) => props.onOpenThread(ref)}
          onUnpin={(item) => props.onPin(item, false)}
          onClose={() => setPopover(null)}
        />
      )}

      {popover?.kind === "jobs" && schedulesSupported && (
        <ChannelJobsPopover
          channelName={props.channel.name}
          jobs={channelSchedules}
          runningIds={channelRunningIds}
          now={now}
          anchorRect={popover.rect}
          onRunNow={handleRunJobNow}
          onToggleEnabled={handleToggleJobEnabled}
          onEdit={(job) => {
            setPopover(null);
            setJobEditor({ kind: "edit", job });
          }}
          onDelete={handleDeleteJob}
          onNew={() => {
            setPopover(null);
            setJobEditor({ kind: "create" });
          }}
          onClose={() => setPopover(null)}
        />
      )}

      {jobEditor && (
        <JobEditorDialog
          key={jobEditor.kind === "edit" ? `edit:${jobEditor.job.id}` : "create"}
          channelName={props.channel.name}
          initial={jobEditor.kind === "edit" ? jobEditor.job : undefined}
          kinds={catalog?.linkId === props.link.id ? catalog.kinds : []}
          models={catalog?.linkId === props.link.id ? { groups: catalog.groups } : null}
          onSave={handleSaveJob}
          onClose={() => setJobEditor(null)}
        />
      )}

      {ctx &&
        typeof document !== "undefined" &&
        createPortal(
          <>
            <div
              className="menu-scrim"
              onClick={() => closeCtx(false)}
              onContextMenu={(e) => {
                e.preventDefault();
                closeCtx(false);
              }}
            />
            <div
              className="menu context-menu"
              role="menu"
              aria-label={ctx.item.title}
              style={{ left: ctx.x, top: ctx.y }}
              ref={(el) => {
                if (!el) return;
                el.style.left = `${Math.max(4, Math.min(ctx.x, innerWidth - el.offsetWidth - 4))}px`;
                el.style.top = `${Math.max(4, Math.min(ctx.y, innerHeight - el.offsetHeight - 4))}px`;
              }}
            >
              <button
                type="button"
                role="menuitem"
                autoFocus
                onClick={() => {
                  const target = ctx.item;
                  closeCtx(false);
                  props.onPin(target, !target.pinned);
                }}
              >
                {ctx.item.pinned ? "Unpin" : "Pin"}
              </button>

              {ctx.item.kind === "live" && (
                <SessionMenuItems link={props.link} session={ctx.item.session} close={() => closeCtx(false)}
                  rename={setRenameSession} notice={props.onNotice} />
              )}
              {otherChannels.length > 0 && (
                <>
                  <div className="menu-sep" role="separator" />
                  <div className="ch-menu-heading">Move to channel…</div>
                  {otherChannels.map((ch) => (
                    <button
                      key={ch.id}
                      type="button"
                      role="menuitem"
                      className="ch-menu-channel"
                      onClick={() => {
                        const target = ctx.item;
                        closeCtx(false);
                        props.onMoveChannel(target, ch.id);
                      }}
                    >
                      #{ch.name}
                    </button>
                  ))}
                </>
              )}

              {ctx.item.kind === "live" && (
                <>
                  <div className="menu-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const name = ctx.item.kind === "live" ? ctx.item.session.name : "";
                      closeCtx(false);
                      if (name) props.onOpenThread({ kind: "live", name }, "terminal");
                    }}
                  >
                    Open in Terminal
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const session = ctx.item.kind === "live" ? ctx.item.session : null;
                      closeCtx(false);
                      if (session) props.onArchive(session);
                    }}
                  >
                    Archive / Close
                  </button>
                </>
              )}
            </div>
          </>,
          document.body,
        )}
    </section>
  );
}
