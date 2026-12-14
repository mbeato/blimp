import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

// Look in the rendered messages, leaving the Markdown, selection and composer untouched.
function findText(list: HTMLElement, query: string) {
  const matches: Range[] = [];
  if (!query) return matches;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  const walker = document.createTreeWalker(list, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement?.closest(".chat-msg") || node.parentElement.closest("button, [hidden], svg")) continue;
    for (const match of (node.nodeValue ?? "").matchAll(pattern)) {
      const range = document.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      matches.push(range);
    }
  }
  return matches;
}

export function ConversationFind({ list, messages }: { list: RefObject<HTMLDivElement | null>; messages: unknown[] }) {
  const [query, setQuery] = useState<string | null>(null);
  const [matches, setMatches] = useState<Range[]>([]);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.shiftKey || e.altKey || e.ctrlKey || e.key.toLowerCase() !== "f") return;
      if (e.defaultPrevented || (e.target as Element)?.closest?.(".monaco-editor, .dialog, .xterm, .page-keys")) return;
      e.preventDefault();
      if (input.current) input.current.select();
      else {
        previous.current = document.activeElement as HTMLElement;
        setQuery("");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  useLayoutEffect(() => {
    if (query === null) return;
    const found = list.current && query ? findText(list.current, query) : [];
    setMatches(found);
    setIndex((i) => Math.min(i, Math.max(0, found.length - 1)));
    if (!found.length || !CSS.highlights) return;
    CSS.highlights.set("chat-find", new Highlight(...found));
    return () => { CSS.highlights.delete("chat-find"); };
  }, [list, query, messages]);

  useLayoutEffect(() => {
    const active = matches[index];
    const el = list.current;
    if (!active || !el) return;
    const rect = active.getBoundingClientRect();
    el.scrollTop += rect.top - el.getBoundingClientRect().top - el.clientHeight / 2;
    if (CSS.highlights) {
      CSS.highlights.set("chat-current", new Highlight(active));
      return () => { CSS.highlights.delete("chat-current"); };
    }
    const parent = active.startContainer.parentElement;
    parent?.classList.add("chat-find-current");
    return () => parent?.classList.remove("chat-find-current");
  }, [list, index, matches]);

  if (query === null) return null;
  const step = (by: number) => matches.length && setIndex((i) => (i + by + matches.length) % matches.length);
  const close = () => {
    setMatches([]);
    setQuery(null);
    previous.current?.focus({ preventScroll: true });
  };
  return (
    <div role="search" className="conversation-find" onKeyDown={(e) => {
      if (e.key === "Escape") close();
      else if (e.key === "Enter" && e.target === input.current) step(e.shiftKey ? -1 : 1);
      else return;
      e.preventDefault();
      e.stopPropagation();
    }}>
      <input ref={input} autoFocus aria-label="Find in conversation" value={query} placeholder="Find in conversation"
        onChange={(e) => { setQuery(e.target.value); setIndex(0); }} />
      <span role="status">{!query ? "" : matches.length ? (index + 1) + " of " + matches.length : "No matches"}</span>
      <button type="button" disabled={!matches.length} aria-label="Previous match" onClick={() => step(-1)}>↑</button>
      <button type="button" disabled={!matches.length} aria-label="Next match" onClick={() => step(1)}>↓</button>
      <button type="button" aria-label="Close find" onClick={close}>×</button>
    </div>
  );
}
