import { ModelAdvice } from "./ModelAdvice";
import { useContext } from "react";
import { MultiplayerContext, draftExecution, peopleItems, recipients } from "../lib/multiplayer";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { checkFolder, folderOf } from "../lib/runOn";
import { channelKey, readLocal, writeLocal } from "../lib/sessionLocal";
import { clearDraft, draftText, onDraftCleared, useDraft } from "./DraftMark";
import { ApiError, type Api, type Harness, type Kind, type Session, type SwitchModelGroup } from "../lib/api";
import { buildModelMentions, parseChannelMention, type ChannelThreadItem, type ModelMention } from "../lib/channels";
import { chatModelName } from "../lib/chatdoc";
import { insertMention, mentionAt } from "../lib/chatrules";
import { errorText, type ServerLink } from "../lib/connection";
import { joinPath } from "../lib/files";
import { fuzzyFilter } from "../lib/fuzzy";
import { fileDropRef, freePlainUploadName, pastedImages, pickFiles, upload, type Item } from "../lib/transfers";
import { Icon } from "./ChatIcons";
import { ComposerInput, type ComposerInputHandle, type ComposerSessionRef } from "./ComposerInput";
import { HarnessLogo } from "./HarnessLogo";
import { PickerChevron } from "./ModelPicker";
import { StateMark } from "./StateMark";
import { onPickerMenuKeyDown } from "./usePickerMenu";

export const DEFAULT_CHANNEL_MODEL_KEY = "blimp.defaultChannelModel";
const MAX_FILES = 10;
const UPLOADS_SUBDIR = ".blimp/uploads";
const TAKES_MODEL_KINDS = new Set(["claude", "antigravity", "codex"]);

export type CoordinatorModelOption = {
  id: string | null;
  label: string;
  harness: "antigravity" | "claude";
};

export const COORDINATOR_MODELS: CoordinatorModelOption[] = [
  { id: null, label: "Neon (Low)", harness: "antigravity" },
  { id: "gemini-4-neon-medium", label: "Neon (Medium)", harness: "antigravity" },
  { id: "gemini-4-neon-high", label: "Neon (High)", harness: "antigravity" },
  { id: "gemini-4-carbon-low", label: "Carbon (Low)", harness: "antigravity" },
  { id: "haiku", label: "Haiku", harness: "claude" },
  { id: "sonnet", label: "Sonnet", harness: "claude" },
  { id: "fable", label: "Fable", harness: "claude" },
  { id: "opus", label: "Opus", harness: "claude" },
  { id: "claude-opus-5-6", label: "Opus 5.6", harness: "claude" },
  { id: "claude-sonnet-5-6", label: "Sonnet 5.6", harness: "claude" },
];

export type SessionRefItem = {
  kind: "live" | "archived";
  key: string;
  title: string;
  sub?: string;
  insert: string;
  harness?: Harness;
  session?: Session;
};

export type ChannelSubmitRoute =
  | { action: "noop" }
  | { action: "error"; message: string; showModels: boolean }
  | { action: "coordinator"; text: string }
  | { action: "thread"; kind: string; model?: string; prompt: string; initialView: "chat" | "terminal" };

export type DefaultChannelModel = {
  kind: string;
  model?: string;
  label: string;
  harness: Harness;
};

export type SelectableDefaultModel = DefaultChannelModel & {
  available: boolean;
  note?: string;
};

export type PendingAttachment = {
  id: string;
  item: Item;
  uploadedPath?: string;
};

export function channelMentions(groups: SwitchModelGroup[], kinds: Kind[], shared = false) {
  const items = buildModelMentions(groups, kinds);
  if (!shared) return items;
  const models = items.filter(m => TAKES_MODEL_KINDS.has(m.kind));
  const astra = models.find(m => m.kind === "codex" && m.model?.endsWith("-astra"));
  if (astra && !models.some(m => m.alias === "astra")) models.push({ ...astra, alias: "astra" });
  return models;
}

/** Refreshes the server model/kind catalog before mention parsing when retrying a model error or loading initially. */
export async function resolveSubmitCatalog(opts: {
  rawText: string;
  linkId: number;
  needsCatalogRefresh: boolean;
  shared?: boolean;
  currentCatalog: CatalogSnapshot | null;
  inFlightLinkId: number | null;
  mentions: ModelMention[];
  selectedDefault: DefaultChannelModel;
  storedDefault: DefaultChannelModel | null;
  loadCatalog: (force: boolean) => Promise<CatalogSnapshot | null>;
  isStale: () => boolean;
}): Promise<{ stale: boolean; mentions: ModelMention[]; defaultModel: DefaultChannelModel }> {
  const hasLeadingAt = opts.rawText.trimStart().startsWith("@");
  const shouldAwait =
    opts.needsCatalogRefresh ||
    (hasLeadingAt && (opts.currentCatalog?.linkId !== opts.linkId || opts.inFlightLinkId === opts.linkId));
  if (!shouldAwait) {
    return { stale: false, mentions: opts.mentions, defaultModel: opts.selectedDefault };
  }
  const loaded = await opts.loadCatalog(opts.needsCatalogRefresh);
  if (opts.isStale()) {
    return { stale: true, mentions: opts.mentions, defaultModel: opts.selectedDefault };
  }
  if (!loaded) {
    return { stale: false, mentions: opts.mentions, defaultModel: opts.selectedDefault };
  }
  return {
    stale: false,
    mentions: channelMentions(loaded.groups, loaded.kinds, opts.shared),
    defaultModel: resolveDefaultModel(opts.storedDefault, buildDefaultModelOptions(loaded.groups, loaded.kinds)),
  };
}

/** Uploads composer attachments to `<home || dir>/.blimp/uploads` with space-free names and returns `@<path>` refs. */
export async function uploadComposerAttachments(opts: {
  link: ServerLink;
  api: Pick<Api, "fsMkdir" | "fsList">;
  dir: string;
  attachments: PendingAttachment[];
  isStale: () => boolean;
  onUploaded: (id: string, uploadedPath: string) => void;
  uploadFile?: typeof upload;
}): Promise<{ stale: boolean; fileRefs: string[]; failedName?: string }> {
  const fileRefs: string[] = [];
  if (opts.attachments.length === 0) return { stale: false, fileRefs };

  const uploadBase = opts.link.home || opts.dir;
  const blimpDir = joinPath(uploadBase, ".blimp");
  const uploadsDir = joinPath(uploadBase, UPLOADS_SUBDIR);
  await opts.api.fsMkdir(blimpDir).catch(() => {});
  if (opts.isStale()) return { stale: true, fileRefs };
  await opts.api.fsMkdir(uploadsDir).catch(() => {});
  if (opts.isStale()) return { stale: true, fileRefs };
  const listed = await opts.api.fsList(uploadsDir).catch(() => ({ entries: [] }));
  if (opts.isStale()) return { stale: true, fileRefs };
  const taken = new Set(listed.entries.map((e) => e.name));
  const doUpload = opts.uploadFile ?? upload;

  for (const att of opts.attachments) {
    if (opts.isStale()) return { stale: true, fileRefs };
    if (att.uploadedPath) {
      fileRefs.push(`@${att.uploadedPath}`);
      continue;
    }
    const as = freePlainUploadName(att.item.name, taken);
    taken.add(as);
    const uploadedPath = await doUpload(opts.link, uploadsDir, att.item, "new", as);
    if (opts.isStale()) return { stale: true, fileRefs };
    if (!uploadedPath) {
      return { stale: false, fileRefs, failedName: att.item.name };
    }
    opts.onUploaded(att.id, uploadedPath);
    fileRefs.push(`@${uploadedPath}`);
  }
  return { stale: false, fileRefs };
}

