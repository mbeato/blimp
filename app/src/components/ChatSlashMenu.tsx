import { useEffect, useRef } from "react";
import type { ChatCommand } from "../lib/api";

export function ChatSlashMenu(props: {
  items: ChatCommand[];
  active: number;
  loading?: boolean;
  onHover: (index: number) => void;
  onPick: (item: ChatCommand) => void;
}) {
  const activeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [props.active, props.items.length]);

  const commands = props.items.filter((i) => i.group === "command");
  const skills = props.items.filter((i) => i.group === "skill");

  const renderItem = (item: ChatCommand, idx: number) => {
    const on = idx === props.active;
    return (
      <button
        key={`${item.group}:${item.name}`}
        ref={on ? activeRef : undefined}
        type="button"
        role="option"
        aria-selected={on}
        className={"chat-mention-item chat-slash-item" + (on ? " on" : "")}
        onMouseDown={(e) => e.preventDefault()}
        onMouseEnter={() => props.onHover(idx)}
        onClick={() => props.onPick(item)}
      >
        <span className="chat-slash-name">/{item.name}</span>
        {item.description && <span className="sub">{item.description}</span>}
        {item.source === "project" && <span className="chat-slash-tag">{item.source}</span>}
        {on && <kbd aria-hidden="true">⏎</kbd>}
      </button>
    );
  };

  return (
    <div className="chat-mention chat-slash" role="listbox" aria-label="Commands">
      {props.items.length === 0 ? (
        <div className="chat-mention-empty">{props.loading ? "Loading commands…" : "No matching commands"}</div>
      ) : (
        <>
          {commands.length > 0 && (
            <>
              <h4>Commands</h4>
              {commands.map((item, i) => renderItem(item, i))}
            </>
          )}
          {skills.length > 0 && (
            <>
              <h4>Skills</h4>
              {skills.map((item, i) => renderItem(item, commands.length + i))}
            </>
          )}
        </>
      )}
    </div>
  );
}
