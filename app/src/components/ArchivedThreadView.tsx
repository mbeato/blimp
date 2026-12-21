import { ConversationFind } from "./ConversationFind";
import { clearDraft, draftText, useDraft } from "./DraftMark";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { RenameSession } from "./SessionDetails";
import type { Api, Channel, Conversation, Harness, Pill, Session } from "../lib/api";
import type { ChatMessage } from "../lib/chat";
import { chatModelName, dayLabel, sameDay, turnMeta } from "../lib/chatdoc";
import { rows } from "../lib/chatrows";
import { errorText, type ServerLink } from "../lib/connection";
import { joinPath } from "../lib/files";
import { useSettings } from "../lib/settings";
import { fileDropRef, freePlainUploadName, pastedImages, pickFiles, upload, type Item } from "../lib/transfers";
import { overlapHarnessLabel } from "../lib/work";
import { AgentCard, ChangedFilesRow, ModelChangeRow, TurnFooter } from "./ChatCards";
import { Icon } from "./ChatIcons";
import { ChatMessageView, LinksContext, StepsRow, type ChatLinks } from "./ChatMessageView";
import type { PendingInitialSend } from "./ChatView";
import { PickerChevron } from "./ModelPicker";
import { ThreadPill } from "./ThreadPopovers";
import { onPickerMenuKeyDown } from "./usePickerMenu";

const MAX_FILES = 10;
const UPLOADS_SUBDIR = ".blimp/uploads";
const MAX_ARCHIVED_CACHE = 24;
const archivedMessagesCache = new Map<string, ChatMessage[]>();

function readArchivedCache(key: string): ChatMessage[] | undefined {
  const hit = archivedMessagesCache.get(key);
  if (!hit) return undefined;
  archivedMessagesCache.delete(key);
  archivedMessagesCache.set(key, hit);
  return hit;
}

function writeArchivedCache(key: string, messages: ChatMessage[]) {
  if (archivedMessagesCache.has(key)) archivedMessagesCache.delete(key);
  else if (archivedMessagesCache.size >= MAX_ARCHIVED_CACHE) {
    archivedMessagesCache.delete(archivedMessagesCache.keys().next().value!);
  }
  archivedMessagesCache.set(key, messages);
}

const DISABLED_LINKS: ChatLinks = {
  names: [],
  mark: () => "idle",
  title: (n) => n,
  open: () => {},
};

type PendingAttachment = {
  id: string;
  item: Item;
  uploadedPath?: string;
};

type DraftSnapshot = {
  text: string;
  attachments: PendingAttachment[];
};

type LoadState =
  | { key: string; status: "loading" }
  | { key: string; status: "ready"; messages: ChatMessage[] }
  | { key: string; status: "error"; error: string };

export function isResumableHarness(harness?: Harness): boolean {
  return !harness || harness === "claude" || harness === "glm" || harness === "antigravity" || harness === "codex";
}

/** Marks an unread archived thread seen once per sessionId after history loads while front-most. */
export async function markArchivedThreadSeen(opts: {
  ready: boolean;
  front: boolean;
  unread?: boolean;
  sessionId: string;
  api: Pick<Api, "seen"> | null | undefined;
  connected: boolean;
  seenSent: Set<string>;
  onSeen: () => void;
  isMounted?: () => boolean;
}): Promise<boolean> {
  if (!opts.ready || !opts.front || !opts.unread || !opts.connected || !opts.api?.seen) return false;
  if (opts.seenSent.has(opts.sessionId)) return false;
  opts.seenSent.add(opts.sessionId);
  try {
    await opts.api.seen(opts.sessionId);
    if (!opts.isMounted || opts.isMounted()) {
      opts.onSeen();
    }
    return true;
  } catch {
    opts.seenSent.delete(opts.sessionId);
    return false;
  }
}

export function conversationPill(c: Pick<Conversation, "pill" | "harness" | "model">): Pill | null {
  if (c.pill) return c.pill;
  if (c.harness) {
    return { harness: c.harness, text: c.model ? chatModelName(c.model) : overlapHarnessLabel(c.harness) };
  }
  return null;
}

