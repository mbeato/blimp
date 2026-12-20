import { createContext, memo, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import DOMPurify from "dompurify";
import type { Api, Harness } from "../lib/api";
import type { ChatMessage } from "../lib/chat";
import { clockTime, codeLabel, exactSessionName, findSessionNames, formatDuration, hasTrailingStandaloneCaret, stepsWords } from "../lib/chatdoc";
import { didWords, peerMessage } from "../lib/chatrows";
import { baseName, isImage } from "../lib/files";
import { limiter } from "../lib/gallery";
import { chatFilePath, openWebLink } from "../lib/links";
import { parseMarkdown } from "../lib/markdown";
import { PURIFY } from "./FileViews";
import { DiffBlock } from "./ChatCards";
import { CHEVRON_DOWN_SVG, COPY_SVG, Icon, toolIcon } from "./ChatIcons";
import { HarnessLogo, harnessLogoSvg } from "./HarnessLogo";

// Each Markdown parse is a worker of its own (lib/markdown.ts); a history of 200 messages would start 100 at once.
const parsing = limiter(4);

const MAX_MD_CACHE = 400;
const MAX_MD_CACHE_CHARS = 65_536;
type MdCacheEntry = { sanitized: string; framed?: string };
const mdCache = new Map<string, MdCacheEntry>();

function readMdCache(text: string): MdCacheEntry | undefined {
  const hit = mdCache.get(text);
  if (!hit) return undefined;
  mdCache.delete(text);
  mdCache.set(text, hit);
  return hit;
}

function writeMdCache(text: string, sanitized: string): MdCacheEntry | undefined {
  if (text.length > MAX_MD_CACHE_CHARS) return undefined;
  if (mdCache.has(text)) mdCache.delete(text);
  else if (mdCache.size >= MAX_MD_CACHE) mdCache.delete(mdCache.keys().next().value!);
  const entry: MdCacheEntry = { sanitized };
  mdCache.set(text, entry);
  return entry;
}

type Tool = Extract<ChatMessage, { role: "tool" }>;

// The sessions in the app's list, for the session chips in Claude's text and in a peer message's line: their names,
// each one's state mark and row title, and what a click does (the list row's own click, passed down by TerminalPane).
export type Mark = "waiting" | "unread" | "working" | "idle";
export type ChatLinks = {
  names: string[];
  mark: (name: string) => Mark;
  title: (name: string) => string;
  harness?: (name: string) => Harness | undefined;
  open: (name: string) => void;
  images?: { api: Api | null; dir: string };
  startWith?: (code: string, anchor: HTMLButtonElement) => void;
};
export const LinksContext = createContext<ChatLinks>({ names: [], mark: () => "idle", title: (n) => n, open: () => {} });

// The chat is one grid for every row (app.css .chat-r): the rail (marks, step icons), the reading column, and the
// margin (times, a reply's Copy buttons). Rows put their parts in that order: rail, column, margin.

// One message of the chat socket's (lib/chat.ts), by role. Your words are plain text; Claude's are Markdown,
// sanitized as the files pane's preview is (FileViews.tsx), with web links and paths to files on the server.
export const ChatMessageView = memo(function ChatMessageView(props: {
  m: ChatMessage;
  actions?: ReactNode;
  onOpenVisual: (id: string, title: string) => void;
  onOpenPath?: (path: string) => void;
}) {
  const { m } = props;
  switch (m.role) {
    case "user":
      if (peerMessage(m.text)) return <PeerRow id={m.id} at={m.at} onOpenPath={props.onOpenPath} p={peerMessage(m.text)!} />;
      return (
        <div className="chat-r chat-turn">
          <div className={"chat-msg " + m.role} data-id={m.id}>
            <LinkedText text={m.text} />
          </div>
          {props.actions ? <div className="chat-c3 chat-acts">
            {props.actions}
            <time className="chat-when">{clockTime(m.at)}</time>
          </div> : <When at={m.at} />}
        </div>
      );
    case "assistant":
      return <AssistantText id={m.id} at={m.at} text={m.text} onOpenPath={props.onOpenPath} actions={props.actions} />;
    case "tool":
      return (
        <ol className="chat-tl chat-tight">
          <ToolRow m={m} onOpenPath={props.onOpenPath} />
        </ol>
      );
    case "shell":
      return (
        <div className="chat-r chat-turn">
          <div className={"chat-msg " + m.role} data-id={m.id}>
            <div className="chat-shell-input">! {m.input}</div>
            {m.output !== undefined && <pre>{m.output}</pre>}
          </div>
          <When at={m.at} />
        </div>
      );
    case "visual":
      return (
        <div className="chat-r">
          <div className={"chat-msg " + m.role} data-id={m.id}>
            {m.gone ? (
              <div className="chat-card gone">
                <span className="chat-card-title">{m.title}</span>
                <span className="chat-card-note">No longer kept</span>
              </div>
            ) : (
              <button className="chat-card" title="Open it in a tab" onClick={() => props.onOpenVisual(m.visual, m.title)}>
                <span className="chat-card-title">{m.title}</span>
              </button>
            )}
          </div>
        </div>
      );
    case "file":
      return <ChatFile m={m} />;
    case "notice":
      // A message from another session or background task folds like Claude's teammate messages; a switch divider
      // marks an explicit model/tool swap; an error is one quiet line.
      if (m.kind === "peer") return <PeerRow id={m.id} at={m.at} onOpenPath={props.onOpenPath} p={{ label: m.text, body: m.body ?? "", markdown: true }} />;
      if (m.kind === "switch") {
        if (m.inPlace) {
          return (
            <div className="chat-r chat-day">
              <div className="chat-switch-inline" data-id={m.id}>
                {m.text}
              </div>
            </div>
          );
        }
        return (
          <div className="chat-r chat-day">
            <div className="chat-sep chat-switch-divider" data-id={m.id}>
              <span>{m.text}</span>
              {m.file && props.onOpenPath && (
                <button type="button" className="chat-switch-file" onClick={() => props.onOpenPath?.(m.file!)}>
                  View handoff
                </button>
              )}
            </div>
          </div>
        );
      }
      return (
        <div className="chat-r chat-turn">
          <div className="chat-msg notice" data-id={m.id} role="note">
            {m.text}
          </div>
          <When at={m.at} />
        </div>
      );
    case "compacted":
      return (
        <div className="chat-r chat-day">
          <div className={"chat-msg " + m.role + " chat-sep"} data-id={m.id}>
            Session compacted
          </div>
        </div>
      );
  }
});

function ChatFile({ m }: { m: Extract<ChatMessage, { role: "file" }> }) {
  const box = useRef<HTMLDivElement>(null);
  const src = m.image && !m.gone ? m.file : null;
  useChatImages(box, src);
  return (
    <div className="chat-r">
      <div className="chat-msg file" ref={box} data-id={m.id} title={m.file}>
        <span className="chat-file-name">{m.name}</span>
        {src && <img data-blimp-src={src} alt={m.name} draggable={false} />}
      </div>
    </div>
  );
}

// The Markdown cache is shared by servers. Only the mounted message owns its authenticated
// image reads and blob URLs, and hidden threads wait until they scroll into view.
const imageReads = limiter(4);

function useChatImages(box: RefObject<HTMLDivElement | null>, content: string | null) {
  const { api, dir } = useContext(LinksContext).images ?? {};
  useEffect(() => {
    if (!content || !box.current) return;
    const images = box.current.querySelectorAll<HTMLImageElement>("img[data-blimp-src]");
    if (!images.length) return;
    const ac = new AbortController();
    const urls: string[] = [];
    const notes: Text[] = [];
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      for (const img of images) {
        const unavailable = () => {
          if (ac.signal.aborted || img.hidden) return;
          img.hidden = true;
          const note = document.createTextNode(img.alt ? `Image unavailable (${img.alt})` : "Image unavailable");
          notes.push(note);
          img.after(note);
        };
        void imageReads(async () => {
          if (ac.signal.aborted) return;
          const blob = await api?.chatImage(img.dataset.blimpSrc!, dir ?? "", ac.signal);
          if (!blob) return unavailable();
          if (ac.signal.aborted) return;
          const url = URL.createObjectURL(blob);
          urls.push(url);
          img.onerror = unavailable;
          img.src = url;
        }).catch(unavailable);
      }
    });
    seen.observe(box.current);
    return () => {
      ac.abort();
      seen.disconnect();
      for (const img of images) {
        img.onerror = null;
        img.removeAttribute("src");
        img.hidden = false;
      }
      for (const note of notes) note.remove();
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [box, content, api, dir]);
}

// A message's time, in the margin.
function When(props: { at: number }) {
  return props.at ? <time className="chat-c3 chat-when">{clockTime(props.at)}</time> : <span className="chat-c3" />;
}

// Claude's text, and in the margin beside it, shown on hover or keyboard focus: Copy (as it reads) and Copy as
// Markdown (as Claude wrote it), then its time.
function AssistantText(props: { id: string; at: number; text: string; onOpenPath?: (path: string) => void; actions?: ReactNode }) {
  const body = useRef<HTMLDivElement>(null);
  const [failedLink, setFailedLink] = useState("");
  const [copied, setCopied] = useState<"text" | "md" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1200);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = (what: "text" | "md") => {
    const s = what === "md" ? props.text : (body.current?.innerText ?? props.text);
    void navigator.clipboard.writeText(s).then(
      () => setCopied(what),
      () => {},
    );
  };
  return (
    <div className="chat-r chat-reply">
      <MarkdownText className="chat-msg assistant" id={props.id} text={props.text} chat ref={body} onOpenPath={props.onOpenPath} onLinkError={setFailedLink} />
      <div className="chat-c3 chat-acts">
        {props.actions}
        <button type="button" aria-label="Copy" title="Copy" onClick={() => copy("text")}>
          <Icon name={copied === "text" ? "check" : "copy"} />
        </button>
        <button type="button" aria-label="Copy as Markdown" title="Copy as Markdown" onClick={() => copy("md")}>
          <Icon name={copied === "md" ? "check" : "md"} />
        </button>
        {props.at > 0 && <time className="chat-when">{clockTime(props.at)}</time>}
      </div>
      {failedLink && <div className="chat-msg chat-error" role="alert">Couldn’t open {failedLink}</div>}
    </div>
  );
}

