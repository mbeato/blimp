import { useEffect, useRef } from "react";
import type { Harness, Session } from "../lib/api";
import type { MentionTrigger } from "../lib/chatrules";
import { baseName } from "../lib/files";
import { fuzzyFilter } from "../lib/fuzzy";
import { sessionTitle } from "../lib/sessions";
import { Icon } from "./ChatIcons";
import type { Mark } from "./ChatMessageView";
import { HarnessLogo } from "./HarnessLogo";

export type MentionItem = {
  kind: "session" | "file" | "person" | "model";
  key: string;
  label: string;
  sub?: string;
  insert: string;
  mark?: Mark;
  harness?: Harness;
};

export function buildMentionItems(
  trigger: MentionTrigger,
  query: string,
  sessions: Session[],
  currentSessionName: string,
  files: string[],
  markOf: (s: Session) => Mark,
): MentionItem[] {
  if (trigger === "^") {
    const otherSessions = sessions.filter((s) => !s.coordinator && s.name !== currentSessionName);
    const matchedSessions = fuzzyFilter(otherSessions, query, (s) => `${sessionTitle(s)} ${s.name}`, 8);
    return matchedSessions.map((s) => {
      const title = sessionTitle(s);
      const harness = s.harness ?? s.pill?.harness;
      return {
        kind: "session",
        key: `session:${s.name}`,
        label: title,
        sub: title !== s.name ? s.name : undefined,
        insert: `^${s.name}`,
        mark: markOf(s),
        ...(harness ? { harness } : {}),
      };
    });
  }

  const matchedFiles = fuzzyFilter(files, query, (f) => f, 8);
  return matchedFiles.map((f) => {
    const slash = f.lastIndexOf("/");
    return {
      kind: "file",
      key: `file:${f}`,
      label: baseName(f),
      sub: slash > 0 ? f.slice(0, slash) : undefined,
      insert: `@${f}`,
    };
  });
}

function SessionMark(props: { mark?: Mark }) {
  if (props.mark === "waiting") {
    return (
      <span className="ask" aria-hidden>
        ?
      </span>
    );
  }
  if (props.mark === "unread") return <span className="unread-dot" />;
  if (props.mark === "working") {
    return (
      <span className="state-working">
        <span className="state-dot" />
      </span>
    );
  }
  return <span className="state-dot" />;
}

export function ChatMention(props: {
  trigger?: MentionTrigger;
  items: MentionItem[];
  active: number;
  loading?: boolean;
  onHover: (index: number) => void;
  onPick: (item: MentionItem) => void;
}) {
  const activeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [props.active, props.items.length]);

  const people = props.items.filter(i => i.kind === "person");
  const models = props.items.filter(i => i.kind === "model");
  const sessions = props.items.filter((i) => i.kind === "session");
  const files = props.items.filter((i) => i.kind === "file");

  const renderItem = (item: MentionItem, idx: number) => {
    const on = idx === props.active;
    return (
      <button
        key={item.key}
        ref={on ? activeRef : undefined}
        type="button"
        role="option"
        aria-selected={on}
        className={"chat-mention-item" + (on ? " on" : "")}
        onMouseDown={(e) => e.preventDefault()}
        onMouseEnter={() => props.onHover(idx)}
        onClick={() => props.onPick(item)}
      >
        <span className="chat-mention-mk">
          {item.kind === "person" ? "@" : item.kind === "session" || item.kind === "model" ? (
            item.harness && item.harness !== "custom" ? (
              <span className={`chat-mention-logo harness-${item.harness}`} aria-hidden>
                <HarnessLogo harness={item.harness} size={13} />
              </span>
            ) : (
              <SessionMark mark={item.mark} />
            )
          ) : (
            <Icon name="read" />
          )}
        </span>
        <span className="chat-mention-label">{item.label}</span>
        {item.sub && <span className="sub">{item.sub}</span>}
        {on && <kbd aria-hidden="true">⏎</kbd>}
      </button>
    );
  };

  return (
    <div
      className="chat-mention"
      role="listbox"
      aria-label={props.trigger === "^" ? "Sessions" : people.length || models.length ? "Mention" : "Files"}
    >
      {props.items.length === 0 ? (
        <div className="chat-mention-empty">
          {props.loading
            ? "Loading files…"
            : props.trigger === "^"
              ? "No matching sessions"
              : props.trigger === "@"
                ? "No matching files"
                : "No matches"}
        </div>
      ) : (
        <>
          {people.length > 0 && <><h4>People</h4>{people.map(renderItem)}</>}
          {models.length > 0 && <><h4>Model</h4>{models.map((item, i) => renderItem(item, people.length + i))}</>}
          {sessions.length > 0 && (
            <>
              <h4>Sessions</h4>
              {sessions.map((item, i) => renderItem(item, i))}
            </>
          )}
          {files.length > 0 && (
            <>
              <h4>Files</h4>
              {files.map((item, i) => renderItem(item, people.length + models.length + sessions.length + i))}
            </>
          )}
        </>
      )}
    </div>
  );
}