/** Top-left back-to-channel pill button rendered in ThreadHeader and thread fallback shells. */
export function ThreadBackButton(props: { channelName: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className="thread-crumb-back"
      title={`Back to #${props.channelName} (⌘[)`}
      aria-label={`Back to #${props.channelName}`}
      onClick={props.onClick}
    >
      <svg
        className="thread-crumb-back-icon"
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <path d="M12.5 8H3.5M7 4.5L3.5 8 7 11.5" />
      </svg>
      <span className="ch-hash" aria-hidden>
        #
      </span>
      <span className="thread-crumb-channel">{props.channelName}</span>
    </button>
  );
}

export function ThreadHeader(props: {
  channel: Channel;
  channels: Channel[];
  title: string;
  readOnly?: boolean;
  hideChannel?: boolean;
  live?: { link: ServerLink; session: Session };
  pill: Pill | null;
  archived?: boolean;
  pinned: boolean;
  onBack: () => void;
  onPin: (pinned: boolean) => void;
  onMoveChannel: (targetChannelId: string) => void;
  moveDisabled?: string;
  onArchive?: () => void;
  viewSwitch?: ReactNode;
  workbenchControls?: ReactNode;
  serverControl?: ReactNode;
}) {
  const [renaming, setRenaming] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const moveAnchorRef = useRef<HTMLDivElement>(null);
  const moveBtnRef = useRef<HTMLButtonElement>(null);

  const otherChannels = useMemo(
    () => props.channels.filter((c) => c.id !== props.channel.id),
    [props.channels, props.channel.id],
  );

  useEffect(() => {
    setMoveOpen(false);
  }, [props.channel.id, otherChannels.length]);

  useEffect(() => {
    if (!moveOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!moveAnchorRef.current?.contains(e.target as Node)) {
        setMoveOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setMoveOpen(false);
      moveBtnRef.current?.focus();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [moveOpen]);

  return (
    <header className="thread-head">
      <div className="thread-crumb">
        {!props.hideChannel && <ThreadBackButton channelName={props.channel.name} onClick={props.onBack} />}
        {renaming && props.live && <RenameSession {...props.live} close={() => setRenaming(false)} />}
        <span className="thread-crumb-title" title={props.title} onDoubleClick={props.live ? () => setRenaming(true) : undefined}>
          {props.title}
        </span>
        {props.pill && <ThreadPill pill={props.pill} />}
        {props.archived && <span className="ch-archived-tag">Archived</span>}
        {props.serverControl}
      </div>

      <div className="thread-actions">
        {!props.readOnly && <>
        <button
          type="button"
          className={"ch-topbar-btn" + (props.pinned ? " active" : "")}
          aria-pressed={props.pinned}
          title={props.pinned ? "Unpin thread" : "Pin thread"}
          aria-label={props.pinned ? "Unpin" : "Pin"}
          onClick={() => props.onPin(!props.pinned)}
        >
          <Icon name="pin" />
          <span className="ch-btn-label">{props.pinned ? "Unpin" : "Pin"}</span>
        </button>

        {(props.moveDisabled || (props.channels.length > 1 && otherChannels.length > 0)) && (
          <div ref={moveAnchorRef} className="thread-move-anchor">
            <button
              ref={moveBtnRef}
              type="button"
              className="ch-topbar-btn"
              aria-haspopup="menu"
              aria-expanded={moveOpen}
              disabled={!!props.moveDisabled}
              title={props.moveDisabled || "Move to channel…"}
              aria-label="Move to channel"
              onClick={() => setMoveOpen((o) => !o)}
            >
              <Icon name="move" />
              <span className="ch-btn-label">Move</span>
              <PickerChevron />
            </button>
            {moveOpen && !props.moveDisabled && (
              <div className="thread-move-menu" role="menu" aria-label="Move to channel" onKeyDown={onPickerMenuKeyDown}>
                {otherChannels.map((ch) => (
                  <button
                    key={ch.id}
                    type="button"
                    role="menuitem"
                    className="ch-model-opt"
                    onClick={() => {
                      setMoveOpen(false);
                      props.onMoveChannel(ch.id);
                    }}
                  >
                    <span className="ch-hash" aria-hidden>
                      #
                    </span>
                    <span>{ch.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {props.onArchive && (
          <button
            type="button"
            className="ch-topbar-btn danger"
            title="Archive / Close thread"
            aria-label="Archive"
            onClick={props.onArchive}
          >
            <Icon name="archive" />
            <span className="ch-btn-label">Archive</span>
          </button>
        )}

        </>}
        {props.viewSwitch}
        {props.workbenchControls}
      </div>
    </header>
  );
}

export function ArchivedThreadView(props: {
  link: ServerLink;
  dir: string;
  channel: Channel;
  channels: Channel[];
  conversation: Conversation;
  pinned: boolean;
  front: boolean;
  onBack: () => void;
  onResumed: (sessionName: string, pending: PendingInitialSend) => void;
  onPin: (pinned: boolean) => void;
  onMoveChannel: (targetChannelId: string) => void;
  onStartFollowUp: () => void;
  onSeen: () => void;
  onOpenPath?: (path: string) => void;
  onNotice: (msg: string) => void;
  workbenchControls?: ReactNode;
  serverControl?: ReactNode;
}) {
  const { terminalFontSize } = useSettings();
  const fetchKey = `${props.link.id}\n${props.dir}\n${props.conversation.sessionId}`;
  const cacheKey = `${fetchKey}\n${props.conversation.updatedAt}`;
  const threadKey = `${props.link.key}\n${props.dir}\n${props.conversation.sessionId}`;

  const [loadState, setLoadState] = useState<LoadState>(() => {
    const cached = readArchivedCache(cacheKey);
    return cached ? { key: fetchKey, status: "ready", messages: cached } : { key: fetchKey, status: "loading" };
  });
  const [retryTick, setRetryTick] = useState(0);

  const [text, setText] = useState(() => draftText(threadKey));
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  useDraft(threadKey, text, attachments.length > 0);
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const fetchReqRef = useRef(0);
  const fetchKeyRef = useRef(fetchKey);
  fetchKeyRef.current = fetchKey;
  const loadedSuccessRef = useRef<{ key: string; retry: number } | null>(null);

  const threadKeyRef = useRef(threadKey);
  threadKeyRef.current = threadKey;
  const submitReqRef = useRef(0);
  const submittingRef = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const draftsRef = useRef(new Map<string, DraftSnapshot>());
  const prevThreadKeyRef = useRef(threadKey);
  const attachmentSeqRef = useRef(0);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrolledKeyRef = useRef<string | null>(null);

  const linkRef = useRef(props.link);
  linkRef.current = props.link;
  const links = useMemo(() => ({
    ...DISABLED_LINKS,
    images: { api: props.link.api, dir: props.dir },
  }), [props.link.api, props.dir]);
  const dirRef = useRef(props.dir);
  dirRef.current = props.dir;
  const sessionIdRef = useRef(props.conversation.sessionId);
  sessionIdRef.current = props.conversation.sessionId;
  const onOpenPathRef = useRef(props.onOpenPath);
  onOpenPathRef.current = props.onOpenPath;
  const onSeenRef = useRef(props.onSeen);
  onSeenRef.current = props.onSeen;
  const seenSentRef = useRef(new Set<string>());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Preserve drafts across archived-thread switches and invalidate in-flight submits.
  useEffect(() => {
    const prevKey = prevThreadKeyRef.current;
    if (prevKey !== threadKey) {
      if (textRef.current || attachmentsRef.current.length > 0) {
        draftsRef.current.set(prevKey, { text: textRef.current, attachments: attachmentsRef.current });
      } else {
        draftsRef.current.delete(prevKey);
      }
      prevThreadKeyRef.current = threadKey;

      submitReqRef.current += 1;
      submittingRef.current = false;
      setSubmitting(false);
      setError(null);

      const saved = draftsRef.current.get(threadKey);
      const nextText = saved?.text ?? draftText(threadKey);
      const nextAtts = saved?.attachments ?? [];
      textRef.current = nextText;
      attachmentsRef.current = nextAtts;
      setText(nextText);
      setAttachments(nextAtts);
    }
  }, [threadKey]);

  // Fetch past messages cleanly without flashing empty chat.
  const connected = props.link.status === "connected" && !!props.link.api;
  useEffect(() => {
    if (retryTick === 0) {
      const cached = readArchivedCache(cacheKey);
      if (cached) {
        loadedSuccessRef.current = { key: cacheKey, retry: retryTick };
        setLoadState({ key: fetchKey, status: "ready", messages: cached });
        return;
      }
    }

    const api = props.link.api;
    if (!connected || !api) {
      if (loadedSuccessRef.current?.key !== cacheKey) {
        setLoadState(
          props.link.status === "offline"
            ? { key: fetchKey, status: "error", error: "Not connected to server." }
            : { key: fetchKey, status: "loading" },
        );
      }
      return;
    }

    if (loadedSuccessRef.current?.key === cacheKey && loadedSuccessRef.current.retry === retryTick) {
      return;
    }

    let cancelled = false;
    const reqId = ++fetchReqRef.current;
    setLoadState({ key: fetchKey, status: "loading" });

    void api.pastMessages(props.dir, props.conversation.sessionId).then(
      (messages) => {
        if (cancelled || !mountedRef.current || fetchReqRef.current !== reqId || fetchKeyRef.current !== fetchKey) {
          return;
        }
        writeArchivedCache(cacheKey, messages);
        loadedSuccessRef.current = { key: cacheKey, retry: retryTick };
        setLoadState({ key: fetchKey, status: "ready", messages });
      },
      (e) => {
        if (cancelled || !mountedRef.current || fetchReqRef.current !== reqId || fetchKeyRef.current !== fetchKey) {
          return;
        }
        loadedSuccessRef.current = null;
        setLoadState({ key: fetchKey, status: "error", error: errorText(e) });
      },
    );

    return () => {
      cancelled = true;
    };
  }, [fetchKey, cacheKey, connected, props.link.api, props.link.status, props.dir, props.conversation.sessionId, retryTick]);

  const effectiveState: LoadState =
    loadState.key === fetchKey && (loadState.status !== "loading" || props.link.status !== "offline")
      ? loadState
      : props.link.status === "offline"
        ? { key: fetchKey, status: "error", error: "Not connected to server." }
        : { key: fetchKey, status: "loading" };

  useEffect(() => {
    void markArchivedThreadSeen({
      ready: effectiveState.status === "ready",
      front: props.front,
      unread: props.conversation.unread,
      sessionId: props.conversation.sessionId,
      api: props.link.api,
      connected,
      seenSent: seenSentRef.current,
      onSeen: () => onSeenRef.current(),
      isMounted: () => mountedRef.current,
    });
  }, [effectiveState.status, props.front, props.conversation.unread, props.conversation.sessionId, connected, props.link.api]);

  const messages = effectiveState.status === "ready" ? effectiveState.messages : [];
  const list = useMemo(() => rows(messages), [messages]);
  const meta = useMemo(() => turnMeta(messages, list, false), [messages, list]);

  useLayoutEffect(() => {
    if (effectiveState.status !== "ready") return;
    if (scrolledKeyRef.current === fetchKey) return;
    scrolledKeyRef.current = fetchKey;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [effectiveState.status, fetchKey, list.length]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, [text]);

  const openVisual = useCallback(
    (id: string, title: string) =>
      linkRef.current.openVisual({
        id,
        title,
        session: sessionIdRef.current,
        dir: dirRef.current,
        source: id,
        at: Date.now(),
      }),
    [],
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

  const addAttachments = (items: Item[]) => {
    if (!items.length || submittingRef.current) return;
    const prev = attachmentsRef.current;
    const room = MAX_FILES - prev.length;
    if (items.length > room) {
      setError("At most 10 files on one message.");
    }
    const take = items.slice(0, Math.max(0, room));
    if (!take.length) return;
    const next = [
      ...prev,
      ...take.map((item) => ({
        id: `att-${++attachmentSeqRef.current}`,
        item,
      })),
    ];
    attachmentsRef.current = next;
    setAttachments(next);
  };

  const removeAttachment = (id: string) => {
    if (submittingRef.current) return;
    const next = attachmentsRef.current.filter((a) => a.id !== id);
    attachmentsRef.current = next;
    setAttachments(next);
  };

  const handleAttachClick = async () => {
    if (submittingRef.current) return;
    const reqThread = threadKey;
    const picked = await pickFiles();
    if (!mountedRef.current || threadKeyRef.current !== reqThread) return;
    addAttachments(picked);
    textareaRef.current?.focus();
  };

  const handlePaste = (e: ReactClipboardEvent<HTMLDivElement>) => {
    const imgs = pastedImages([...e.clipboardData.files], e.clipboardData.types.includes("text/plain"));
    if (!imgs.length) return;
    e.preventDefault();
    addAttachments(imgs);
  };

  const handleDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDragOver(false);
    }
  };

  const receiveDrop = (items: Item[]) => {
    addAttachments(items);
    textareaRef.current?.focus();
  };

  const handleDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    setDragOver(false);
    const dropped = [...(e.dataTransfer?.files ?? [])];
    if (!dropped.length) return;
    e.preventDefault();
    receiveDrop(dropped.map((file) => ({ name: file.name, file })));
  };

  const submit = async () => {
    if (submittingRef.current) return;
    const rawText = textRef.current;
    const currentAttachments = attachmentsRef.current;
    if (!rawText.trim() && currentAttachments.length === 0) return;

    const api = props.link.api;
    if (!api || props.link.status !== "connected") {
      setError("Not connected to server.");
      return;
    }

    const reqThread = threadKey;
    const reqDir = props.dir;
    const reqSessionId = props.conversation.sessionId;
    const reqChannelId = props.channel.id;
    const reqUploadBase = props.link.home || props.dir;
    const reqId = ++submitReqRef.current;
    const isStale = () => !mountedRef.current || threadKeyRef.current !== reqThread || submitReqRef.current !== reqId;

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    try {
      const uploadedFiles: string[] = [];
      if (currentAttachments.length > 0) {
        const blimpDir = joinPath(reqUploadBase, ".blimp");
        const uploadsDir = joinPath(reqUploadBase, UPLOADS_SUBDIR);
        await api.fsMkdir(blimpDir).catch(() => {});
        if (isStale()) return;
        await api.fsMkdir(uploadsDir).catch(() => {});
        if (isStale()) return;
        const listed = await api.fsList(uploadsDir).catch(() => ({ entries: [] }));
        if (isStale()) return;
        const taken = new Set(listed.entries.map((e) => e.name));

        for (const att of currentAttachments) {
          if (isStale()) return;
          if (att.uploadedPath) {
            uploadedFiles.push(att.uploadedPath);
            continue;
          }
          const as = freePlainUploadName(att.item.name, taken);
          taken.add(as);
          const uploadedPath = await upload(props.link, uploadsDir, att.item, "new", as);
          if (isStale()) return;
          if (!uploadedPath) {
            setError(`Couldn't upload ${att.item.name}.`);
            return;
          }
          const nextAtts = attachmentsRef.current.map((p) => (p.id === att.id ? { ...p, uploadedPath } : p));
          attachmentsRef.current = nextAtts;
          setAttachments(nextAtts);
          uploadedFiles.push(uploadedPath);
        }
      }

      if (isStale()) return;
      const res = await api.createSession({
        dir: reqDir,
        resume: reqSessionId,
        channelId: reqChannelId,
      });
      if (isStale()) return;

      clearDraft(reqThread);
      draftsRef.current.delete(reqThread);
      textRef.current = "";
      attachmentsRef.current = [];
      setText("");
      setAttachments([]);
      setError(null);
      props.onResumed(res.name, {
        id: crypto.randomUUID(),
        text: rawText.trim(),
        files: uploadedFiles,
      });
    } catch (e) {
      if (isStale()) return;
      setError(errorText(e));
    } finally {
      if (mountedRef.current && threadKeyRef.current === reqThread && submitReqRef.current === reqId) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void submit();
  };

  const pill = conversationPill(props.conversation);
  const resumable = isResumableHarness(props.conversation.harness);
  const canSubmit = !submitting && (!!text.trim() || attachments.length > 0);
  const today = Date.now();
  let lastAt = 0;

  return (
    <section className="thread-shell" aria-label={props.conversation.title}>
      <ThreadHeader
        channel={props.channel}
        channels={props.channels}
        title={props.conversation.title}
        pill={pill}
        archived
        pinned={props.pinned}
        onBack={props.onBack}
        onPin={props.onPin}
        onMoveChannel={props.onMoveChannel}
        workbenchControls={props.workbenchControls}
        serverControl={props.serverControl}
      />

      <div className="chat archived-chat" style={{ fontSize: terminalFontSize + 1 }}>
        {effectiveState.status === "loading" ? (
          <div className="archived-skeleton" aria-label="Loading conversation history">
            <div className="archived-skeleton-line" style={{ width: "68%" }} />
            <div className="archived-skeleton-line" style={{ width: "86%" }} />
            <div className="archived-skeleton-line" style={{ width: "52%" }} />
          </div>
        ) : effectiveState.status === "error" ? (
          <div className="archived-error" role="alert">
            <span>Couldn&apos;t load conversation: {effectiveState.error}</span>
            <button
              type="button"
              className="ch-topbar-btn"
              onClick={() => {
                loadedSuccessRef.current = null;
                setRetryTick((n) => n + 1);
              }}
            >
              Retry
            </button>
          </div>
        ) : (
          <LinksContext value={links}>
            {props.front && <ConversationFind list={listRef} messages={messages} />}
            <div className="chat-scroll">
              <div className="chat-list" ref={listRef}>
                <div className="chat-items">
                  {list.length === 0 ? (
                    <div className="chat-r">
                      <div className="chat-status">No messages recorded in this thread.</div>
                    </div>
                  ) : (
                    list.map((r) => {
                      const id = r.kind === "steps" ? r.id : r.m.id;
                      const at = r.kind === "steps" ? r.tools[0].at : r.m.at;
                      const day = at > 0 && (!lastAt || !sameDay(lastAt, at));
                      if (at > 0) lastAt = at;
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
                          {r.kind === "steps" ? (
                            <StepsRow tools={r.tools} onOpenPath={openPath} />
                          ) : r.kind === "agent" ? (
                            <AgentCard m={r.m} />
                          ) : (
                            <ChatMessageView m={r.m} onOpenVisual={openVisual} onOpenPath={openPath} />
                          )}
                          {end && end.files.length > 0 && <ChangedFilesRow files={end.files} onOpenPath={openPath} />}
                          {end && end.footer && <TurnFooter footer={end.footer} />}
                        </Fragment>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          </LinksContext>
        )}
      </div>

      {resumable ? (
        <div className="ch-composer" onPaste={handlePaste} ref={fileDropRef(receiveDrop)}>
          {error && (
            <div className="ch-composer-error" role="alert">
              <span className="ch-composer-error-msg">{error}</span>
              <button type="button" className="tab-close" aria-label="Dismiss error" onClick={() => setError(null)}>
                <Icon name="close" />
              </button>
            </div>
          )}

          <div
            className={"ch-composer-box" + (dragOver ? " drag-over" : "")}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            {attachments.length > 0 && (
              <div className="ch-composer-files">
                {attachments.map((att) => (
                  <span key={att.id} className="ch-composer-file" title={att.item.name}>
                    <span>{att.item.name}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${att.item.name}`}
                      disabled={submitting}
                      onClick={() => removeAttachment(att.id)}
                    >
                      <Icon name="close" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <textarea
              ref={textareaRef}
              className="ch-composer-textarea"
              aria-label={`Reply to ${props.conversation.title}`}
              placeholder="Reply to resume this thread…"
              rows={1}
              readOnly={submitting}
              value={text}
              onChange={(e) => {
                if (submittingRef.current) return;
                setText(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={handleKeyDown}
            />

            <div className="ch-composer-foot">
              <button
                type="button"
                className="ch-composer-attach"
                aria-label="Attach files"
                title="Attach files"
                disabled={submitting}
                onClick={() => void handleAttachClick()}
              >
                <Icon name="clip" />
              </button>

              <span className="ch-composer-hint">
                {submitting ? "Resuming thread…" : "Enter to send · Shift+Enter for a new line"}
              </span>

              <button
                type="button"
                className="ch-composer-send"
                aria-label="Send"
                title="Reply and resume thread (Enter)"
                disabled={!canSubmit}
                onClick={() => void submit()}
              >
                <Icon name="up" />
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="archived-bar">
          <span>This session can&apos;t be resumed directly.</span>
          <button type="button" className="ch-topbar-btn" onClick={props.onStartFollowUp}>
            Start follow-up thread
          </button>
        </div>
      )}
    </section>
  );
}
