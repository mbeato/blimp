import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { Session } from "../lib/api";
import { waitingSummary } from "../lib/channels";
import { readFrame } from "../lib/chat";
import { errorText, type ServerLink } from "../lib/connection";
import { openWindow } from "../lib/place";
import { sessionLink, titleKey, unreadKey, writeLocal } from "../lib/sessionLocal";
import { isChatable, sessionTitle } from "../lib/sessions";
import { Dialog } from "./Dialog";
import { LiveThreadMark, ThreadPill } from "./ThreadPopovers";

export function popOutSession(link: ServerLink, dir: string, channelId: string, session: Session, notice: (msg: string) => void) {
  void openWindow({ server: link.key, dir, session: session.name, channelId, scoped: true }).catch((e) => notice(errorText(e)));
}

export function SessionMenuItems({ link, session, close, rename, notice }: {
  link: ServerLink;
  session: Session;
  close: () => void;
  rename: (session: Session) => void;
  notice: (msg: string) => void;
}) {
  const toggleUnread = async () => {
    close();
    writeLocal(unreadKey(link.key, session), session.unread ? "" : "1");
    link.refreshLocalSessions();
    if (session.unread && session.sessionId) await link.api?.seen(session.sessionId);
  };
  const copy = async () => {
    close();
    await navigator.clipboard.writeText(sessionLink(link.key, session.name));
    notice("Session link copied.");
  };
  const report = (e: unknown) => notice(errorText(e));
  return (
    <>
      <button type="button" role="menuitem" onClick={() => void toggleUnread().catch(report)}>
        {session.unread ? "Mark as read" : "Mark as unread"}
      </button>
      <button type="button" role="menuitem" onClick={() => { close(); rename(session); }}>Rename…</button>
      <button type="button" role="menuitem" onClick={() => void copy().catch(report)}>Copy session link</button>
    </>
  );
}

export function RenameSession({ link, session, close }: { link: ServerLink; session: Session; close: () => void }) {
  const [name, setName] = useState(sessionTitle(session));
  const [error, setError] = useState("");
  return createPortal(
    <Dialog ariaLabel="Rename session" onClose={close}>
      <form className="rename-session" onSubmit={(e) => {
        e.preventDefault();
        try {
          writeLocal(titleKey(link.key, session), name.trim());
          link.refreshLocalSessions();
          close();
        } catch (err) {
          setError(errorText(err));
        }
      }}>
        <label>Session name
          <input autoFocus onFocus={(e) => e.target.select()} value={name} maxLength={120}
            placeholder="Use original name" onChange={(e) => setName(e.target.value)} />
        </label>
        <p>Clear the name to restore the original title on this device.</p>
        {error && <p role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" onClick={close}>Cancel</button>
          <button type="submit" className="primary">Save</button>
        </div>
      </form>
    </Dialog>,
    document.body,
  );
}

// Read one history frame only. Never attach a terminal, send input or mark the session seen.
export function SessionPreview({ link, session, rect }: { link: ServerLink; session: Session; rect: DOMRect }) {
  const [reply, setReply] = useState("");
  const api = link.api;
  const chat = isChatable(session);
  useEffect(() => {
    if (!api || !chat) return;
    const ws = new WebSocket(api.wsUrl(`/sessions/${encodeURIComponent(session.name)}/chat`), api.protocols);
    const timeout = setTimeout(() => ws.close(), 5000);
    ws.onmessage = (e) => {
      const frame = readFrame(e.data);
      if (frame?.type !== "history") return;
      for (const m of [...frame.messages].reverse()) {
        if (m.role === "assistant" && m.text.trim()) {
          setReply(m.text.trim().slice(0, 800));
          break;
        }
      }
      ws.close();
    };
    return () => {
      clearTimeout(timeout);
      ws.close();
    };
  }, [api, session.name, chat]);
  return createPortal(
    <div className="session-preview" role="tooltip"
      style={{ left: Math.max(8, Math.min(rect.right + 10, innerWidth - 328)), top: Math.max(8, Math.min(rect.top, innerHeight - 236)) }}>
      <div>
        <LiveThreadMark session={session} />
        <strong>{sessionTitle(session)}</strong>
        {session.pill && <ThreadPill pill={session.pill} />}
      </div>
      <p>{session.state === "waiting" ? waitingSummary(session) : reply || session.note?.text || session.run?.command || session.status || session.name}</p>
    </div>,
    document.body,
  );
}