// A session's state mark (StateMark's, as markup), for a chip built outside React.
function markHtml(mark: Mark): string {
  if (mark === "waiting") return '<span class="ask" aria-hidden="true">?</span>';
  if (mark === "unread") return '<span class="unread-dot"></span>';
  if (mark === "working") return '<span class="state-working"><span class="state-dot"></span></span>';
  return '<span class="state-dot"></span>';
}

const STARTABLE_LANGS = new Set(["", "text", "txt", "plain", "plaintext", "md", "markdown"]);

export function isStartableCodeLang(lang: string): boolean {
  return STARTABLE_LANGS.has(lang.trim().toLowerCase());
}

// Stage 1 of chat decoration: wrap each code block in a frame with its language and Copy (plus Start with on
// plain/text/Markdown blocks). Labels and button words are drawn by CSS, so they're never part of selected text.
export function decorateCode(html: string): string {
  if (!html.includes("<pre") && !html.includes("<code")) return html;
  const t = document.createElement("template");
  t.innerHTML = html;
  // A reply can refer to an attachment by just its name in backticks.
  for (const code of t.content.querySelectorAll("code")) {
    if (code.closest("pre, a, button") || code.children.length) continue;
    const name = code.textContent ?? "";
    if (!/^[\p{L}\p{N}_.+@/-]+$/u.test(name) || name.startsWith("//")) continue;
    if (!isImage(name) && !/\.(mp4|pdf|md|markdown|html?|txt|csv)$/i.test(name)) continue;
    const a = document.createElement("a");
    a.className = "chat-inline-file";
    a.setAttribute("href", name);
    code.replaceWith(a);
    a.append(code);
  }
  for (const pre of t.content.querySelectorAll("pre")) {
    const fig = document.createElement("figure");
    fig.className = "chat-code";
    const head = document.createElement("div");
    head.className = "chat-code-head";
    const lang = codeLabel(pre.querySelector("code")?.className ?? "");
    head.dataset.lang = lang;
    const actions = document.createElement("span");
    actions.className = "chat-code-actions";
    if (isStartableCodeLang(lang)) {
      const start = document.createElement("button");
      start.type = "button";
      start.className = "chat-start";
      start.setAttribute("aria-label", "Start new session with model");
      start.setAttribute("aria-haspopup", "menu");
      start.innerHTML = CHEVRON_DOWN_SVG;
      actions.append(start);
    }
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "chat-copy";
    copy.setAttribute("aria-label", "Copy code");
    copy.innerHTML = COPY_SVG;
    actions.append(copy);
    head.append(actions);
    pre.replaceWith(fig);
    fig.append(head, pre);
  }
  return t.innerHTML;
}

