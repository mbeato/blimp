// Web links from the terminal and the Markdown preview open in the system browser, and only web
// links: a link Claude prints or a file contains could be anything (file:, javascript:, a custom
// app scheme).

import { inTauri } from "./connection";

// The link as an http or https URL, or null for anything else.
export function webUrl(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
}

// Chat opens paths on the session's server. Never pass a URL to the file viewer.
export function chatFilePath(href: string): string | null {
  try {
    const path = decodeURIComponent(href.split(/[?#]/, 1)[0]);
    if (!path || /^(?:[a-z][a-z0-9+.-]*:|\/\/)|[\x00-\x1f\\]/i.test(path)) return null;
    return path;
  } catch {
    return null;
  }
}

export function openWebLink(href: string, onFailure?: (url: string) => void) {
  const url = webUrl(href);
  if (!url) return;
  if (inTauri()) void import("@tauri-apps/plugin-opener").then((o) => o.openUrl(url)).catch(() => onFailure?.(url));
  else window.open(url, "_blank", "noopener");
}

const isMac = () => typeof navigator !== "undefined" && /Mac/.test(navigator.userAgent);

// As in the VS Code terminal, a terminal link opens on ⌘-click (Ctrl-click off the Mac), so a
// plain click near a link can still select text.
export const followsLink = (e: { metaKey: boolean; ctrlKey: boolean }, mac = isMac()) => (mac ? e.metaKey : e.ctrlKey);
