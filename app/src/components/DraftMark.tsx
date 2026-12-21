import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { readLocal, writeLocal } from "../lib/sessionLocal";

const key = (id: string) => "blimp.draft." + id;
const change = "blimp-drafts";
export const draftText = (id: string) => readLocal(key(id));

// Only persist text. Local files picked for upload remain in memory until sent.
const attached = new Set<string>();
export function clearDraft(id: string) {
  const text = draftText(id);
  attached.delete(id);
  writeLocal(key(id), "");
  writeLocal("blimp.draftTarget." + id, "");
  window.dispatchEvent(new Event(change));
  for (const notify of cleared) notify(id, text);
}

const cleared = new Set<(id: string, text: string) => void>();
export function onDraftCleared(clear: (id: string, text: string) => void) {
  cleared.add(clear);
  return () => { cleared.delete(clear); };
}

export function useDraft(id: string, text: string, hasFiles: boolean) {
  const prev = useRef(id);
  useLayoutEffect(() => {
    // A switching composer still has the previous channel's text for this render.
    if (prev.current !== id) {
      prev.current = id;
      return;
    }
    const before = hasDraft(id);
    if (hasFiles) attached.add(id);
    else attached.delete(id);
    try {
      writeLocal(key(id), text);
    } catch {
      // Keep the editable draft in the composer if storage is unavailable.
    }
    if (before !== hasDraft(id)) window.dispatchEvent(new Event(change));
  }, [id, text, hasFiles]);
}

const hasDraft = (id: string) => attached.has(id) || !!draftText(id);
function subscribe(fn: () => void) {
  window.addEventListener(change, fn);
  window.addEventListener("storage", fn);
  return () => {
    window.removeEventListener(change, fn);
    window.removeEventListener("storage", fn);
  };
}

export function DraftMark({ id }: { id: string }) {
  const show = useSyncExternalStore(subscribe, () => hasDraft(id), () => false);
  if (!show) return null;
  return (
    <svg className="draft-mark" role="img" aria-label="Draft" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <title>Unsent draft</title>
      <path d="m2 14 1-4 8-8a1.5 1.5 0 0 1 2 0l1 1a1.5 1.5 0 0 1 0 2l-8 8-4 1Zm7.5-10.5 3 3" />
    </svg>
  );
}