// A bare filename may be several folders deep. Use the most recent explicit link in
// this conversation, never one in a different tab or a later reply.
function inlineFilePath(a: Element, name: string): string {
  if (name.includes("/")) return name;
  const chat = a.closest(".chat-items, .ch-feed-inner");
  if (!chat) return name;
  let path = name;
  for (const link of chat.querySelectorAll(".chat-msg.assistant a[href]")) {
    if (link === a) break;
    if (link.classList.contains("chat-inline-file")) continue;
    const candidate = chatFilePath(link.getAttribute("href")!);
    if (candidate && baseName(candidate) === name) path = candidate;
  }
  return path;
}

function chipTitle(label: string): string {
  return `Open ${label}`;
}

function buildSessionChip(name: string, links: ChatLinks): HTMLButtonElement {
  const label = links.title(name);
  const mark = links.mark(name);
  const harness = links.harness?.(name);
  const logoSvg = harnessLogoSvg(harness, 12);
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "chat-sess";
  chip.dataset.session = name;
  chip.title = chipTitle(label);
  if (logoSvg && harness) {
    const logo = document.createElement("span");
    logo.className = `chat-sess-logo harness-${harness}`;
    logo.setAttribute("aria-hidden", "true");
    logo.innerHTML = logoSvg;
    chip.append(logo);
    if (mark !== "idle") {
      const m = document.createElement("span");
      m.innerHTML = markHtml(mark);
      if (m.firstElementChild) chip.append(m.firstElementChild);
    }
  } else {
    chip.innerHTML = markHtml(mark);
  }
  const text = document.createElement("span");
  text.className = "chat-sess-label";
  text.textContent = label;
  chip.append(text);
  return chip;
}

