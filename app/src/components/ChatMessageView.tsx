import { memo, useEffect, useState } from "react";
import DOMPurify from "dompurify";
import type { ChatMessage } from "../lib/chat";
import { peerMessage } from "../lib/chatrows";
import { limiter } from "../lib/gallery";
import { openWebLink } from "../lib/links";
import { parseMarkdown } from "../lib/markdown";
import { PURIFY } from "./FileViews";

// Each Markdown parse is a worker of its own (lib/markdown.ts); a history of 200 messages would start 100 at once.
const parsing = limiter(4);

// One message of the chat socket's (lib/chat.ts), by role. Your words are plain text; Claude's are Markdown,
// sanitized as the files pane's preview is (FileViews.tsx), and a link in them opens only if it's a web link.
export const ChatMessageView = memo(function ChatMessageView(props: { m: ChatMessage; onOpenVisual: (id: string, title: string) => void; fileUrl: (path: string) => string | null }) {
  const { m } = props;
  switch (m.role) {
    case "user":
      if (peerMessage(m.text)) return <PeerRow id={m.id} text={m.text} />;
      return (
        <div className={"chat-msg " + m.role} data-id={m.id}>
          {m.text}
        </div>
      );
    case "assistant":
      return <AssistantText id={m.id} text={m.text} />;
    case "tool":
      return <ToolRow m={m} />;
    case "shell":
      return (
        <div className={"chat-msg " + m.role} data-id={m.id}>
          <div className="chat-shell-input">! {m.input}</div>
          {m.output !== undefined && <pre>{m.output}</pre>}
        </div>
      );
    case "visual":
      return (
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
      );
    case "file": {
      const url = m.image && !m.gone ? props.fileUrl(m.file) : null;
      return (
        <div className={"chat-msg " + m.role} data-id={m.id} title={m.file}>
          <span className="chat-file-name">{m.name}</span>
          {url && <img src={url} alt={m.name} draggable={false} />}
        </div>
      );
    }
    case "compacted":
      return (
        <div className={"chat-msg " + m.role} data-id={m.id}>
          Session compacted
        </div>
      );
  }
});

// Claude's text.
function AssistantText(props: { id: string; text: string }) {
  return <MarkdownText className="chat-msg assistant" id={props.id} text={props.text} />;
}

// Markdown (Claude's text, a plan to approve): the plain text until it's ready (or if it can't be rendered), then
// the sanitized HTML.
export function MarkdownText(props: { className: string; id?: string; text: string }) {
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    parsing(() => (ac.signal.aborted ? Promise.reject(new DOMException("Aborted", "AbortError")) : parseMarkdown(props.text, ac.signal)))
      .then((raw) => DOMPurify.sanitize(raw, PURIFY))
      .then(
        (h) => !ac.signal.aborted && setHtml(h),
        () => !ac.signal.aborted && setHtml(null),
      );
    return () => ac.abort();
  }, [props.text]);
  if (html === null)
    return (
      <div className={props.className + " plain"} data-id={props.id}>
        {props.text}
      </div>
    );
  return (
    <div
      className={props.className}
      data-id={props.id}
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(e) => {
        const a = (e.target as HTMLElement).closest("a");
        if (!a) return;
        e.preventDefault();
        openWebLink(a.getAttribute("href") ?? "");
      }}
    />
  );
}

// A tool call: its title (a command's description) when it has one, else its one-line summary; a click shows what went in and what came out.
function ToolRow(props: { m: Extract<ChatMessage, { role: "tool" }> }) {
  const { m } = props;
  const [open, setOpen] = useState(false);
  return (
    <div className={"chat-msg tool" + (m.error ? " error" : "")} data-id={m.id}>
      <button className={"chat-tool" + (m.error ? " error" : "")} aria-expanded={open} title={m.name} onClick={() => setOpen(!open)}>
        <span className={"tree-twisty" + (open ? " open" : "")}>›</span>
        <span className="chat-tool-summary">{m.title || m.summary}</span>
      </button>
      {open && (
        <div className="chat-tool-body">
          <pre>{m.input}</pre>
          {m.output !== undefined && <pre className="chat-tool-output">{m.output}</pre>}
        </div>
      )}
    </div>
  );
}

// A run of tool calls as one line ("9 steps", and how many failed); a click shows each one's row. Keyed by its first
// tool's id, it stays open or closed while the run grows.
export function StepsRow(props: { tools: Extract<ChatMessage, { role: "tool" }>[] }) {
  const { tools } = props;
  const [open, setOpen] = useState(false);
  const failed = tools.filter((t) => t.error).length;
  return (
    <div className="chat-msg steps" data-id={tools[0].id}>
      <button className="chat-tool" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={"tree-twisty" + (open ? " open" : "")}>›</span>
        <span className="chat-tool-summary">
          {tools.length} steps{failed > 0 && <span className="chat-steps-failed"> · {failed} failed</span>}
        </span>
      </button>
      {open && (
        <div className="chat-steps-body">
          {tools.map((t) => (
            <ToolRow key={t.id} m={t} />
          ))}
        </div>
      )}
    </div>
  );
}

// A message from another Claude session (lib/chatrows.ts peerMessage): one folded line, like a tool's; a click shows
// what it said, its result as Markdown when it sent one.
function PeerRow(props: { id: string; text: string }) {
  const p = peerMessage(props.text)!;
  const [open, setOpen] = useState(false);
  return (
    <div className="chat-msg peer" data-id={props.id}>
      <button className="chat-tool" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={"tree-twisty" + (open ? " open" : "")}>›</span>
        <span className="chat-tool-summary">{p.from ? `Message from ${p.from}` : "Message from another session"}</span>
      </button>
      {open && (p.markdown ? <MarkdownText className="chat-msg assistant chat-peer-body" text={p.body} /> : <div className="chat-tool-body"><pre>{p.body}</pre></div>)}
    </div>
  );
}
