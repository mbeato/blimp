import type { View } from "../lib/chatview";

// Chat | Terminal, at the right end of the strip above an agent session's terminal (lib/chatview.ts).
// off: why the Chat side can't be picked (a Codex session, an older blimpd), shown on hover; null when it can.
export function ViewSwitch(props: { view: View; off: string | null; terminalOff?: string; onPick: (v: View) => void }) {
  const { view, off, onPick } = props;
  return (
    <div className="view-switch" role="group" aria-label="View">
      <button className={view === "chat" ? "on" : undefined} aria-pressed={view === "chat"} disabled={!!off} title={off ?? undefined} onClick={() => onPick("chat")}>
        Chat
      </button>
      <button className={view === "terminal" ? "on" : undefined} aria-pressed={view === "terminal"}
        disabled={!!props.terminalOff} title={props.terminalOff} onClick={() => onPick("terminal")}>
        Terminal
      </button>
    </div>
  );
}
