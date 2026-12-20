import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Api, Session } from "../lib/api";
import { errorText, type ServerLink } from "../lib/connection";

type ModelsResponse = Awaited<ReturnType<Api["models"]>>;
type SwitchBody = Parameters<Api["switchSession"]>[1];

export function onPickerMenuKeyDown(e: ReactKeyboardEvent<HTMLElement>) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
  if (!items.length) return;
  e.preventDefault();
  const cur = items.indexOf(document.activeElement as HTMLButtonElement);
  const next = e.key === "ArrowDown" ? (cur + 1) % items.length : (cur - 1 + items.length) % items.length;
  items[next]?.focus();
}

export function usePickerMenu<T>(opts: {
  link: ServerLink;
  session: Session;
  parseModels: (res: ModelsResponse) => T;
  onSwitched?: () => void;
}) {
  const { link, session, parseModels, onSwitched } = opts;
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const reqId = useRef(0);

  useEffect(() => {
    if (error) rootRef.current?.querySelector(".model-menu")?.scrollTo(0, 0);
  }, [error]);

  const switching = session.switch?.state === "writing" || session.switch?.state === "swapping";
  const disabledReason = switching
    ? "Switching models…"
    : session.state === "working"
      ? "Wait for the reply to finish"
      : session.prompt || session.state === "waiting"
        ? "Answer the prompt first"
        : null;

  useEffect(() => {
    reqId.current++;
    setData(null);
    setLoading(false);
    setOpen(false);
    setError(null);
  }, [link.api]);

  useEffect(() => {
    setOpen(false);
    setError(null);
  }, [session.name]);

  useEffect(() => {
    if (disabledReason && open) setOpen(false);
  }, [disabledReason, open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      btnRef.current?.focus();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const invalidate = useCallback(() => {
    reqId.current++;
    setData(null);
    setLoading(false);
  }, []);

  const toggle = () => {
    if (disabledReason) return;
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    setError(null);
    const api = link.api;
    if (!api) {
      setError("Not connected");
      setLoading(false);
      return;
    }
    const id = ++reqId.current;
    setLoading(true);
    void api.models().then(
      (res) => {
        if (reqId.current !== id) return;
        setData(parseModels(res));
        setLoading(false);
      },
      (e) => {
        if (reqId.current !== id) return;
        setError(errorText(e));
        setLoading(false);
      },
    );
  };

  const runSwitch = async (isActive: boolean, body: SwitchBody, handoff?: () => Promise<void>) => {
    if (busy) return;
    if (isActive) {
      setOpen(false);
      return;
    }
    const api = link.api;
    if (!api) {
      setError("Not connected");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (handoff) await handoff();
      else await api.switchSession(session.name, body);
      setOpen(false);
      onSwitched?.();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return {
    open,
    data,
    loading,
    busy,
    error,
    switching,
    disabledReason,
    rootRef,
    btnRef,
    invalidate,
    toggle,
    runSwitch,
  };
}
