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
import { ApiError, type Api, type Harness, type Kind, type SwitchModelGroup } from "../lib/api";
import { buildModelMentions, parseChannelMention, type ModelMention } from "../lib/channels";
import { errorText, type ServerLink } from "../lib/connection";
import { joinPath } from "../lib/files";
import { freePlainUploadName, pastedImages, pickFiles, upload, type Item } from "../lib/transfers";
import { Icon } from "./ChatIcons";
import { HarnessLogo } from "./HarnessLogo";
import { PickerChevron } from "./ModelPicker";
import { onPickerMenuKeyDown } from "./usePickerMenu";

export const DEFAULT_CHANNEL_MODEL_KEY = "blimp.defaultChannelModel";
const MAX_FILES = 10;
const UPLOADS_SUBDIR = ".blimp/uploads";
const TAKES_MODEL_KINDS = new Set(["claude", "antigravity", "codex"]);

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

type PendingAttachment = {
  id: string;
  item: Item;
  uploadedPath?: string;
};

/** Refreshes the server model/kind catalog before mention parsing when retrying a model error or loading initially. */
export async function resolveSubmitCatalog(opts: {
  rawText: string;
  linkId: number;
  needsCatalogRefresh: boolean;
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
    mentions: buildModelMentions(loaded.groups, loaded.kinds),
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
        ...mentions.filter((m) => m.alias.startsWith(q)),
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

export function ChannelComposer(props: {
  link: ServerLink;
  dir: string;
  channelId: string;
  channelName: string;
  focusTick?: number;
  onStarted: (sessionName: string, initialView: "chat" | "terminal") => void;
  onOpenModels: () => void;
  onNotice: (msg: string) => void;
}) {
  const [text, setText] = useState("");
  const [caretPos, setCaretPos] = useState(0);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<ComposerError | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [storedDefault, setStoredDefault] = useState<DefaultChannelModel | null>(() => readStoredDefaultModel());
  const [catalog, setCatalog] = useState<CatalogSnapshot | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [dismissedToken, setDismissedToken] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerBoxRef = useRef<HTMLDivElement>(null);
  const modelAnchorRef = useRef<HTMLDivElement>(null);
  const modelBtnRef = useRef<HTMLButtonElement>(null);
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

  const contextKey = `${props.link.key}\n${props.dir}\n${props.channelId}`;
  const contextKeyRef = useRef(contextKey);
  contextKeyRef.current = contextKey;

  const textRef = useRef(text);
  textRef.current = text;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;

  const draftsRef = useRef(new Map<string, DraftSnapshot>());
  const prevContextKeyRef = useRef(contextKey);
  const attachmentSeqRef = useRef(0);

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
      setDismissedToken(null);
      setMentionIndex(0);

      const saved = draftsRef.current.get(contextKey);
      const nextText = saved?.text ?? "";
      const nextAtts = saved?.attachments ?? [];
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
  }, [connected, props.link.id, props.link.api]);

  const activeGroups = catalog?.linkId === props.link.id ? catalog.groups : [];
  const activeKinds = catalog?.linkId === props.link.id ? catalog.kinds : [];

  const mentions = useMemo(() => buildModelMentions(activeGroups, activeKinds), [activeGroups, activeKinds]);
  const defaultOptions = useMemo(() => buildDefaultModelOptions(activeGroups, activeKinds), [activeGroups, activeKinds]);
  const selectedDefault = useMemo(() => resolveDefaultModel(storedDefault, defaultOptions), [storedDefault, defaultOptions]);

  // Focus textarea when parent increments focusTick (e.g. ⌘N).
  useEffect(() => {
    if (props.focusTick !== undefined && props.focusTick > 0 && props.focusTick !== prevFocusTickRef.current) {
      prevFocusTickRef.current = props.focusTick;
      textareaRef.current?.focus();
    }
  }, [props.focusTick]);

  // Apply queued caret restoration after @mention replacement.
  useLayoutEffect(() => {
    if (pendingCaretRef.current === null) return;
    const el = textareaRef.current;
    if (el) {
      el.setSelectionRange(pendingCaretRef.current, pendingCaretRef.current);
    }
    pendingCaretRef.current = null;
  }, [text]);

  // Auto-size textarea to fit content up to CSS max-height.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, [text]);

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

  // Leading @ autocomplete popup state.
  const rawToken = leadingMentionToken(text, caretPos);
  const tokenText = rawToken ? `@${rawToken.query}` : null;
  useEffect(() => {
    if (dismissedToken !== null && tokenText !== dismissedToken) {
      setDismissedToken(null);
    }
  }, [tokenText, dismissedToken]);

  const mentionItems = useMemo(
    () => (rawToken ? filterLeadingMentions(mentions, rawToken.query) : []),
    [rawToken?.query, mentions],
  );
  const mentionOpen = rawToken !== null && dismissedToken !== tokenText && (mentionItems.length > 0 || (loadingCatalog && mentions.length === 0));
  const activeMentionIndex = mentionItems.length > 0 ? Math.min(mentionIndex, mentionItems.length - 1) : 0;

  useEffect(() => {
    setMentionIndex(0);
  }, [rawToken?.query]);

  const pickMention = (m: ModelMention) => {
    if (!rawToken) return;
    const next = applyLeadingMention(text, rawToken.tokenEnd, m.alias);
    pendingCaretRef.current = next.caret;
    setText(next.text);
    setCaretPos(next.caret);
    setDismissedToken(null);
    setError(null);
    textareaRef.current?.focus();
  };

  const addAttachments = (items: Item[]) => {
    if (!items.length || submittingRef.current) return;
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

  const handleDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    setDragOver(false);
    const dropped = [...(e.dataTransfer?.files ?? [])];
    if (!dropped.length) return;
    e.preventDefault();
    addAttachments(dropped.map((file) => ({ name: file.name, file })));
    textareaRef.current?.focus();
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

  const submit = async () => {
    if (submittingRef.current) return;
    const rawText = textRef.current;
    const currentAttachments = attachmentsRef.current;
    if (!rawText.trim() && currentAttachments.length === 0) return;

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

    try {
      const resolved = await resolveSubmitCatalog({
        rawText,
        linkId: reqLinkId,
        needsCatalogRefresh,
        currentCatalog: catalogRef.current,
        inFlightLinkId: catalogLoadRef.current?.linkId ?? null,
        mentions,
        selectedDefault,
        storedDefault,
        loadCatalog: (force) => startCatalogLoad(force).promise,
        isStale,
      });
      if (resolved.stale) return;
      const activeMentions = resolved.mentions;
      const activeDefault = resolved.defaultModel;

      const parsed = parseChannelMention(rawText, activeMentions);

      if (parsed.matched && !parsed.available) {
        setError({ message: parsed.unavailableNote, showModels: true });
        return;
      }

      let targetKind: string;
      let targetModel: string | undefined;
      let basePrompt: string;

      if (parsed.matched && parsed.available) {
        targetKind = parsed.kind;
        targetModel = parsed.model;
        basePrompt = parsed.prompt;
        if (targetKind !== "shell" && !basePrompt && currentAttachments.length === 0) {
          setError({ message: `Type a message after @${parsed.alias}.`, showModels: false });
          return;
        }
        if (targetKind === "shell" && currentAttachments.length > 0) {
          setError({ message: "Shell threads can't take file attachments.", showModels: false });
          return;
        }
      } else {
        if (!parsed.prompt && currentAttachments.length === 0) return;
        targetKind = activeDefault.kind;
        targetModel = activeDefault.model;
        basePrompt = parsed.prompt;
      }

      const uploaded = await uploadComposerAttachments({
        link: props.link,
        api,
        dir: reqDir,
        attachments: currentAttachments,
        isStale,
        onUploaded: (id, uploadedPath) => {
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
      const fileRefs = uploaded.fileRefs;

      if (isStale()) return;
      const prefix = fileRefs.join(" ");
      const finalPrompt = prefix && basePrompt ? `${prefix}\n${basePrompt}` : prefix || basePrompt;

      if (targetKind !== "shell" && !finalPrompt) {
        setError({ message: "Type a message to start a thread.", showModels: false });
        return;
      }

      const res = await api.createSession({
        dir: reqDir,
        kind: targetKind,
        ...(targetModel ? { model: targetModel } : {}),
        ...(finalPrompt ? { prompt: finalPrompt } : {}),
        channelId: reqChannelId,
      });
      if (isStale()) return;

      draftsRef.current.delete(reqContext);
      textRef.current = "";
      attachmentsRef.current = [];
      setText("");
      setCaretPos(0);
      setAttachments([]);
      setError(null);
      props.onStarted(res.name, targetKind === "shell" ? "terminal" : "chat");
    } catch (e) {
      if (isStale()) return;
      const message = errorText(e);
      setError({
        message,
        showModels: isModelAvailabilityError(message),
      });
    } finally {
      if (mountedRef.current && contextKeyRef.current === reqContext && submitReqRef.current === reqId) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  const handleTextareaKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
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

    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void submit();
  };

  const canSubmit = !submitting && (!!text.trim() || attachments.length > 0);

  return (
    <div className="ch-composer" onPaste={handlePaste}>
      {error && (
        <div className="ch-composer-error" role="alert">
          <span className="ch-composer-error-msg">{error.message}</span>
          {error.showModels && (
            <button type="button" className="ch-composer-error-action" onClick={props.onOpenModels}>
              Open Models settings
            </button>
          )}
          <button type="button" className="tab-close" aria-label="Dismiss error" onClick={() => setError(null)}>
            ×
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
                const on = i === activeMentionIndex;
                return (
                  <button
                    key={m.alias}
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
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="ch-composer-textarea"
          aria-label={`Message #${props.channelName}`}
          placeholder={`Message #${props.channelName} or type @model to pick…`}
          rows={1}
          readOnly={submitting}
          value={text}
          onChange={(e) => {
            if (submittingRef.current) return;
            const val = e.target.value;
            setText(val);
            setCaretPos(e.target.selectionStart ?? val.length);
            if (error) setError(null);
          }}
          onClick={(e) => setCaretPos(e.currentTarget.selectionStart ?? 0)}
          onKeyUp={(e) => setCaretPos(e.currentTarget.selectionStart ?? 0)}
          onSelect={(e) => setCaretPos(e.currentTarget.selectionStart ?? 0)}
          onFocus={() => {
            setDismissedToken(null);
            if (error?.showModels) void startCatalogLoad(true);
          }}
          onBlur={(e) => {
            if (tokenText !== null && !composerBoxRef.current?.contains(e.relatedTarget as Node | null)) {
              setDismissedToken(tokenText);
            }
          }}
          onKeyDown={handleTextareaKeyDown}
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

          <div ref={modelAnchorRef} className="ch-model-anchor">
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
                          {active ? "✓" : ""}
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
          </div>

          <span className="ch-composer-hint">@model to pick · Enter to send</span>

          <button
            type="button"
            className="ch-composer-send"
            aria-label="Send"
            title="Start thread (Enter)"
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