type DraftSnapshot = {
  text: string;
  attachments: PendingAttachment[];
};

type ComposerError = {
  message: string;
  showModels: boolean;
};

const isKindAvailable = (k: Kind) => k.available && !(k.id === "codex" && k.note === "not signed in");

function harnessForKindId(id: string): Harness {
  if (id === "claude") return "claude";
  if (id === "claude-glm") return "glm";
  if (id === "antigravity") return "antigravity";
  if (id === "codex") return "codex";
  if (id === "shell") return "shell";
  return "custom";
}

export type CatalogSnapshot = {
  linkId: number;
  groups: SwitchModelGroup[];
  kinds: Kind[];
};

export async function fetchServerCatalog(
  api: Pick<Api, "models" | "kinds">,
  linkId: number,
  existing: CatalogSnapshot | null,
): Promise<CatalogSnapshot | null> {
  try {
    const [modelsRes, kinds] = await Promise.all([
      api.models().catch((e) => {
        if (e instanceof ApiError && e.status === 404) return { groups: [] as SwitchModelGroup[] };
        throw e;
      }),
      api.kinds(),
    ]);
    return {
      linkId,
      groups: Array.isArray(modelsRes?.groups) ? modelsRes.groups : [],
      kinds: Array.isArray(kinds) ? kinds : [],
    };
  } catch {
    return existing?.linkId === linkId ? existing : null;
  }
}

export function isModelAvailabilityError(message: string): boolean {
  return /(?:key|sign[- ]?in|signed in|installed|available)/i.test(message);
}

export function readStoredDefaultModel(): DefaultChannelModel | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(DEFAULT_CHANNEL_MODEL_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object") return null;
    const r = v as Record<string, unknown>;
    if (typeof r.kind !== "string" || !r.kind || typeof r.label !== "string" || !r.label || typeof r.harness !== "string") {
      return null;
    }
    return {
      kind: r.kind,
      ...(typeof r.model === "string" && r.model ? { model: r.model } : {}),
      label: r.label,
      harness: r.harness as Harness,
    };
  } catch {
    return null;
  }
}

export function writeStoredDefaultModel(model: DefaultChannelModel) {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(DEFAULT_CHANNEL_MODEL_KEY, JSON.stringify(model));
  } catch {}
}