// Stage 2 of chat decoration: inline <code> refs explicitly prefixed with "^" and whole-word session names outside
// code and links become chips that open that session. Built with DOM calls on already-sanitized HTML: no text becomes markup.
export function decorateLinks(html: string, names: string[], links: ChatLinks): string {
  if (!names.length) return html;
  const t = document.createElement("template");
  t.innerHTML = html;
  let changed = false;

  // Pass 1: inline <code> elements explicitly marked with "^" (e.g. `^blimp-235356` or ^`blimp-235356`).
  // Plain code spans like `blimp-235356` without "^" stay code.
  for (const code of [...t.content.querySelectorAll("code")]) {
    if (code.closest("pre, a, button") || code.children.length > 0) continue;
    const exact = exactSessionName(code.textContent ?? "", names);
    if (!exact) continue;
    if (!exact.hadCaret) {
      const prev = code.previousSibling?.nodeType === 3 ? (code.previousSibling as Text) : null;
      if (!prev || !hasTrailingStandaloneCaret(prev.data)) continue;
      prev.data = prev.data.slice(0, -1);
    }
    code.replaceWith(buildSessionChip(exact.name, links));
    changed = true;
  }

  // Pass 2: plain text nodes outside code, pre, a, button.
  const walker = document.createTreeWalker(t.content, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (!n.parentElement?.closest("code, pre, a, button")) texts.push(n as Text);
  for (const node of texts) {
    const s = node.data;
    const found = findSessionNames(s, names);
    if (!found.length) continue;
    changed = true;
    const frag = document.createDocumentFragment();
    let at = 0;
    for (const f of found) {
      if (f.start > at) frag.append(s.slice(at, f.start));
      frag.append(buildSessionChip(f.name, links));
      at = f.end;
    }
    if (at < s.length) frag.append(s.slice(at));
    node.replaceWith(frag);
  }
  return changed ? t.innerHTML : html;
}

// Markdown (Claude's text, a plan to approve): the plain text until it's ready (or if it can't be rendered), then
// the sanitized HTML. chat: with the chat's code frames (decorateCode) and session chips (decorateLinks).
export function MarkdownText(props: {
  className: string;
  id?: string;
  text: string;
  chat?: boolean;
  ref?: Ref<HTMLDivElement>;
  onOpenPath?: (path: string) => void;
  onLinkError?: (url: string) => void;
}) {
  const cached = readMdCache(props.text);
  const [parsed, setParsed] = useState<{ text: string; html: string } | null>(() =>
    cached ? { text: props.text, html: cached.sanitized } : null,
  );
  const html = cached ? cached.sanitized : parsed?.text === props.text ? parsed.html : null;
  const links = useContext(LinksContext);
  useEffect(() => {
    if (readMdCache(props.text)) return;
    const ac = new AbortController();
    parsing(() => (ac.signal.aborted ? Promise.reject(new DOMException("Aborted", "AbortError")) : parseMarkdown(props.text, ac.signal)))
      .then((raw) => DOMPurify.sanitize(raw, PURIFY))
      .then(
        (h) => {
          if (ac.signal.aborted) return;
          writeMdCache(props.text, h);
          setParsed({ text: props.text, html: h });
        },
        () => !ac.signal.aborted && setParsed(null),
      );
    return () => ac.abort();
  }, [props.text]);
  const framedHtml = useMemo(() => {
    if (html === null || !props.chat) return html;
    const entry = mdCache.get(props.text);
    if (entry?.framed !== undefined) return entry.framed;
    const framed = decorateCode(html);
    if (entry) entry.framed = framed;
    return framed;
  }, [html, props.chat, props.text]);
  const matchedNames = useMemo(() => {
    if (framedHtml === null || !props.chat || !links.names.length) return [];
    return links.names.filter((name) => framedHtml.includes(name));
  }, [framedHtml, props.chat, links.names]);
  const relevantLinksKey =
    framedHtml !== null && props.chat && matchedNames.length > 0
      ? matchedNames.map((n) => `${n}\0${links.mark(n)}\0${links.title(n)}\0${links.harness?.(n) ?? ""}`).join("\n")
      : "";
  const shown = useMemo(
    () => (framedHtml !== null && props.chat && relevantLinksKey ? decorateLinks(framedHtml, matchedNames, links) : framedHtml),
    [framedHtml, props.chat, relevantLinksKey],
  );
  const box = useRef<HTMLDivElement>(null);
  useImperativeHandle(props.ref, () => box.current!, []);
  useChatImages(box, shown);
  if (shown === null)
    return (
      <div className={props.className + " plain"} data-id={props.id} ref={box}>
        {props.text}
      </div>
    );
  return (
    <div
      className={props.className + (links.startWith ? " can-start" : "")}
      data-id={props.id}
      ref={box}
      dangerouslySetInnerHTML={{ __html: shown }}
      onClick={(e) => {
        const el = e.target as Element | null;
        const start = el?.closest<HTMLButtonElement>(".chat-start");
        if (start) {
          e.stopPropagation();
          const code = start.closest(".chat-code")?.querySelector("pre")?.textContent ?? "";
          links.startWith?.(code, start);
          return;
        }
        const copy = el?.closest<HTMLButtonElement>(".chat-copy");
        if (copy) {
          const code = copy.closest(".chat-code")?.querySelector("pre")?.textContent ?? "";
          void navigator.clipboard.writeText(code).then(
            () => {
              copy.dataset.copied = "";
              setTimeout(() => delete copy.dataset.copied, 1200);
            },
            () => {},
          );
          return;
        }
        const chip = el?.closest<HTMLElement>(".chat-sess");
        if (chip?.dataset.session) {
          e.stopPropagation();
          links.open(chip.dataset.session);
          return;
        }
        const a = el?.closest("a");
        if (!a) return;
        e.preventDefault();
        e.stopPropagation();
        const href = a.getAttribute("href") ?? "";
        const path = chatFilePath(href);
        props.onLinkError?.("");
        if (path) props.onOpenPath?.(a.classList.contains("chat-inline-file") ? inlineFilePath(a, path) : path);
        else openWebLink(href, props.onLinkError);
      }}
    />
  );
}

function SessionChip(props: { name: string; links: ChatLinks }) {
  const { name, links } = props;
  const mark = links.mark(name);
  const label = links.title(name);
  const harness = links.harness?.(name);
  const hasLogo = !!harness && harness !== "custom";
  return (
    <button
      type="button"
      className="chat-sess"
      data-session={name}
      title={chipTitle(label)}
      onClick={(e) => {
        e.stopPropagation();
        links.open(name);
      }}
    >
      {hasLogo && (
        <span className={`chat-sess-logo harness-${harness}`} aria-hidden>
          <HarnessLogo harness={harness} size={12} />
        </span>
      )}
      {mark === "waiting" ? (
        <span className="ask" aria-hidden>
          ?
        </span>
      ) : mark === "unread" ? (
        <span className="unread-dot" />
      ) : mark === "working" ? (
        <span className="state-working">
          <span className="state-dot" />
        </span>
      ) : !hasLogo ? (
        <span className="state-dot" />
      ) : null}
      <span className="chat-sess-label">{label}</span>
    </button>
  );
}

// Plain text with inline session references (`^name`, `name`, or `^<sessionId>`) rendered as clickable chips.
export function LinkedText(props: { text: string }) {
  const links = useContext(LinksContext);
  if (!links.names.length || !props.text) return <>{props.text}</>;
  const found = findSessionNames(props.text, links.names);
  if (!found.length) return <>{props.text}</>;
  const parts: ReactNode[] = [];
  let at = 0;
  for (let i = 0; i < found.length; i++) {
    const f = found[i];
    if (f.start > at) parts.push(props.text.slice(at, f.start));
    parts.push(<SessionChip key={`${i}:${f.start}:${f.name}`} name={f.name} links={links} />);
    at = f.end;
  }
  if (at < props.text.length) parts.push(props.text.slice(at));
  return <>{parts}</>;
}

// A session named in a line the chat draws itself (a peer message's): a chip when it's in the app's list, else
// its name as text.
function SessionName(props: { name: string }) {
  const links = useContext(LinksContext);
  if (!links.names.includes(props.name)) return <span className="chat-peer-name">{props.name}</span>;
  return <SessionChip name={props.name} links={links} />;
}

// A tool call on the rail: its icon, then one plain line, its title (a command's description) when it has one, else
// its summary with a command's text plain (lib/chatrows.ts didWords); a failed one in the error colour with the
// word "Failed". A click shows what went in and what came out (or an inline diff preview for edit/write steps).
function ToolRow(props: { m: Tool; onOpenPath?: (path: string) => void }) {
  const { m } = props;
  const [open, setOpen] = useState(false);
  const dur = m.doneAt && m.at && m.doneAt > m.at ? formatDuration(m.doneAt - m.at) : null;
  const hasDiffStats = !!m.diff && (m.diff.added > 0 || m.diff.removed > 0);
  return (
    <li className={"chat-r chat-msg tool" + (m.error ? " error" : "")} data-id={m.id}>
      <span className="chat-rail chat-node">
        <Icon name={toolIcon(m.name, m.error)} />
      </span>
      <div className="chat-step-wrap">
        <button className={"chat-step" + (m.error ? " error" : "")} aria-expanded={open} title={m.name} onClick={() => setOpen(!open)}>
          <span className="chat-tool-summary">{didWords(m)}</span>
          {hasDiffStats && (
            <span className="chat-step-diff">
              {m.diff!.added > 0 && <span className="plus">+{m.diff!.added}</span>}
              {m.diff!.removed > 0 && <span className="minus">−{m.diff!.removed}</span>}
            </span>
          )}
          {m.error && <span className="chat-step-detail">Failed</span>}
          {dur && <span className="chat-step-dur">{dur}</span>}
        </button>
        {open && (
          <div className="chat-tool-body">
            {m.diff ? (
              <>
                <DiffBlock diffs={[m.diff]} onOpenPath={props.onOpenPath} />
                {m.error && m.output !== undefined && <pre className="chat-tool-output">{m.output}</pre>}
              </>
            ) : (
              <>
                <pre>{m.input}</pre>
                {m.output !== undefined && <pre className="chat-tool-output">{m.output}</pre>}
              </>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

// A run of tool calls as one line on the rail: "9 steps", what they did in a few words, and how many failed; a
// click opens them as a timeline. Keyed by its first tool's id, it stays open or closed while the run grows.
export const StepsRow = memo(function StepsRow(props: { tools: Tool[]; onOpenPath?: (path: string) => void }) {
  const { tools } = props;
  const [open, setOpen] = useState(false);
  const failed = tools.filter((t) => t.error).length;
  const totalDur = tools.reduce((acc, t) => (t.doneAt && t.at && t.doneAt > t.at ? acc + (t.doneAt - t.at) : acc), 0);
  return (
    <div className="chat-msg steps chat-tight" data-id={tools[0].id}>
      <button className={"chat-r chat-fold" + (open ? " open" : "")} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="chat-rail chat-node">
          <Icon name="chev" className="chat-chev" />
        </span>
        <span className="chat-sum">
          <span className="chat-tool-summary">{tools.length} steps</span>
          <span className="chat-faint">{stepsWords(tools)}</span>
          {totalDur > 0 && <span className="chat-steps-dur">· {formatDuration(totalDur)}</span>}
          {failed > 0 && <span className="chat-steps-failed">· {failed} failed</span>}
        </span>
      </button>
      {open && (
        <ol className="chat-tl chat-steps-body">
          {tools.map((t) => (
            <ToolRow key={t.id} m={t} onOpenPath={props.onOpenPath} />
          ))}
        </ol>
      )}
    </div>
  );
});

// A message from another Claude session (lib/chatrows.ts peerMessage): one folded line on the rail, "Message from"
// and the session (a chip when it's in the app's list), its length; a click shows what it said, its result as
// Markdown when it sent one.
function PeerRow(props: { id: string; at: number; onOpenPath?: (path: string) => void; p: { from?: string; label?: string; body: string; markdown: boolean } }) {
  const { p } = props;
  const [open, setOpen] = useState(false);
  const lines = p.body.split("\n").filter((l) => l.trim()).length;
  return (
    <div className="chat-msg peer chat-tight" data-id={props.id}>
      <div className={"chat-r chat-fold" + (open ? " open" : "")} onClick={() => setOpen(!open)}>
        <span className="chat-rail chat-node">
          <Icon name="msg" />
        </span>
        <span className="chat-sum">
          <button
            type="button"
            className="chat-tool chat-tool-summary"
            aria-expanded={open}
            onClick={(e) => {
              e.stopPropagation();
              setOpen(!open);
            }}
          >
            {p.from ? "Message from" : p.label || "Message from another session"}
          </button>
          {p.from && <SessionName name={p.from} />}
          <span className="chat-faint">{lines === 1 ? "1 line" : `${lines} lines`}</span>
          <Icon name="chev" className="chat-chev small" />
        </span>
        <When at={props.at} />
      </div>
      {open && (
        <div className="chat-r">
          {p.markdown ? <MarkdownText className="chat-msg assistant chat-peer-body" text={p.body} chat onOpenPath={props.onOpenPath} /> : <div className="chat-peer-body plain">{p.body}</div>}
        </div>
      )}
    </div>
  );
}
