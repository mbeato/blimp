import type { Session } from "./api";

// A name may be reused after archiving. The process creation time stays put across model switches.
export const sessionKey = (server: string, s: Session) => s.project ? JSON.stringify([server, "project", s.project]) : JSON.stringify([server, s.name, s.created]);
export const channelKey = (server: string, dir: string, id: string) => JSON.stringify([server, dir, id]);

export function readLocal(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function writeLocal(key: string, value: string) {
  if (readLocal(key) === value) return;
  if (value) localStorage.setItem(key, value);
  else localStorage.removeItem(key);
}

export const titleKey = (server: string, s: Session) => "blimp.title." + sessionKey(server, s);
export const unreadKey = (server: string, s: Session) => "blimp.unread." + sessionKey(server, s);

export function withLocalSession(server: string, s: Session): Session {
  const title = readLocal(titleKey(server, s));
  const unread = readLocal(unreadKey(server, s));
  return title || unread ? { ...s, ...(title && { localTitle: title }), ...(unread && { unread: true }) } : s;
}

// A link names a session on an already connected server. Never copy the window URL or its credentials.
export function sessionLink(server: string, name: string): string {
  return "blimp://session?" + new URLSearchParams({ server, session: name });
}

export function parseSessionLink(text: string) {
  if (!text.startsWith("blimp://session?")) return null;
  const q = new URLSearchParams(text.slice("blimp://session?".length));
  const server = q.get("server");
  const session = q.get("session");
  return server && session ? { server, session } : null;
}