export function buildDefaultModelOptions(groups: SwitchModelGroup[], kinds: Kind[]): SelectableDefaultModel[] {
  const out: SelectableDefaultModel[] = [];
  const seen = new Set<string>();
  const kindById = new Map(kinds.map((k) => [k.id, k]));

  for (const g of groups) {
    for (const opt of g.options) {
      const k = kindById.get(opt.kind);
      const available = k ? isKindAvailable(k) : true;
      const model = TAKES_MODEL_KINDS.has(opt.kind) ? opt.model : undefined;
      const dedupeKey = `${opt.kind}:${model ?? ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        kind: opt.kind,
        ...(model !== undefined && { model }),
        label: opt.label,
        harness: g.harness,
        available,
        note: k?.note,
      });
    }
  }

  for (const k of kinds) {
    if (k.id === "codex-login" || k.id === "kinds.json" || k.id === "shell") continue;
    if (out.some((o) => o.kind === k.id)) continue;
    out.push({
      kind: k.id,
      label: k.label,
      harness: harnessForKindId(k.id),
      available: isKindAvailable(k),
      note: k.note,
    });
  }

  return out;
}

export function resolveDefaultModel(
  stored: DefaultChannelModel | null,
  options: SelectableDefaultModel[],
): DefaultChannelModel {
  if (options.length === 0) {
    return stored ?? { kind: "claude", label: "Claude", harness: "claude" };
  }
  if (stored) {
    const exact = options.find((o) => o.kind === stored.kind && (o.model ?? undefined) === (stored.model ?? undefined));
    if (exact && exact.available) {
      return {
        kind: exact.kind,
        ...(exact.model !== undefined && { model: exact.model }),
        label: exact.label,
        harness: exact.harness,
      };
    }
    if (!exact) {
      const byKind = options.find((o) => o.kind === stored.kind && o.available && o.model === undefined);
      if (byKind) {
        return { kind: byKind.kind, label: byKind.label, harness: byKind.harness };
      }
    }
  }
  const picked =
    options.find((o) => o.available && o.harness === "claude") ??
    options.find((o) => o.available) ??
    options[0];
  return {
    kind: picked.kind,
    ...(picked.model !== undefined && { model: picked.model }),
    label: picked.label,
    harness: picked.harness,
  };
}

export function leadingMentionToken(text: string, caret: number): { query: string; tokenEnd: number } | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const m = /^@([A-Za-z0-9._-]*)$/.exec(before);
  if (!m) return null;
  const rest = /^[A-Za-z0-9._-]*/.exec(text.slice(safeCaret));
  return {
    query: m[1],
    tokenEnd: safeCaret + (rest ? rest[0].length : 0),
  };
}

export function applyLeadingMention(text: string, tokenEnd: number, alias: string): { text: string; caret: number } {
  const after = text.slice(tokenEnd);
  const prefix = `@${alias}`;
  const sep = after.startsWith(" ") ? "" : " ";
  return {
    text: `${prefix}${sep}${after}`,
    caret: prefix.length + 1,
  };
}

export function filterLeadingMentions(mentions: ModelMention[], query: string): ModelMention[] {
  const q = query.trim().toLowerCase();
  const candidates = q
    ? [
        // Keep @cl → @claude ahead of versioned IDs like @claude-opus-5-6.
        ...mentions.filter((m) => m.alias.startsWith(q) && m.alias === m.kind),
        ...mentions.filter((m) => m.alias.startsWith(q) && m.alias !== m.kind),
        ...mentions.filter((m) => !m.alias.startsWith(q) && (m.alias.includes(q) || m.label.toLowerCase().includes(q))),
      ]
    : mentions;

  const out: ModelMention[] = [];
  const seenTargets = new Set<string>();
  for (const m of candidates) {
    const key = `${m.kind}:${m.model ?? ""}:${m.label}`;
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    out.push(m);
  }
  return out;
}

/** Resolves a channel coordinator model override (or default null) to its chip option, display label, and harness. */
export function resolveCoordinatorModel(
  model?: string,
): { id: string | null; label: string; activeId: string | null; harness: "antigravity" | "claude" } {
  const trimmed = model?.trim();
  const norm = trimmed?.toLowerCase();
  if (!norm || norm === "gemini-4-neon-low") {
    return { id: null, label: "Neon (Low)", activeId: null, harness: "antigravity" };
  }
  const exact = COORDINATOR_MODELS.find((m) => m.id === norm);
  if (exact) return { id: exact.id, label: exact.label, activeId: exact.id, harness: exact.harness };
  const harness = /^(?:claude[-_]|(?:fable|opus|sonnet|haiku)(?:\[1m\])?$)/i.test(norm) ? "claude" : "antigravity";
  return { id: trimmed!, label: chatModelName(trimmed!), activeId: trimmed!, harness };
}

/** Filters and ranks workspace threads for `^session` autocomplete: excludes coordinators, puts active first. */
export function buildSessionRefItems(query: string, threads: ChannelThreadItem[], limit = 12): SessionRefItem[] {
  if (limit <= 0 || threads.length === 0) return [];
  const seenKeys = new Set<string>();
  const liveIds = new Set<string>();
  const liveThreads: Extract<ChannelThreadItem, { kind: "live" }>[] = [];
  const archivedCandidates: Extract<ChannelThreadItem, { kind: "archived" }>[] = [];

  for (const item of threads) {
    if (seenKeys.has(item.key)) continue;
    seenKeys.add(item.key);
    if (item.kind === "live") {
      const s = item.session;
      if (!s.name || s.coordinator || s.assistant) continue;
      if (s.sessionId) liveIds.add(s.sessionId);
      for (const seg of s.segmentIds ?? []) liveIds.add(seg);
      liveThreads.push(item);
    } else if (item.conversation.sessionId) {
      archivedCandidates.push(item);
    }
  }

  const archivedThreads = archivedCandidates.filter((item) => !liveIds.has(item.conversation.sessionId));
  const byRecent = (a: ChannelThreadItem, b: ChannelThreadItem) =>
    b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.key.localeCompare(b.key);
  liveThreads.sort(byRecent);
  archivedThreads.sort(byRecent);

  const trimmed = query.trim();
  const liveMatched = trimmed
    ? fuzzyFilter(liveThreads, trimmed, (t) => `${t.title} ${t.session.name} ${t.session.sessionId ?? ""}`, limit)
    : liveThreads.slice(0, limit);

  const remaining = Math.max(0, limit - liveMatched.length);
  const archivedMatched =
    remaining > 0
      ? trimmed
        ? fuzzyFilter(archivedThreads, trimmed, (t) => `${t.title} ${t.conversation.sessionId}`, remaining)
        : archivedThreads.slice(0, remaining)
      : [];

  return [
    ...liveMatched.map((item): SessionRefItem => {
      const s = item.session;
      const title = item.title || s.name;
      const harness = s.harness ?? s.pill?.harness;
      return {
        kind: "live",
        key: item.key,
        title,
        sub: title !== s.name ? s.name : undefined,
        insert: `^${s.name}`,
        ...(harness ? { harness } : {}),
        session: s,
      };
    }),
    ...archivedMatched.map((item): SessionRefItem => {
      const id = item.conversation.sessionId;
      const title = item.title || id;
      const shortId = id.length > 12 ? id.slice(0, 8) : id;
      return {
        kind: "archived",
        key: item.key,
        title,
        sub: title !== shortId ? shortId : undefined,
        insert: `^${id}`,
        harness: item.conversation.harness ?? "claude",
      };
    }),
  ];
}

/** Routes a channel composer submission to coordinator chat or thread creation based on leading `@model` and coordinator support. */
export function resolveChannelSubmitRoute(opts: {
  rawText: string;
  mentions: ModelMention[];
  defaultModel: DefaultChannelModel;
  coordinatorEnabled: boolean;
  hasAttachments: boolean;
}): ChannelSubmitRoute {
  const parsed = parseChannelMention(opts.rawText, opts.mentions);
  if (parsed.matched && !parsed.available) {
    return { action: "error", message: parsed.unavailableNote, showModels: true };
  }
  if (parsed.matched && parsed.available) {
    if (parsed.kind !== "shell" && !parsed.prompt && !opts.hasAttachments) {
      return { action: "error", message: `Type a message after @${parsed.alias}.`, showModels: false };
    }
    if (parsed.kind === "shell" && opts.hasAttachments) {
      return { action: "error", message: "Shell threads can't take file attachments.", showModels: false };
    }
    return {
      action: "thread",
      kind: parsed.kind,
      ...(parsed.model ? { model: parsed.model } : {}),
      prompt: parsed.prompt,
      initialView: parsed.kind === "shell" ? "terminal" : "chat",
    };
  }
  if (!parsed.prompt && !opts.hasAttachments) {
    return { action: "noop" };
  }
  if (opts.coordinatorEnabled) {
    return { action: "coordinator", text: parsed.prompt };
  }
  return {
    action: "thread",
    kind: opts.defaultModel.kind,
    ...(opts.defaultModel.model ? { model: opts.defaultModel.model } : {}),
    prompt: parsed.prompt,
    initialView: opts.defaultModel.kind === "shell" ? "terminal" : "chat",
  };
}

export function shouldFocusComposer(focusTick: number | undefined, prevFocusTick: number): boolean {
  return focusTick !== undefined && focusTick > 0 && focusTick !== prevFocusTick;
}

// The shared composer can unmount and reopen before the machine acknowledges a launch.
const startingProjects = new Set<string>();

export function ChannelComposer(props: {
  link: ServerLink;
  dir: string;
  routed?: boolean;
  paused?: boolean;
  active?: boolean;
  channelId: string;
  channelName: string;
  focusTick?: number;
  onComposerFocused?: () => void;
  coordinatorEnabled?: boolean;
  coordinatorModel?: string;
  coordinatorWorking?: boolean;
  coordinatorWaking?: boolean;
  workspaceThreads?: ChannelThreadItem[];
  onSendCoordinator?: (text: string, files: string[]) => Promise<void> | void;
  onCoordinatorModelChange?: (model: string | null) => Promise<void> | void;
  onInterruptCoordinator?: () => void;
  onStarted: (sessionName: string, initialView: "chat" | "terminal") => void;
  onOpenModels: () => void;
  onNotice: (msg: string) => void;
}) {
  const multi = useContext(MultiplayerContext);
  const [modelRef, setModelRef] = useState<string>();
  // The collaboration link already identifies the account and workspace.
  // Losing a machine must not change which discussion draft is open.
  const contextKey = channelKey(props.link.key, multi ? "" : props.dir, props.channelId);
  const [text, setText] = useState(() => draftText(contextKey));
  const [caretPos, setCaretPos] = useState(0);
  const [attachments, setAttachments] = useState<PendingAttachment[]>(() => multi?.attachments?.get(contextKey) ?? []);
  const draftTarget = "blimp.draftTarget." + contextKey;
  const original = multi && readLocal(draftTarget);
  useDraft(contextKey, text, attachments.length > 0);
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<ComposerError | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [storedDefault, setStoredDefault] = useState<DefaultChannelModel | null>(() => readStoredDefaultModel());
  const [catalog, setCatalog] = useState<CatalogSnapshot | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [dismissedToken, setDismissedToken] = useState<string | null>(null);
  const [dismissedSessionAt, setDismissedSessionAt] = useState<number | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  const textareaRef = useRef<ComposerInputHandle>(null);
  const composerBoxRef = useRef<HTMLDivElement>(null);
  const modelAnchorRef = useRef<HTMLDivElement>(null);
  const modelBtnRef = useRef<HTMLButtonElement>(null);
  const activePopOptionRef = useRef<HTMLButtonElement>(null);
  const pendingCaretRef = useRef<number | null>(null);
  const prevFocusTickRef = useRef(0);

  const mountedRef = useRef(true);
  const linkIdRef = useRef(props.link.id);
  linkIdRef.current = props.link.id;
  const modelsReqRef = useRef(0);
  const catalogRef = useRef<CatalogSnapshot | null>(null);
  const catalogLoadRef = useRef<{ linkId: number; promise: Promise<CatalogSnapshot | null> } | null>(null);
  const submitReqRef = useRef(0);
  const submittingRef = useRef(false);

  const contextKeyRef = useRef(contextKey);
  contextKeyRef.current = contextKey;

  const textRef = useRef(text);
  textRef.current = text;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;

  const draftsRef = useRef(new Map<string, DraftSnapshot>());
  const prevContextKeyRef = useRef(contextKey);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Preserve per-channel drafts across switches while invalidating any in-flight submit on channel/workspace changes.
  useEffect(() => {
    const prevKey = prevContextKeyRef.current;
    if (prevKey !== contextKey) {
      if (textRef.current || attachmentsRef.current.length > 0) {
        draftsRef.current.set(prevKey, { text: textRef.current, attachments: attachmentsRef.current });
      } else {
        draftsRef.current.delete(prevKey);
      }
      prevContextKeyRef.current = contextKey;

      submitReqRef.current += 1;
      submittingRef.current = false;
      setSubmitting(false);
      setError(null);
      setModelMenuOpen(false);
      setModelRef(undefined);
      setDismissedToken(null);
      setDismissedSessionAt(null);
      setMentionIndex(0);

      const saved = draftsRef.current.get(contextKey);
      const nextText = saved?.text ?? draftText(contextKey);
      const nextAtts = saved?.attachments ?? multi?.attachments?.get(contextKey) ?? [];
      textRef.current = nextText;
      attachmentsRef.current = nextAtts;
      setText(nextText);
      setCaretPos(nextText.length);
      setAttachments(nextAtts);
    }
  }, [contextKey]);

  // Fetch /models and /kinds for the connected server with stale-response cancellation and transient-failure preservation.
  const connected = props.link.status === "connected" && !!props.link.api;
  const startCatalogLoad = (force = false): { promise: Promise<CatalogSnapshot | null>; cancel: () => void } => {
    const api = props.link.api;
    if (props.link.status !== "connected" || !api) {
      setLoadingCatalog(false);
      return { promise: Promise.resolve(null), cancel: () => {} };
    }
    const targetLinkId = props.link.id;
    if (!force && catalogLoadRef.current?.linkId === targetLinkId) {
      return { promise: catalogLoadRef.current.promise, cancel: () => {} };
    }
    const reqId = ++modelsReqRef.current;
    let cancelled = false;
    setLoadingCatalog(true);

    const promise = fetchServerCatalog(api, targetLinkId, catalogRef.current)
      .then((next) => {
        if (cancelled || !mountedRef.current || modelsReqRef.current !== reqId || linkIdRef.current !== targetLinkId) {
          return null;
        }
        if (next) {
          catalogRef.current = next;
          setCatalog(next);
        }
        return next;
      })
      .finally(() => {
        if (catalogLoadRef.current?.promise === promise) {
          catalogLoadRef.current = null;
        }
        if (!cancelled && mountedRef.current && modelsReqRef.current === reqId) {
          setLoadingCatalog(false);
        }
      });

    catalogLoadRef.current = { linkId: targetLinkId, promise };
    return {
      promise,
      cancel: () => {
        cancelled = true;
      },
    };
  };

  useEffect(() => {
    return startCatalogLoad(true).cancel;
  }, [connected, props.link.id, props.link.api, multi?.blocked]);

  const activeGroups = catalog?.linkId === props.link.id ? catalog.groups : [];
  const activeKinds = catalog?.linkId === props.link.id ? catalog.kinds : [];

  const mentions = useMemo(() => {
    return channelMentions(activeGroups, activeKinds, !!multi);
  }, [activeGroups, activeKinds, !!multi]);
  const defaultOptions = useMemo(() => buildDefaultModelOptions(activeGroups, activeKinds), [activeGroups, activeKinds]);
  const selectedDefault = useMemo(() => resolveDefaultModel(storedDefault, defaultOptions), [storedDefault, defaultOptions]);
  const selectedCoord = useMemo(() => resolveCoordinatorModel(props.coordinatorModel), [props.coordinatorModel]);

  // Close model menu if coordinator mode switches dynamically (e.g. 404 fallback detection).
  useEffect(() => {
    setModelMenuOpen(false);
  }, [props.coordinatorEnabled]);

  // Focus textarea when parent increments focusTick (e.g. ⌘N or + New), then notify parent to consume it.
  useEffect(() => {
    const tick = props.focusTick ?? 0;
    if (shouldFocusComposer(tick, prevFocusTickRef.current)) {
      prevFocusTickRef.current = tick;
      textareaRef.current?.focus();
      props.onComposerFocused?.();
    } else {
      prevFocusTickRef.current = tick;
    }
  }, [props.focusTick]);

  const composerSessionRefs = useMemo(() => {
    const map = new Map<string, ComposerSessionRef>();
    for (const item of props.workspaceThreads ?? []) {
      if (item.kind === "live") {
        const s = item.session;
        if (!s.name || s.coordinator || s.assistant) continue;
        const harness = s.harness ?? s.pill?.harness;
        const entry: ComposerSessionRef = {
          name: s.name,
          title: item.title || s.name,
          ...(harness ? { harness } : {}),
        };
        if (!map.has(s.name)) map.set(s.name, entry);
        for (const rawId of [s.sessionId, ...(s.segmentIds ?? [])]) {
          const id = rawId?.trim();
          if (id && !map.has(id)) map.set(id, { ...entry, name: id });
        }
      } else {
        const id = item.conversation.sessionId?.trim();
        if (!id || map.has(id)) continue;
        map.set(id, {
          name: id,
          title: item.title || item.conversation.title || id,
          harness: item.conversation.harness ?? "claude",
        });
      }
    }
    return map;
  }, [props.workspaceThreads]);

  // Apply queued caret restoration after @mention or ^session replacement.
  useLayoutEffect(() => {
    if (pendingCaretRef.current === null) return;
    const el = textareaRef.current;
    if (el) {
      el.setSelectionRange(pendingCaretRef.current, pendingCaretRef.current);
    }
    pendingCaretRef.current = null;
  }, [text, caretPos]);

  // Close default model dropdown on outside click or Escape.
  useEffect(() => {
    if (!modelMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!modelAnchorRef.current?.contains(e.target as Node)) {
        setModelMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setModelMenuOpen(false);
      modelBtnRef.current?.focus();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [modelMenuOpen]);

  // Leading @ (models/kinds) and anywhere ^ (workspace threads) autocomplete popups (mutually exclusive).
  const leading = leadingMentionToken(text, caretPos);
  const at = multi && mentionAt(text, caretPos);
  const rawToken = leading ?? (at?.trigger === "@" ? { query: at.query, tokenEnd: at.end } : null);
  const people = multi?.people.filter(p => p.id !== multi.me) ?? [];
  const targets = multi ? recipients(text, people, modelRef) : [];
  const room = multi?.rooms.find(r => r.local === props.channelId);
  const addressed = multi && parseChannelMention(text, mentions);
  const channelMessage = multi && (targets === null || targets.length > 0 ||
    (!addressed?.matched && !text.trimStart().startsWith("@")));
  useLayoutEffect(() => {
    if (!multi || prevContextKeyRef.current !== contextKey) return;
    if (attachments.length) multi.attachments?.set(contextKey, attachments);
    else multi.attachments?.delete(contextKey);
    writeLocal(draftTarget, draftExecution(!!channelMessage, !!attachments.length, original || "", multi.nextExecution));
  }, [contextKey, channelMessage, text, attachments, multi?.nextExecution]);
  const tokenText = rawToken ? `@${rawToken.query}` : null;
  useEffect(() => {
    if (dismissedToken !== null && tokenText !== dismissedToken) {
      setDismissedToken(null);
    }
  }, [tokenText, dismissedToken]);

  const sessionTriggerEnabled = props.workspaceThreads !== undefined || !!props.coordinatorEnabled;
  const rawCaretMention = sessionTriggerEnabled && !rawToken ? mentionAt(text, caretPos) : null;
  const rawSessionMention = rawCaretMention?.trigger === "^" ? rawCaretMention : null;
  useEffect(() => {
    if (dismissedSessionAt !== null && (!rawSessionMention || rawSessionMention.start !== dismissedSessionAt)) {
      setDismissedSessionAt(null);
    }
  }, [rawSessionMention?.start, dismissedSessionAt]);

  const mentionItems = [
    ...(rawToken ? peopleItems(people, rawToken.query) : []),
    ...(leading && (!multi || props.link.api) ? filterLeadingMentions(mentions, leading.query) : []),
  ];
  const mentionOpen =
    !modelMenuOpen &&
    rawToken !== null &&
    dismissedToken !== tokenText &&
    (mentionItems.length > 0 || (loadingCatalog && mentions.length === 0));
  const activeMentionIndex = mentionItems.length > 0 ? Math.min(mentionIndex, mentionItems.length - 1) : 0;

  const sessionOpen =
    !modelMenuOpen && !mentionOpen && rawSessionMention !== null && dismissedSessionAt !== rawSessionMention.start;
  const sessionItems = useMemo(
    () => (sessionOpen && rawSessionMention ? buildSessionRefItems(rawSessionMention.query, props.workspaceThreads ?? []) : []),
    [sessionOpen, rawSessionMention?.query, props.workspaceThreads],
  );
  const activeSessionIndex = sessionItems.length > 0 ? Math.min(mentionIndex, sessionItems.length - 1) : 0;

  useEffect(() => {
    setMentionIndex(0);
  }, [rawToken?.query, rawSessionMention?.start, rawSessionMention?.query]);

  useEffect(() => {
    if (mentionOpen || sessionOpen) {
      activePopOptionRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [mentionOpen, sessionOpen, activeMentionIndex, activeSessionIndex, mentionItems.length, sessionItems.length]);

  const pickMention = (m: typeof mentionItems[number]) => {
    if (!rawToken) return;
    if ("insert" in m) {
      if (!at) return;
      const next = insertMention(text, at, m.insert);
      pendingCaretRef.current = next.caret;
      setText(next.text);
      setCaretPos(next.caret);
      setError(null);
      textareaRef.current?.focus();
      return;
    }
    if (multi) setModelRef("@" + m.alias);
    const next = applyLeadingMention(text, rawToken.tokenEnd, m.alias);
    pendingCaretRef.current = next.caret;
    setText(next.text);
    setCaretPos(next.caret);
    setDismissedToken(null);
    setError(null);
    textareaRef.current?.focus();
  };

  const pickSessionRef = (item: SessionRefItem) => {
    if (!rawSessionMention) return;
    const next = insertMention(text, rawSessionMention, item.insert);
    pendingCaretRef.current = next.caret;
    setText(next.text);
    setCaretPos(next.caret);
    setDismissedSessionAt(null);
    setError(null);
    textareaRef.current?.focus();
  };

  const addAttachments = (items: Item[]) => {
    if (!items.length || submittingRef.current) return;
    if (multi && !props.link.api) {
      setError({ message: "Only a live project can receive files.", showModels: false });
      return;
    }
    const prev = attachmentsRef.current;
    const room = MAX_FILES - prev.length;
    if (items.length > room) {
      setError({ message: "At most 10 files on one message.", showModels: false });
    }
    const take = items.slice(0, Math.max(0, room));
    if (!take.length) return;
    const next = [
      ...prev,
      ...take.map((item) => ({
        id: crypto.randomUUID(),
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
    const reqContext = contextKey;
    const picked = await pickFiles();
    if (!mountedRef.current || contextKeyRef.current !== reqContext) return;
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

  const chooseDefaultModel = (opt: SelectableDefaultModel) => {
    if (!opt.available) return;
    const chosen: DefaultChannelModel = {
      kind: opt.kind,
      ...(opt.model !== undefined && { model: opt.model }),
      label: opt.label,
      harness: opt.harness,
    };
    setStoredDefault(chosen);
    writeStoredDefaultModel(chosen);
    setModelMenuOpen(false);
    setError(null);
    textareaRef.current?.focus();
  };

  const chooseCoordinatorModel = (model: string | null) => {
    setModelMenuOpen(false);
    setError(null);
    textareaRef.current?.focus();
    if (selectedCoord.activeId === model) return;
    const reqContext = contextKey;
    void Promise.resolve()
      .then(() => props.onCoordinatorModelChange?.(model))
      .catch((e) => {
        if (mountedRef.current && contextKeyRef.current === reqContext) {
          setError({ message: errorText(e), showModels: false });
        }
      });
  };

  const clearDraftAfterSubmit = (reqContext: string) => {
    setModelRef(undefined);
    draftsRef.current.delete(reqContext);
    multi?.attachments?.delete(reqContext);
    textRef.current = "";
    attachmentsRef.current = [];
    setText("");
    setCaretPos(0);
    setAttachments([]);
    setError(null);
  };

  // A response may belong to a previous mount of this channel composer.
  useLayoutEffect(() => {
    if (!multi) return;
    return onDraftCleared((id, sent) => {
      const saved = draftsRef.current.get(id);
      if (saved?.text === sent && !saved.attachments.length) draftsRef.current.delete(id);
      if (contextKeyRef.current === id && textRef.current === sent && !attachmentsRef.current.length)
        clearDraftAfterSubmit(id);
    });
  }, [!!multi]);

  const submit = async () => {
    if (props.paused) return;
    if (submittingRef.current) return;
    const rawText = textRef.current;
    const currentAttachments = attachmentsRef.current;
    if (!rawText.trim() && currentAttachments.length === 0) return;
    if (multi && !targets?.length && rawText.trimStart().startsWith("@") && !props.link.api) {
      setError({ message: multi.blocked || "Mention @codex in a shared session.", showModels: false });
      return;
    }
    function clearIfUnchanged() {
      if (mountedRef.current && contextKeyRef.current === contextKey) {
        if (textRef.current === rawText && attachmentsRef.current.length === 0) clearDraftAfterSubmit(contextKey);
      } else if (draftText(contextKey) === rawText) {
        clearDraft(contextKey);
      }
    }
    if (multi && channelMessage) {
      if (!targets || currentAttachments.length) {
        setError({ message: !targets ? "Choose a person or model from @." : "Channel posts are text only.", showModels: false });
        return;
      }
      const reqId = ++submitReqRef.current;
      const current = () => mountedRef.current && contextKeyRef.current === contextKey && submitReqRef.current === reqId;
      submittingRef.current = true;
      setSubmitting(true);
      try {
        await multi.post(props.channelId, rawText.trim(), targets);
        clearIfUnchanged();
      } catch (e) {
        if (current()) setError({ message: errorText(e), showModels: false });
        else multi.notice(`Could not confirm delivery in #${props.channelName}. Check the channel before resending.`);
      } finally {
        if (current()) {
          submittingRef.current = false;
          setSubmitting(false);
        }
      }
      return;
    }
    if (original && original !== multi?.nextExecution) {
      setError({ message: "Run on changed. Restore the original destination or clear this draft before starting a project.", showModels: false });
      return;
    }
    if (multi && startingProjects.has(contextKey)) {
      setError({ message: "A project is still starting in this channel.", showModels: false });
      return;
    }
    if (multi?.blocked) {
      setError({ message: multi.blocked, showModels: false });
      return;
    }
    if (multi && !parseChannelMention(rawText, mentions).matched) {
      setError({ message: "Choose a person or model from @.", showModels: false });
      return;
    }

    const api = props.link.api;
    if (!api || props.link.status !== "connected") {
      if (catalogRef.current?.linkId === props.link.id) {
        const offlineParsed = parseChannelMention(rawText, mentions);
        if (offlineParsed.matched && !offlineParsed.available) {
          setError({ message: offlineParsed.unavailableNote, showModels: true });
          return;
        }
      }
      setError({ message: "Not connected to server.", showModels: false });
      return;
    }

    const needsCatalogRefresh = !!error?.showModels;
    const reqContext = contextKey;
    const reqDir = props.dir;
    const reqChannelId = props.channelId;
    const reqLinkId = props.link.id;
    const reqId = ++submitReqRef.current;
    const isStale = () => !mountedRef.current || contextKeyRef.current !== reqContext || submitReqRef.current !== reqId;

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    if (multi) startingProjects.add(reqContext);
    let routeAction: ChannelSubmitRoute["action"] = "noop";

    try {
      const resolved = await resolveSubmitCatalog({
        rawText,
        linkId: reqLinkId,
        needsCatalogRefresh,
        shared: !!multi,
        currentCatalog: catalogRef.current,
        inFlightLinkId: catalogLoadRef.current?.linkId ?? null,
        mentions,
        selectedDefault,
        storedDefault,
        loadCatalog: (force) => startCatalogLoad(force).promise,
        isStale,
      });
      if (resolved.stale) return;

      const route = resolveChannelSubmitRoute({
        rawText,
        mentions: resolved.mentions,
        defaultModel: resolved.defaultModel,
        coordinatorEnabled: !!props.coordinatorEnabled && !!props.onSendCoordinator,
        hasAttachments: currentAttachments.length > 0,
      });
      routeAction = route.action;

      if (route.action === "noop") return;
      if (route.action === "error") {
        setError({ message: route.message, showModels: route.showModels });
        return;
      }

      if (multi && (!room || !parseChannelMention(rawText, resolved.mentions).matched || route.action !== "thread")) {
        setError({ message: "Choose an available model in this channel.", showModels: false });
        return;
      }
      if (props.routed) {
        const checked = await checkFolder(props.link, folderOf(props.link, reqDir));
        if (isStale()) return;
        if (checked !== api) throw new Error("Connection changed. Check Run on.");
      }
      const uploadedById = new Map<string, string>();
      for (const att of currentAttachments) {
        if (att.uploadedPath) uploadedById.set(att.id, att.uploadedPath);
      }
      const uploaded = await uploadComposerAttachments({
        link: props.link,
        api,
        dir: reqDir,
        attachments: currentAttachments,
        isStale,
        onUploaded: (id, uploadedPath) => {
          uploadedById.set(id, uploadedPath);
          const nextAtts = attachmentsRef.current.map((p) => (p.id === id ? { ...p, uploadedPath } : p));
          attachmentsRef.current = nextAtts;
          setAttachments(nextAtts);
        },
      });
      if (uploaded.stale) return;
      if (uploaded.failedName) {
        setError({ message: `Couldn't upload ${uploaded.failedName}.`, showModels: false });
        return;
      }
      if (isStale()) return;

      if (route.action === "coordinator") {
        const uploadedPaths = currentAttachments.map((att) => uploadedById.get(att.id)).filter((p): p is string => !!p);
        await props.onSendCoordinator!(route.text, uploadedPaths);
        if (isStale()) return;
        clearDraftAfterSubmit(reqContext);
        return;
      }

      const prefix = uploaded.fileRefs.join(" ");
      const finalPrompt = prefix && route.prompt ? `${prefix}\n${route.prompt}` : prefix || route.prompt;
      if (route.kind !== "shell" && !finalPrompt) {
        setError({ message: "Type a message to start a thread.", showModels: false });
        return;
      }

      const project = multi && room && await multi.projectTicket(room.id, route.kind, route.model, route.prompt || "Attachment");
      const res = await api.createSession({
        dir: reqDir,
        kind: route.kind,
        ...(route.model ? { model: route.model } : {}),
        ...(finalPrompt ? { prompt: finalPrompt } : {}),
        channelId: multi ? await multi.executionChannel(reqChannelId) : reqChannelId,
        ...(project && { ticket: project.ticket }),
      });
      if (project) project.delivered();
      if (isStale()) {
        if (multi) clearIfUnchanged();
        return;
      }

      clearDraftAfterSubmit(reqContext);
      // Navigation can unmount this composer before useDraft persists the reset.
      if (multi && draftText(reqContext) === rawText) clearDraft(reqContext);
      props.onStarted(project ? "shared-" + project.id : res.name, route.initialView);
    } catch (e) {
      if (isStale()) return;
      const message = errorText(e);
      setError({
        message,
        showModels: routeAction === "thread" && isModelAvailabilityError(message),
      });
    } finally {
      if (multi) startingProjects.delete(reqContext);
      if (mountedRef.current && contextKeyRef.current === reqContext && submitReqRef.current === reqId) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  const handleTextareaKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (mentionOpen && !e.nativeEvent.isComposing) {
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedToken(tokenText);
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

    if (sessionOpen && !e.nativeEvent.isComposing) {
      if (e.key === "Escape") {
        e.preventDefault();
        if (rawSessionMention) setDismissedSessionAt(rawSessionMention.start);
        return;
      }
      if (sessionItems.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setMentionIndex((i) => (i + 1) % sessionItems.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setMentionIndex((i) => (i - 1 + sessionItems.length) % sessionItems.length);
          return;
        }
        if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
          e.preventDefault();
          pickSessionRef(sessionItems[activeSessionIndex]);
          return;
        }
      }
    }

    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void submit();
  };

  const canSubmit = !submitting && (!!text.trim() || attachments.length > 0);
  const coordEnabled = !!props.coordinatorEnabled;

  return (
    <div className="ch-composer" hidden={props.paused} onPaste={handlePaste} ref={fileDropRef(receiveDrop)}>
      {!multi && !connected && <div className="run-path">{props.link.name} is offline</div>}
      {error && (
        <div className="ch-composer-error" role="alert">
          <span className="ch-composer-error-msg">{error.message}</span>
          {error.showModels && (
            <button type="button" className="ch-composer-error-action" onClick={props.onOpenModels}>
              Open Models settings
            </button>
          )}
          <button type="button" className="tab-close" aria-label="Dismiss error" onClick={() => setError(null)}>
            <Icon name="close" />
          </button>
        </div>
      )}

      <div
        ref={composerBoxRef}
        className={"ch-composer-box" + (dragOver ? " drag-over" : "")}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {mentionOpen && (
          <div className="ch-mention-pop" role="listbox" aria-label="Models and kinds">
            {mentionItems.length === 0 ? (
              <div className="ch-mention-empty">Loading models…</div>
            ) : (
              mentionItems.map((m, i) => {
                if ("insert" in m) return <div key={m.key}>
                  {i === 0 && <div className="mp-group">People</div>}
                  <button type="button" role="option" aria-selected={i === activeMentionIndex}
                    ref={i === activeMentionIndex ? activePopOptionRef : undefined}
                    className={"ch-mention-item" + (i === activeMentionIndex ? " on" : "")}
                    onMouseDown={e => e.preventDefault()} onMouseEnter={() => setMentionIndex(i)} onClick={() => pickMention(m)}>
                    <span className="ch-mention-alias">@{m.label}</span><span className="ch-mention-label">{m.sub}</span>
                  </button>
                </div>;
                const on = i === activeMentionIndex;
                return (
                  <button
                    key={m.alias}
                    ref={on ? activePopOptionRef : undefined}
                    type="button"
                    role="option"
                    aria-selected={on}
                    className={"ch-mention-item" + (on ? " on" : "") + (!m.available ? " unavailable" : "")}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setMentionIndex(i)}
                    onClick={() => pickMention(m)}
                  >
                    <HarnessLogo harness={m.harness} size={13} />
                    <span className="ch-mention-alias">@{m.alias}</span>
                    <span className="ch-mention-label">{m.label}</span>
                    {!m.available && <span className="ch-mention-note">{m.note || "unavailable"}</span>}
                  </button>
                );
              })
            )}
          </div>
        )}

        {sessionOpen && (
          <div className="ch-mention-pop ch-session-pop" role="listbox" aria-label="Threads and sessions">
            {sessionItems.length === 0 ? (
              <div className="ch-mention-empty">No matching threads</div>
            ) : (
              sessionItems.map((item, i) => {
                const on = i === activeSessionIndex;
                return (
                  <button
                    key={item.key}
                    ref={on ? activePopOptionRef : undefined}
                    type="button"
                    role="option"
                    aria-selected={on}
                    className={"ch-mention-item" + (on ? " on" : "")}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setMentionIndex(i)}
                    onClick={() => pickSessionRef(item)}
                  >
                    <span
                      className={
                        "ch-mention-mark" +
                        (item.harness && item.harness !== "custom"
                          ? ` harness-${item.harness}`
                          : item.session
                            ? ` state-${item.session.state}`
                            : "")
                      }
                      aria-hidden
                    >
                      {item.harness && item.harness !== "custom" ? (
                        <HarnessLogo harness={item.harness} size={13} />
                      ) : item.session ? (
                        <StateMark s={item.session} />
                      ) : (
                        <span className="ch-card-archived-mark" />
                      )}
                    </span>
                    <span className="ch-mention-title">{item.title}</span>
                    {item.sub && <span className="ch-mention-sub">{item.sub}</span>}
                    {item.kind === "archived" && <span className="ch-archived-tag">Archived</span>}
                    {on && (
                      <kbd className="ch-mention-kbd" aria-hidden="true">
                        ⏎
                      </kbd>
                    )}
                  </button>
                );
              })
            )}
          </div>
        )}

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

        <ComposerInput
          ref={textareaRef}
          className="ch-composer-textarea"
          ariaLabel={`Message #${props.channelName}`}
          placeholder={
            multi ? "Message the channel · @ people" + (props.link.api ? " or @model to start a session" : "") : coordEnabled
              ? `Message #${props.channelName} or @model to start a thread · ^ to reference…`
              : `Message #${props.channelName} or type @model to pick…`
          }
          readOnly={submitting}
          value={text}
          sessionRefs={composerSessionRefs}
          onChange={(val, pos) => {
            if (submittingRef.current) return;
            if (modelRef && val.trimStart().split(/\s+/)[0] !== modelRef) setModelRef(undefined);
            setText(val);
            setCaretPos(pos);
            if (error) setError(null);
          }}
          onCaretChange={setCaretPos}
          onFocus={() => {
            setDismissedToken(null);
            setDismissedSessionAt(null);
            if (error?.showModels) void startCatalogLoad(true);
          }}
          onBlur={(e) => {
            if (!composerBoxRef.current?.contains(e.relatedTarget as Node | null)) {
              if (tokenText !== null) setDismissedToken(tokenText);
              if (rawSessionMention !== null) setDismissedSessionAt(rawSessionMention.start);
            }
          }}
          onKeyDown={handleTextareaKeyDown}
        />

        {props.active && !props.paused && !submitting && !error && targets?.length === 0 &&
          (!multi || !original || original === multi.nextExecution) && (
          <ModelAdvice key={contextKey} link={props.link} dir={props.dir} draft={text} mentions={mentions}
            current={multi ? undefined : coordEnabled
              ? { kind: selectedCoord.harness, model: selectedCoord.id ?? undefined, label: selectedCoord.label }
              : selectedDefault}
            onPick={alias => {
              const next = applyLeadingMention(text, 0, alias).text;
              if (multi) setModelRef("@" + alias);
              pendingCaretRef.current = next.length;
              setText(next);
              setCaretPos(next.length);
              textareaRef.current?.focus();
            }} />
        )}
        <div className="ch-composer-foot">
          <button
            type="button"
            hidden={!!multi && !props.link.api}
            className="ch-composer-attach"
            aria-label="Attach files"
            title="Attach files"
            disabled={submitting}
            onClick={() => void handleAttachClick()}
          >
            <Icon name="clip" />
          </button>

          <div hidden={!!multi} ref={modelAnchorRef} className="ch-model-anchor">
            {coordEnabled ? (
              <>
                <button
                  ref={modelBtnRef}
                  type="button"
                  className="ch-model-chip"
                  aria-haspopup="menu"
                  aria-expanded={modelMenuOpen}
                  title={`Coordinator model: ${selectedCoord.label}`}
                  disabled={submitting}
                  onClick={() => setModelMenuOpen((o) => !o)}
                >
                  <HarnessLogo harness={selectedCoord.harness} size={12} />
                  <span className="ch-model-prefix">Coordinator:</span>
                  <span>{selectedCoord.label}</span>
                  <PickerChevron />
                </button>

                {modelMenuOpen && (
                  <div className="ch-model-menu" role="menu" aria-label="Coordinator model" onKeyDown={onPickerMenuKeyDown}>
                    {COORDINATOR_MODELS.map((opt) => {
                      const active = opt.id === selectedCoord.activeId;
                      return (
                        <button
                          key={opt.id ?? "default"}
                          type="button"
                          role="menuitem"
                          className="ch-model-opt"
                          aria-current={active ? "true" : undefined}
                          onClick={() => chooseCoordinatorModel(opt.id)}
                        >
                          <span className="ch-model-check" aria-hidden>
                            {active && <Icon name="check" />}
                          </span>
                          <HarnessLogo harness={opt.harness} size={12} />
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            ) : (
              <>
                <button
                  ref={modelBtnRef}
                  type="button"
                  className="ch-model-chip"
                  aria-haspopup="menu"
                  aria-expanded={modelMenuOpen}
                  title={`Default model: ${selectedDefault.label}`}
                  disabled={submitting}
                  onClick={() => {
                    if (!modelMenuOpen) void startCatalogLoad(true);
                    setModelMenuOpen((o) => !o);
                  }}
                >
                  <HarnessLogo harness={selectedDefault.harness} size={12} />
                  <span>{selectedDefault.label}</span>
                  <PickerChevron />
                </button>

                {modelMenuOpen && (
                  <div className="ch-model-menu" role="menu" aria-label="Default model" onKeyDown={onPickerMenuKeyDown}>
                    {defaultOptions.length === 0 ? (
                      <div className="ch-mention-empty">{loadingCatalog ? "Loading models…" : "No models available"}</div>
                    ) : (
                      defaultOptions.map((opt) => {
                        const active =
                          opt.kind === selectedDefault.kind && (opt.model ?? undefined) === (selectedDefault.model ?? undefined);
                        return (
                          <button
                            key={`${opt.kind}:${opt.model ?? ""}`}
                            type="button"
                            role="menuitem"
                            className="ch-model-opt"
                            aria-current={active ? "true" : undefined}
                            disabled={!opt.available}
                            onClick={() => chooseDefaultModel(opt)}
                          >
                            <span className="ch-model-check" aria-hidden>
                              {active && <Icon name="check" />}
                            </span>
                            <HarnessLogo harness={opt.harness} size={12} />
                            <span>{opt.label}</span>
                            {!opt.available && <span className="ch-model-note">{opt.note || "unavailable"}</span>}
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </>
            )}
          </div>
          {!multi && connected && <span className="composer-server" title={props.dir}><Icon name="server" />{props.link.name}</span>}

          <span className="ch-composer-hint" aria-live={coordEnabled && props.coordinatorWaking ? "polite" : undefined}>
            {multi ? !targets ? "Choose from @" : targets.some(id => !room?.people.includes(id)) ?
              "Add participants before sending" : channelMessage ?
              (room?.visibility === "public" ? "Everyone in this workspace" : "Everyone in #" + props.channelName) + " · No AI" : multi.blocked || (props.link.api ? multi.account + " · " + (addressed?.matched ? "@" + addressed.alias : "Choose a model") + " · Prompts and replies in #" + props.channelName : "Codex is available in shared threads") : coordEnabled
              ? props.coordinatorWaking
                ? "Waking coordinator…"
                : "@model for thread · ^ session · Enter to send"
              : "@model to pick · Enter to send"}
          </span>

          {coordEnabled && props.coordinatorWorking && (
            <button
              type="button"
              className="ch-composer-stop"
              aria-label="Stop coordinator"
              title="Stop coordinator"
              onClick={() => props.onInterruptCoordinator?.()}
            >
              <Icon name="stop" />
              <span>Stop</span>
            </button>
          )}

          <button
            type="button"
            className="ch-composer-send"
            aria-label="Send"
            title={channelMessage || coordEnabled ? "Send (Enter)" : "Start thread (Enter)"}
            disabled={!canSubmit}
            onClick={() => void submit()}
          >
            <Icon name="up" />
          </button>
        </div>
      </div>
    </div>
  );
}
